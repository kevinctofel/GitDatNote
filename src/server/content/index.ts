/**
 * Task 4.1 — GitHub repository content adapter (Octokit).
 *
 * Concrete implementation of the `ContentAdapter` interface. This module
 * is server-only: it uses Node's `Buffer` for the UTF-8 ⇄ base64 encoding
 * required by the GitHub Contents API and the `octokit` SDK for upstream
 * calls.
 *
 * Design summary (see `types.ts` for the full boundary documentation):
 *
 * - **Credential injection.** `createAuthenticatedContentClient(accessToken)`
 *   builds the Octokit client from the currently valid, refreshed GitHub
 *   App user access token supplied by the caller (the authenticated HTTP
 *   boundary / Task 3.5 refresh service). The adapter stores no
 *   credentials of its own and performs no session or refresh logic.
 *   Retry and throttling plugins are disabled so upstream failures surface
 *   immediately through the shared error contract — writes are never
 *   automatically retried and rate limits are never client-side queued.
 * - **Authorization.** The adapter performs none; callers must have
 *   enforced the established user-plus-App repository permission checks
 *   (Task 3.4) before invoking any operation.
 * - **Path validation.** Every operation validates the repository
 *   reference (`validateRepositoryRef`) and the relative path
 *   (`validateContentPath`, kind `file` or `directory`) before any GitHub
 *   request. Invalid input never reaches Octokit.
 * - **Content validation.** Writes validate UTF-8 size with
 *   `validateMarkdownContent` before any GitHub request.
 * - **SHA handling.** Updates send the caller's expected blob SHA to
 *   GitHub (`sha` on `createOrUpdateFileContents`) and pre-check the
 *   current SHA so conflicts are detected deterministically (with the
 *   current SHA reported); a 409 during the write (a concurrent update
 *   landed between check and write) triggers one read-only refetch for
 *   the current SHA and never a write retry. Creates pre-check existence
 *   so an existing file is never silently overwritten.
 * - **Commit metadata.** No `author`/`committer` fields are ever sent:
 *   GitHub attributes the commit to the authenticated token (design
 *   decision A-05 — no invented identities, no fabricated emails).
 *   Commit messages default to `Create {relativePath}` /
 *   `Update {relativePath}`; custom messages are sanitized (newlines
 *   stripped, max 200 characters).
 * - **Errors.** Failures are `ContentAdapterError` with the shared safe
 *   `ErrorDetail`. A definitive 401 → `UNAUTHORIZED` (distinguishable for
 *   session invalidation); 429 or an exhausted 403 rate-limit window →
 *   `RATE_LIMITED`; ordinary 403 → `REPO_NOT_ALLOWED`; 404 →
 *   `FILE_NOT_FOUND`; 5xx/network → `GITHUB_UNAVAILABLE`; unexpected
 *   shapes → `INTERNAL_ERROR`. Raw Octokit messages, headers, tokens, and
 *   file content never propagate into errors or logs (this module performs
 *   no logging of its own).
 * - **Markdown.** File content is returned and stored exactly as stored
 *   (UTF-8). No rendering, sanitization, or rewriting happens here;
 *   sanitization is the web preview layer's responsibility.
 */

import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';
import { Octokit } from 'octokit';

import {
  MAX_RETRY_AFTER_SECONDS,
  errorDetail,
  mapGithubHttpError,
  mapGithubNetworkError,
  shaConflictDetail,
} from '../../shared/errors.js';
import type {
  ContentResult,
  DirectoryChild,
  DirectoryListing,
  FileContent,
} from '../../shared/types.js';
import {
  validateContentPath,
  validateMarkdownContent,
} from '../../shared/validate.js';
import { validateRepositoryRef } from '../auth/permissions.js';
import {
  ContentAdapterError,
  type ContentAdapter,
  type ContentAdapterDeps,
  type ContentClient,
  type ImageFile,
  type WriteResult,
} from './types.js';

/** GitHub blob SHA: 40 lowercase-hex characters (case-insensitive match). */
const BLOB_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** Maximum commit message length (design decision A-05). */
const MAX_COMMIT_MESSAGE_LENGTH = 200;

/**
 * The maximum image payload the content endpoint serves (task 4.2, review
 * fix): the supported image size is bounded by GitHub's Contents API
 * inline-content threshold (1 MB per GitHub's documentation; 1 MiB in
 * practice). Blobs above the threshold — and LFS pointers — come back with
 * no inline content and fail closed as `CONTENT_TOO_LARGE`. The cap on the
 * DECODED byte length is the active, documented limit: GitHub only inlines
 * blobs up to its threshold, so this cap can only reject a payload GitHub
 * actually inlined — it can never reject an in-threshold image — and it
 * guarantees a served image never exceeds 1 MiB.
 */
const MAX_IMAGE_BYTES = 1024 * 1024;

/**
 * Task 4.7 review finding 2 — the supported Markdown extension for article
 * files. Renames are filename-only: the destination must sit in the same
 * content-root-relative directory as the source and retain this extension, so
 * a directory move or an extension change is rejected before any upstream
 * Git write.
 */
const MARKDOWN_EXTENSION = '.md';

/** The content-root-relative directory that contains the given path. */
function parentDirectory(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/');
  return idx === -1 ? '' : relativePath.slice(0, idx);
}

/** Whether the path carries the supported Markdown extension. */
function hasMarkdownExtension(relativePath: string): boolean {
  return (
    relativePath.length > MARKDOWN_EXTENSION.length &&
    relativePath.toLowerCase().endsWith(MARKDOWN_EXTENSION)
  );
}

/**
 * Detect the image content type from the PAYLOAD (magic bytes), never from
 * the file name — an attacker-controlled name must not be able to set the
 * served Content-Type. Returns null for anything that is not a supported
 * image format (the endpoint then rejects with `PATH_INVALID`: the path did
 * not point at a supported image).
 */
function sniffImageContentType(bytes: Uint8Array): string | null {
  const b = (i: number): number => bytes[i] ?? 0;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47 &&
    b(4) === 0x0d && b(5) === 0x0a && b(6) === 0x1a && b(7) === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) {
    return 'image/jpeg';
  }
  // GIF: 'GIF87a' or 'GIF89a'
  if (
    bytes.length >= 6 &&
    b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x38 &&
    (b(4) === 0x37 || b(4) === 0x39) && b(5) === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: 'RIFF' .... 'WEBP'
  if (
    bytes.length >= 12 &&
    b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 &&
    b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function unexpected(): ContentAdapterError {
  return new ContentAdapterError(errorDetail('INTERNAL_ERROR'));
}

function isBlobSha(value: unknown): value is string {
  return typeof value === 'string' && BLOB_SHA_PATTERN.test(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Read the HTTP status from an upstream (Octokit) error, if present. */
function readStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null || !('status' in err)) {
    return null;
  }
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600) {
    return status;
  }
  return null;
}

/**
 * Read upstream response headers from an error object, lower-cased.
 * Octokit exposes them on `err.headers` and/or `err.response.headers`;
 * anything malformed normalizes to an empty object (conservative mapping).
 */
function readHeaders(err: unknown): Record<string, string | undefined> {
  if (typeof err !== 'object' || err === null) {
    return {};
  }
  const e = err as { headers?: unknown; response?: { headers?: unknown } };
  const source = e.response?.headers ?? e.headers;
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return {};
  }
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (typeof value === 'string') {
      headers[key.toLowerCase()] = value;
    }
  }
  return headers;
}

function isHttpError(err: unknown, status: number): boolean {
  return readStatus(err) === status;
}

/**
 * Map an upstream failure to the shared safe error vocabulary.
 *
 * - 429, or 403 with `x-ratelimit-remaining: 0` / a rate-limit reason →
 *   `RATE_LIMITED` (distinct from ordinary 403 permission denial).
 * - 401 → `UNAUTHORIZED` (the future HTTP layer invalidates the session).
 * - 404 → `FILE_NOT_FOUND`, 409 → `SHA_CONFLICT`, 5xx →
 *   `GITHUB_UNAVAILABLE`, anything else → conservative mapping.
 * - No status (network failure) → `GITHUB_UNAVAILABLE`.
 *
 * Raw upstream messages/headers/tokens never reach the resulting error.
 */
function upstreamError(err: unknown): ContentAdapterError {
  if (err instanceof ContentAdapterError) {
    return err;
  }
  const status = readStatus(err);
  if (status === null) {
    return new ContentAdapterError(mapGithubNetworkError());
  }
  const headers = readHeaders(err);
  const rateLimited =
    status === 429 ||
    (status === 403 &&
      (headers['x-ratelimit-remaining'] === '0' ||
        headers['x-ratelimit-reason'] !== undefined));
  let retryAfterSeconds: number | undefined;
  if (rateLimited) {
    const retryAfter = headers['retry-after'];
    if (typeof retryAfter === 'string' && /^\d+$/.test(retryAfter)) {
      const parsed = Number.parseInt(retryAfter, 10);
      if (parsed <= MAX_RETRY_AFTER_SECONDS) {
        retryAfterSeconds = parsed;
      }
    }
  }
  return new ContentAdapterError(
    mapGithubHttpError(status, { rateLimited, retryAfterSeconds }),
  );
}

/** Encode UTF-8 content as base64 for the GitHub Contents API. */
function encodeContent(content: string): string {
  return Buffer.from(content, 'utf8').toString('base64');
}

/**
 * Strict base64 shape: groups of four alphabet characters, with padding
 * (`=` / `==`) only on the final group.
 */
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;

/**
 * Strictly decode a GitHub base64 file payload into raw bytes.
 *
 * Node's built-in base64 decoder is permissive (it silently skips
 * off-alphabet characters and tolerates truncation), which would let a
 * malformed GitHub payload silently become altered Markdown. Validate the
 * string first, then round-trip: the decoded bytes must re-encode to exactly
 * the same compact string. Empty input is a valid zero-byte file. GitHub's
 * Contents API returns single-line base64; CR/LF line breaks are stripped
 * defensively, any other stray character is rejected.
 */
function decodeStrictBase64(encoded: string): Buffer | null {
  const compact = encoded.replace(/[\r\n]+/g, '');
  if (compact.length === 0) {
    return Buffer.alloc(0);
  }
  if (compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return null;
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.toString('base64') !== compact) {
    return null;
  }
  return bytes;
}

/**
 * Strictly decode GitHub's base64 file content back to UTF-8.
 *
 * Malformed or truncated base64 and byte sequences that are not valid UTF-8
 * fail with the safe `INTERNAL_ERROR` contract — never a permissive fallback
 * that would rewrite the stored Markdown. Valid Unicode content is preserved
 * exactly, including a leading UTF-8 BOM (`U+FEFF`): it is kept in the decoded
 * string (via `ignoreBOM: true`) so a BOM-prefixed article round-trips through
 * listing, parsing, and save byte-for-byte. Raw payloads never appear in
 * errors or logs.
 */
function decodeContent(encoded: string): string {
  const bytes = decodeStrictBase64(encoded);
  if (bytes === null) {
    throw unexpected();
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw unexpected();
  }
}

/**
 * Sanitize a commit message (design decision A-05): strip newlines,
 * collapse the result, and limit length to 200 characters. No other
 * transformation is applied; the message never carries credentials or
 * untrusted file content (it is derived from a validated path or a
 * caller-supplied short string).
 */
function normalizeCommitMessage(message: string): string {
  return message.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_COMMIT_MESSAGE_LENGTH);
}

/** Parse one directory entry from a GitHub Contents listing. */
function parseDirectoryEntry(entry: unknown): DirectoryChild {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw unexpected();
  }
  const e = entry as Record<string, unknown>;
  const name = e.name;
  const type = e.type;
  const sha = e.sha;
  const size = e.size;
  // Only plain files and directories are exposed; anything else (e.g.
  // symlinks, missing fields) is an unexpected upstream shape and fails
  // safely rather than returning fabricated data.
  if (typeof name !== 'string' || name.length === 0 || name.includes('/')) {
    throw unexpected();
  }
  if (type !== 'file' && type !== 'dir') {
    throw unexpected();
  }
  if (!isBlobSha(sha)) {
    throw unexpected();
  }
  if (!isNonNegativeNumber(size)) {
    throw unexpected();
  }
  return { name, type, sha, size };
}

/** The state of an existing path discovered by the write pre-checks. */
type ExistingEntry =
  | 'not_found'
  | { readonly type: 'file'; readonly sha: string }
  | { readonly type: 'dir' | 'symlink' };

/**
 * Read-only existence pre-check used by create/update. Returns the current
 * file SHA (or the path's nature) without sending any write. A 404 from
 * the Contents endpoint maps to `not_found`; authorization has already
 * been enforced by the caller, so a 404 here means "path does not exist".
 */
async function fetchExistingEntry(
  client: ContentClient,
  owner: string,
  repo: string,
  repositoryPath: string,
  ref?: string,
): Promise<ExistingEntry> {
  let response;
  try {
    response = await client.rest.repos.getContent({ owner, repo, path: repositoryPath, ref });
  } catch (err) {
    const mapped = upstreamError(err);
    if (mapped.detail.code === 'FILE_NOT_FOUND') {
      return 'not_found';
    }
    throw mapped;
  }
  const data = response.data;
  if (Array.isArray(data)) {
    return { type: 'dir' };
  }
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    if (d.type === 'file' && isBlobSha(d.sha)) {
      return { type: 'file', sha: d.sha };
    }
    if (d.type === 'symlink') {
      return { type: 'symlink' };
    }
  }
  throw unexpected();
}

/**
 * Extract the new blob SHA from a successful Contents write response.
 * Returns `null` for any unexpected shape (the caller fails safely).
 */
function readWriteResultSha(response: { data: unknown }): string | null {
  const data = response.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return null;
  }
  const content = (data as Record<string, unknown>).content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    return null;
  }
  const sha = (content as Record<string, unknown>).sha;
  return isBlobSha(sha) ? sha : null;
}

/**
 * Read and validate a git-data-API object id from a `data.sha` field.
 * Malformed shapes fail closed (`unexpected` / INTERNAL_ERROR) rather than
 * being passed to a downstream write.
 */
function readObjectId(data: unknown): string {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw unexpected();
  }
  const sha = (data as Record<string, unknown>).sha;
  if (!isBlobSha(sha)) {
    throw unexpected();
  }
  return sha;
}

/** Read and validate a git commit's tree id (`data.tree.sha`). */
function readTreeId(data: unknown): string {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw unexpected();
  }
  const tree = (data as Record<string, unknown>).tree;
  if (typeof tree !== 'object' || tree === null || Array.isArray(tree)) {
    throw unexpected();
  }
  return readObjectId(tree);
}

/** Read and validate a ref's object id (`data.object.sha`). */
function readRefObject(data: unknown): string {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw unexpected();
  }
  const object = (data as Record<string, unknown>).object;
  if (typeof object !== 'object' || object === null || Array.isArray(object)) {
    throw unexpected();
  }
  return readObjectId(object);
}

/** Read and validate a repository's default branch name. */
function readDefaultBranch(data: unknown): string {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw unexpected();
  }
  const branch = (data as Record<string, unknown>).default_branch;
  if (typeof branch !== 'string' || branch.length === 0) {
    throw unexpected();
  }
  return branch;
}

/**
 * Build the authenticated content client for a currently valid, refreshed
 * GitHub App user access token. Construct one per operation context (the
 * caller refreshes via the existing token-refresh service); never share a
 * client between requests or users, and never store it in long-lived
 * server state.
 *
 * `retry: false` and `throttling: false` keep the error contract exact:
 * failed requests surface immediately as the shared `ErrorDetail`
 * vocabulary (no automatic write retries, no client-side rate-limit
 * queuing — a 429 maps straight to `RATE_LIMITED`).
 */
export function createAuthenticatedContentClient(accessToken: string): ContentClient {
  return new Octokit({
    auth: accessToken,
    retry: false,
    throttling: false,
  });
}

/**
 * Construct the content adapter for one operation context: an
 * authenticated client (caller-built from the refreshed user token) and
 * the server-resolved content root for the target repository.
 *
 * See `types.ts` for the full credential/authorization documentation.
 * All operation failures are `ContentAdapterError`.
 */
export function createContentAdapter(deps: ContentAdapterDeps): ContentAdapter {
  const { client, contentRoot } = deps;

  // The resolved content root is server configuration, never browser
  // input; validate it once so a malformed root can never be used.
  const rootValidation = validateContentPath(contentRoot, '', 'directory');
  if (!rootValidation.ok) {
    throw new ContentAdapterError(rootValidation.error);
  }

  const validateRepoRef = (owner: string, repo: string): ContentAdapterError | null => {
    if (!validateRepositoryRef(owner, repo)) {
      return new ContentAdapterError(
        errorDetail('PATH_INVALID', 'The repository reference is invalid.'),
      );
    }
    return null;
  };

  /**
   * Task 4.2 — read a single path with ONE upstream Contents API call: an
   * array response is a directory listing, a well-formed file object is
   * file content. This is the dispatch the `GET /content` endpoint uses so
   * that a nonempty path may be either a file or a directory without making
   * a second request. Malformed shapes (unknown types, symlinks, single
   * directory objects, unparseable base64) fail closed with
   * `INTERNAL_ERROR` rather than guessing; a missing path surfaces as
   * `FILE_NOT_FOUND` from the shared upstream mapping, and permission
   * errors never masquerade as missing content (403 → `REPO_NOT_ALLOWED`).
   *
   * Path validation uses the `directory` kind so both the empty path and
   * any structurally valid relative path (file- or directory-looking)
   * pass; the shared validator still rejects absolute paths, backslashes,
   * control characters, and traversal outside the content root before any
   * request is sent.
   */
  const getContent = async (
    owner: string,
    repo: string,
    path: string,
  ): Promise<ContentResult> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath(contentRoot, path, 'directory');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }

    let response;
    try {
      response = await client.rest.repos.getContent({
        owner,
        repo,
        path: validation.repositoryPath,
      });
    } catch (err) {
      throw upstreamError(err);
    }

    const data = response.data;
    if (Array.isArray(data)) {
      const children: DirectoryChild[] = [];
      for (const entry of data) {
        children.push(parseDirectoryEntry(entry));
      }
      return {
        type: 'directory',
        path: validation.relativePath,
        children,
      };
    }
    if (typeof data !== 'object' || data === null) {
      throw unexpected();
    }
    const file = data as Record<string, unknown>;
    if (
      file.type !== 'file' ||
      !isBlobSha(file.sha) ||
      !isNonNegativeNumber(file.size)
    ) {
      // A symlink, a bare directory object, or any other shape is not a
      // file read: refuse rather than guess (consistent with readContent).
      throw unexpected();
    }
    if (file.encoding !== 'base64' || typeof file.content !== 'string') {
      throw unexpected();
    }
    return {
      type: 'file',
      path: validation.relativePath,
      content: decodeContent(file.content),
      sha: file.sha,
      size: file.size,
    };
  };

  const listContent = async (
    owner: string,
    repo: string,
    path: string,
  ): Promise<DirectoryListing> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath(contentRoot, path, 'directory');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }

    let response;
    try {
      response = await client.rest.repos.getContent({
        owner,
        repo,
        path: validation.repositoryPath,
      });
    } catch (err) {
      throw upstreamError(err);
    }

    const data = response.data;
    if (!Array.isArray(data)) {
      // A single-object response means the path is a file (or an
      // unexpected object), not a directory: it is not a listing.
      throw new ContentAdapterError(errorDetail('FILE_NOT_FOUND'));
    }
    const children: DirectoryChild[] = [];
    for (const entry of data) {
      children.push(parseDirectoryEntry(entry));
    }
    return {
      type: 'directory',
      path: validation.relativePath,
      children,
    };
  };

  const readContent = async (
    owner: string,
    repo: string,
    path: string,
  ): Promise<FileContent> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath(contentRoot, path, 'file');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }

    let response;
    try {
      response = await client.rest.repos.getContent({
        owner,
        repo,
        path: validation.repositoryPath,
      });
    } catch (err) {
      throw upstreamError(err);
    }

    const data = response.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw unexpected();
    }
    const file = data as Record<string, unknown>;
    // A directory or unsupported Contents API object type (e.g. symlink)
    // is unexpected for a file read. Never assume a base64 `content`
    // field exists: require it explicitly.
    if (file.type !== 'file' || !isBlobSha(file.sha) || !isNonNegativeNumber(file.size)) {
      throw unexpected();
    }
    if (file.encoding !== 'base64' || typeof file.content !== 'string') {
      throw unexpected();
    }
    // Content is returned exactly as stored — no Markdown rendering,
    // sanitization, or rewriting (web preview layer's responsibility).
    return {
      type: 'file',
      path: validation.relativePath,
      content: decodeContent(file.content),
      sha: file.sha,
      size: file.size,
    };
  };

  const createContent = async (
    owner: string,
    repo: string,
    path: string,
    content: string,
    message?: string,
  ): Promise<WriteResult> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath(contentRoot, path, 'file');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }
    const contentValidation = validateMarkdownContent(content);
    if (!contentValidation.ok) {
      throw new ContentAdapterError(contentValidation.error);
    }

    // Existence pre-check: never silently overwrite an existing file.
    const existing = await fetchExistingEntry(
      client,
      owner,
      repo,
      validation.repositoryPath,
    );
    if (existing !== 'not_found') {
      throw new ContentAdapterError(errorDetail('FILE_EXISTS'));
    }

    const commitMessage = normalizeCommitMessage(
      message ?? `Create ${validation.relativePath}`,
    );

    let response;
    try {
      response = await client.rest.repos.createOrUpdateFileContents({
        owner,
        repo,
        path: validation.repositoryPath,
        message: commitMessage,
        content: encodeContent(content),
        // No `sha`: this is a create (existence was verified above).
        // No `author`/`committer`: GitHub attributes the commit to the
        // authenticated token (design decision A-05).
      });
    } catch (err) {
      // A 409 here means the path was created concurrently in the check
      // window: fail as a file-exists conflict. Never retry the write.
      if (isHttpError(err, 409)) {
        throw new ContentAdapterError(errorDetail('FILE_EXISTS'));
      }
      throw upstreamError(err);
    }

    const sha = readWriteResultSha(response);
    if (sha === null) {
      throw unexpected();
    }
    return { path: validation.relativePath, sha };
  };

  const updateContent = async (
    owner: string,
    repo: string,
    path: string,
    content: string,
    expectedSha: string,
    message?: string,
  ): Promise<WriteResult> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath(contentRoot, path, 'file');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }
    const contentValidation = validateMarkdownContent(content);
    if (!contentValidation.ok) {
      throw new ContentAdapterError(contentValidation.error);
    }
    if (!isBlobSha(expectedSha)) {
      // A missing/malformed expected SHA is client input validation:
      // reject locally (422) before any GitHub request.
      throw new ContentAdapterError(
        errorDetail('PATH_INVALID', 'A valid expected blob SHA is required.'),
      );
    }

    const existing = await fetchExistingEntry(
      client,
      owner,
      repo,
      validation.repositoryPath,
    );
    if (existing === 'not_found' || existing.type !== 'file') {
      throw new ContentAdapterError(errorDetail('FILE_NOT_FOUND'));
    }
    if (existing.sha.toLowerCase() !== expectedSha.toLowerCase()) {
      // Deterministic conflict: report the file's current SHA so the
      // future HTTP layer can return it as `currentSha`. No write is sent.
      throw new ContentAdapterError(shaConflictDetail(existing.sha));
    }

    const commitMessage = normalizeCommitMessage(
      message ?? `Update ${validation.relativePath}`,
    );

    let response;
    try {
      response = await client.rest.repos.createOrUpdateFileContents({
        owner,
        repo,
        path: validation.repositoryPath,
        message: commitMessage,
        content: encodeContent(content),
        // SHA-protected update: GitHub rejects (409) if the file no
        // longer matches this SHA, so a newer version is never silently
        // overwritten. No `author`/`committer` (design decision A-05).
        sha: expectedSha.toLowerCase(),
      });
    } catch (err) {
      if (isHttpError(err, 409)) {
        // A concurrent update landed between the check and this write.
        // One read-only refetch (never a write retry) to report the
        // current SHA; if the refetch fails, the conflict is still
        // reported, just without `currentSha`.
        let currentSha: string | undefined;
        try {
          const refetched = await fetchExistingEntry(
            client,
            owner,
            repo,
            validation.repositoryPath,
          );
          if (refetched !== 'not_found' && refetched.type === 'file') {
            currentSha = refetched.sha;
          }
        } catch {
          currentSha = undefined;
        }
        throw currentSha === undefined
          ? new ContentAdapterError(errorDetail('SHA_CONFLICT'))
          : new ContentAdapterError(shaConflictDetail(currentSha));
      }
      throw upstreamError(err);
    }

    const sha = readWriteResultSha(response);
    if (sha === null) {
      throw unexpected();
    }
    return { path: validation.relativePath, sha };
  };

  /**
   * Design-gitdatnote-ui task 4.2 (repository-image scenario) — read one
   * image file from anywhere inside the repository.
   *
   * Path validation uses an EMPTY content root: the image path is relative
   * to the REPOSITORY ROOT, not the article content root (preview images
   * may live in `Images/`, `static/`, or beside the article). The shared
   * validator still rejects absolute paths, backslashes, control
   * characters, and any traversal that escapes the repository root —
   * all before any upstream request is sent. Authorization is enforced by
   * the caller (the HTTP boundary's fresh per-repository check); this
   * method performs none of its own.
   *
   * One upstream Contents API call. The supported image size is bounded by
   * GitHub's inline-content threshold (1 MB per GitHub's documentation; 1
   * MiB in practice — see `MAX_IMAGE_BYTES`): the response must be a file
   * object with inline base64 content, and GitHub omits `content` for
   * blobs over that threshold and for LFS pointers; those fail closed as
   * `CONTENT_TOO_LARGE` (422, shared safe vocabulary). The decoded bytes
   * are validated against the documented size cap and sniffed for a
   * supported image format; anything else is rejected with `PATH_INVALID`
   * (the path did not point at a supported image).
   */
  const readImage = async (
    owner: string,
    repo: string,
    path: string,
  ): Promise<ImageFile> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath('', path, 'file');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }

    let response;
    try {
      response = await client.rest.repos.getContent({
        owner,
        repo,
        path: validation.repositoryPath,
      });
    } catch (err) {
      throw upstreamError(err);
    }

    const data = response.data;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      // A directory at this path (or any other non-file shape): not an
      // image. `FILE_NOT_FOUND` is the safe, non-enumerating answer.
      throw new ContentAdapterError(errorDetail('FILE_NOT_FOUND'));
    }
    const file = data as Record<string, unknown>;
    if (file.type !== 'file' || !isBlobSha(file.sha) || !isNonNegativeNumber(file.size)) {
      // A symlink or other unsupported Contents API object: refuse rather
      // than guess.
      throw unexpected();
    }
    if (file.encoding !== 'base64' || typeof file.content !== 'string') {
      // GitHub omitted the inline content (blob above its 1 MB inline
      // threshold, or an LFS pointer): the payload cannot be served
      // through this endpoint.
      throw new ContentAdapterError(errorDetail('CONTENT_TOO_LARGE'));
    }
    const bytes = decodeStrictBase64(file.content);
    if (bytes === null) {
      // Malformed upstream base64: fail closed.
      throw unexpected();
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new ContentAdapterError(errorDetail('CONTENT_TOO_LARGE'));
    }
    const contentType = sniffImageContentType(bytes);
    if (contentType === null) {
      // A real file that is not a supported image format: the path did
      // not point at an image.
      throw new ContentAdapterError(errorDetail('PATH_INVALID'));
    }
    return {
      type: 'image',
      path: validation.repositoryPath,
      bytes: new Uint8Array(bytes),
      contentType,
      sha: file.sha,
      size: bytes.length,
    };
  };

  /**
   * Task 4.7 — rename an existing file without changing its bytes, atomically
   * at the commit/ref level.
   *
   * Both paths are relative to the configured content root (applied exactly
   * once); the shared validator rejects absolute paths, backslashes, control
   * characters, and traversal outside the root before any upstream request.
   * The source must exist and match `expectedSha` (a mismatch is a
   * `SHA_CONFLICT` carrying the current source SHA), and the destination must
   * be absent (`FILE_EXISTS` otherwise). Renames are filename-only: the
   * destination must sit in the same content-root-relative directory as the
   * source and keep the supported Markdown extension; a directory move or an
   * extension change is rejected as `PATH_INVALID` before any upstream write.
   *
   * The move is a single atomic commit: a tree built on the current branch
   * tip's tree that adds the destination (pointing at the source blob — bytes
   * unchanged) and deletes the source; a commit on that tree with the branch
   * tip as its only parent; and a NON-force branch update. A 409 on the ref
   * update (the branch moved concurrently) triggers exactly ONE bounded retry
   * that revalidates the source SHA and destination absence against the latest
   * branch tip before re-issuing the commit — never a force update and never a
   * destination overwrite. A failed rename leaves the source and destination
   * exactly as found (the atomic commit is all-or-nothing).
   */
  const renameContent = async (
    owner: string,
    repo: string,
    fromPath: string,
    toPath: string,
    expectedSha: string,
    message?: string,
  ): Promise<WriteResult> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const from = validateContentPath(contentRoot, fromPath, 'file');
    if (!from.ok) {
      throw new ContentAdapterError(from.error);
    }
    const to = validateContentPath(contentRoot, toPath, 'file');
    if (!to.ok) {
      throw new ContentAdapterError(to.error);
    }
    if (!isBlobSha(expectedSha)) {
      throw new ContentAdapterError(
        errorDetail('PATH_INVALID', 'A valid expected blob SHA is required.'),
      );
    }
    if (from.repositoryPath === to.repositoryPath) {
      // A no-op rename: the source and destination are the same path.
      throw new ContentAdapterError(
        errorDetail('PATH_INVALID', 'The source and destination must differ.'),
      );
    }
    // Task 4.7 review finding 2: renames are filename-only. Both canonical
    // paths are relative to the configured content root (the root is applied
    // exactly once by `validateContentPath` above), so compare their
    // content-root-relative directories and extensions: the destination must
    // sit in the same directory as the source and keep the supported Markdown
    // extension. A directory move or an extension change is rejected with the
    // shared `PATH_INVALID` contract before any upstream Git write.
    if (
      !hasMarkdownExtension(from.relativePath) ||
      !hasMarkdownExtension(to.relativePath) ||
      parentDirectory(from.relativePath) !== parentDirectory(to.relativePath)
    ) {
      throw new ContentAdapterError(
        errorDetail(
          'PATH_INVALID',
          'A rename must keep the article in the same directory and keep its Markdown extension.',
        ),
      );
    }
    const git = client.rest.git;
    if (git === undefined) {
      // The client does not expose the git data API: the move cannot be made
      // atomic, so fail safely (never fall back to a two-write create/delete
      // that could leave duplicates or lose data).
      throw unexpected();
    }

    const commitMessage = normalizeCommitMessage(
      message ?? `Rename ${from.relativePath} to ${to.relativePath}`,
    );

    // The branch the Contents API targets by default is also the branch the
    // atomic rename commits to.
    const reposGet = client.rest.repos.get;
    if (reposGet === undefined) {
      // The client does not expose the repository API: the rename cannot
      // resolve the target branch, so fail safely.
      throw unexpected();
    }
    const branch = readDefaultBranch((await reposGet({ owner, repo })).data);
    const ref = 'heads/' + branch;

    // Build the atomic move against a given branch tip: read the tip's tree,
    // create a tree that adds the destination (the source blob — bytes
    // unchanged) and deletes the source, commit it on that tree, and move the
    // ref (non-force).
    const commitAndMoveRef = async (
      headCommit: string,
      sourceSha: string,
    ): Promise<void> => {
      const headTree = readTreeId(
        (await git.getCommit({ owner, repo, commit_sha: headCommit })).data,
      );
      // The real GitHub tree contract: an entry carrying the destination's
      // existing blob SHA adds it (bytes unchanged); an entry with `sha: null`
      // deletes the source path. One tree → one atomic commit.
      const treeEntries: {
        path: string;
        mode?: '100644';
        type?: 'blob';
        sha: string | null;
      }[] = [
        // Add the destination, pointing at the source blob: bytes unchanged.
        { path: to.repositoryPath, mode: '100644', type: 'blob', sha: sourceSha },
        // Delete the source (GitHub tree deletion: `sha: null`).
        { path: from.repositoryPath, sha: null },
      ];
      const nextTree = await git.createTree({
        owner,
        repo,
        base_tree: headTree,
        tree: treeEntries,
      });
      const treeSha = readObjectId(nextTree.data);
      const commit = await git.createCommit({
        owner,
        repo,
        message: commitMessage,
        tree: treeSha,
        parents: [headCommit],
      });
      const commitSha = readObjectId(commit.data);
      await git.updateRef({ owner, repo, ref, sha: commitSha, force: false });
    };

    // Capture the branch tip FIRST, then pin BOTH reads to that immutable
    // commit — so the source/destination checks and the atomic commit all
    // describe one consistent snapshot, never a shifting live branch.
    let headCommit = readRefObject((await git.getRef({ owner, repo, ref })).data);

    // Validate the source (exists, is a file, matches expectedSha) and the
    // destination (absent) against the given tip commit. Both reads are
    // pinned to `tipCommit`, an immutable snapshot.
    const validateAtTip = async (tipCommit: string): Promise<string> => {
      const existing = await fetchExistingEntry(
        client, owner, repo, from.repositoryPath, tipCommit,
      );
      if (existing === 'not_found' || existing.type !== 'file') {
        throw new ContentAdapterError(errorDetail('FILE_NOT_FOUND'));
      }
      if (existing.sha.toLowerCase() !== expectedSha.toLowerCase()) {
        throw new ContentAdapterError(shaConflictDetail(existing.sha));
      }
      const dest = await fetchExistingEntry(
        client, owner, repo, to.repositoryPath, tipCommit,
      );
      if (dest !== 'not_found') {
        throw new ContentAdapterError(errorDetail('FILE_EXISTS'));
      }
      return existing.sha;
    };

    let sourceSha = await validateAtTip(headCommit);
    try {
      await commitAndMoveRef(headCommit, sourceSha);
    } catch (err) {
      // A concurrent branch move surfaces as a 409 on the non-force ref
      // update. Re-capture the NEW tip and re-pin BOTH reads to it — every
      // bounded retry validates against a fresh immutable commit — then
      // revalidate and retry exactly once. A second 409 propagates.
      if (!isHttpError(err, 409)) {
        throw upstreamError(err);
      }
      headCommit = readRefObject((await git.getRef({ owner, repo, ref })).data);
      sourceSha = await validateAtTip(headCommit);
      await commitAndMoveRef(headCommit, sourceSha);
    }

    return { path: to.relativePath, sha: sourceSha };
  };

  /**
   * Content-root configuration — verify that a candidate content root
   * exists in the repository before it is persisted.
   *
   * The candidate is a repository-root-relative directory path (the same
   * convention as `readImage`): the shared validator runs with an EMPTY
   * content root, so absolute paths, backslashes, control characters, and
   * traversal outside the repository root are rejected before any upstream
   * request. The empty root is rejected as well — a content root must name
   * a directory below the repository root. The existence check is one
   * read-only Contents API call (the established pre-check primitive): a
   * missing path fails with `FILE_NOT_FOUND`, a path that is not a
   * directory (file, symlink, or any unexpected shape) fails with
   * `PATH_INVALID`. Authorization is enforced by the caller (the HTTP
   * boundary's fresh per-repository check); this method performs none of
   * its own. Returns the canonical repository path of the verified
   * directory — the exact value the caller should persist.
   */
  const verifyContentDirectory = async (
    owner: string,
    repo: string,
    path: string,
  ): Promise<string> => {
    const refError = validateRepoRef(owner, repo);
    if (refError !== null) {
      throw refError;
    }
    const validation = validateContentPath('', path, 'directory');
    if (!validation.ok) {
      throw new ContentAdapterError(validation.error);
    }
    if (validation.repositoryPath === '') {
      // The empty root (the repository root itself) is not a savable
      // content root: the built-in default is the fallback, not an
      // override value.
      throw new ContentAdapterError(
        errorDetail('PATH_INVALID', 'The content root must be a directory below the repository root.'),
      );
    }
    const existing = await fetchExistingEntry(
      client,
      owner,
      repo,
      validation.repositoryPath,
    );
    if (existing === 'not_found') {
      throw new ContentAdapterError(errorDetail('FILE_NOT_FOUND'));
    }
    if (existing.type !== 'dir') {
      // A file (or symlink) at the candidate path: it exists, but it is
      // not a directory.
      throw new ContentAdapterError(
        errorDetail('PATH_INVALID', 'The content root must be a directory.'),
      );
    }
    return validation.repositoryPath;
  };

  return {
    contentRoot,
    getContent,
    listContent,
    readContent,
    createContent,
    updateContent,
    renameContent,
    readImage,
    verifyContentDirectory,
  };
}
