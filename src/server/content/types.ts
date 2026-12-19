/**
 * Task 4.1 — GitHub repository content adapter: public types and the
 * dependency boundary.
 *
 * The content adapter is a server-only service that performs GitHub
 * Contents API operations (list, read, create, update) behind a narrow,
 * typed interface. It is deliberately transport-agnostic: it talks to a
 * small structural client view (`ContentClient`) that the real Octokit
 * satisfies, so the service is fully testable without contacting GitHub.
 *
 * CREDENTIAL HANDLING
 *
 * The adapter performs operations with the currently authenticated user's
 * GitHub App user access token — but it never obtains, stores, refreshes,
 * or manages credentials itself:
 *
 * - The caller constructs an authenticated client (see
 *   `createAuthenticatedContentClient` in `index.ts`) from the currently
 *   valid, refreshed user access token produced by the existing
 *   authenticated HTTP boundary (the Task 3.5 refresh service) and injects
 *   it at construction.
 * - The adapter holds no token fields, no session lookups, no refresh
 *   logic, and no additional session storage. The injected client is the
 *   only credential carrier and is created per operation context; it is
 *   never shared between requests or users.
 * - No browser state, personal access tokens, or application-wide
 *   privileged tokens are involved, and the adapter never performs
 *   browser-side GitHub API requests.
 *
 * AUTHORIZATION BOUNDARY
 *
 * Task 4.1 does not bypass or substitute for repository authorization.
 * Callers MUST enforce the established user-plus-App repository permission
 * checks (Task 3.4 `authorizeRepository` / the Task 3.4
 * `enforceContentBoundary` pattern: session gate, fresh per-repository
 * authorization, fail-closed mapping) BEFORE invoking any adapter
 * operation. The adapter performs no authorization of its own.
 *
 * CONTENT ROOT
 *
 * The configured content root is resolved server-side (repository
 * discovery; the `src/posts` default today) and injected at construction.
 * Browser-provided content roots are never trusted. Every operation
 * validates its path against that root with the shared
 * `validateContentPath` before any GitHub request is sent.
 *
 * ERROR CONTRACT
 *
 * Failures surface as `ContentAdapterError` whose `detail` is the shared,
 * safe `ErrorDetail` vocabulary (task 3.1 `ErrorDomain`), so future HTTP
 * handlers can map to the standard error envelope with a single
 * `errorDetail(detail)` passthrough. Messages never contain credentials,
 * tokens, Authorization headers, upstream error text, or file content:
 *
 * - A definitive GitHub 401 surfaces as `detail.code === 'UNAUTHORIZED'`
 *   and MUST remain distinguishable so the future HTTP integration can run
 *   the existing session-invalidation behavior.
 * - Rate limiting (429, or 403 with an exhausted rate-limit window)
 *   surfaces as `RATE_LIMITED` and stays distinct from an ordinary 403
 *   permission denial (`REPO_NOT_ALLOWED`).
 * - `SHA_CONFLICT` details carry the file's current blob SHA
 *   (`ShaConflictErrorDetail`) for the future `currentSha` HTTP field.
 *
 * NO ROUTES
 *
 * Task 4.1 registers no HTTP routes and changes no existing endpoints.
 */

import type {
  ContentResult,
  DirectoryListing,
  ErrorDetail,
  FileContent,
} from '../../shared/types.js';

/**
 * The minimal structural view of the GitHub client the adapter needs.
 * The installed Octokit (`octokit@3.x`, rest endpoint methods) satisfies
 * this interface directly; tests supply mocks.
 *
 * - `getContent` — `GET /repos/{owner}/{repo}/contents/{path}` (directory
 *   listing or single file object).
 * - `createOrUpdateFileContents` — `PUT /repos/{owner}/{repo}/contents/{path}`
 *   (create without `sha`, SHA-protected update with `sha`).
 */
export interface ContentReposApi {
  getContent(params: {
    readonly owner: string;
    readonly repo: string;
    readonly path: string;
    /**
     * Pin the read to a specific commit SHA (an immutable snapshot). Task
     * 4.7's rename captures the branch tip first and pins BOTH source and
     * destination reads to it, so the checks describe one consistent commit.
     */
    readonly ref?: string;
  }): Promise<{ readonly data: unknown }>;
  createOrUpdateFileContents(params: {
    readonly owner: string;
    readonly repo: string;
    readonly path: string;
    readonly message: string;
    /** Base64-encoded UTF-8 file content. */
    readonly content: string;
    /** Expected blob SHA for SHA-protected updates; omitted for creates. */
    readonly sha?: string;
  }): Promise<{ readonly data: unknown }>;
  /**
   * `GET /repos/{owner}/{repo}` — the repository object. Task 4.7's atomic
   * rename reads its `default_branch` (the branch the Contents API targets by
   * default, and the one the rename commits to).
   */
  get?(params: {
    readonly owner: string;
    readonly repo: string;
  }): Promise<{ readonly data: unknown }>;
}

/**
 * The minimal git-data-API surface Task 4.7's atomic rename needs. The
 * installed Octokit (`octokit@3.x`) satisfies this directly under `rest.git`;
 * tests supply mocks.
 *
 * - `createTree` — `POST .../git/trees` (build a tree on a base; an empty
 *   entry `sha` deletes that path).
 * - `getCommit` — `GET .../git/commits/{commit_sha}` (exposes the commit's tree).
 * - `createCommit` — `POST .../git/commits` (a commit on a tree with explicit
 *   parents).
 * - `getRef` — `GET .../git/ref/{ref}` (resolve a ref to its object).
 * - `updateRef` — `POST .../git/refs/{ref}` (move a ref; `force` is always
 *   false here — a rename never force-updates a branch).
 */
export interface ContentGitApi {
  createTree(params: {
    readonly owner: string;
    readonly repo: string;
    readonly base_tree: string;
    readonly tree: {
      readonly path?: string;
      readonly mode?: '100644' | '100755' | '040000' | '160000' | '120000';
      readonly type?: 'tree' | 'blob' | 'commit';
      readonly sha?: string | null;
      readonly content?: string;
    }[];
  }): Promise<{ readonly data: unknown }>;
  getCommit(params: {
    readonly owner: string;
    readonly repo: string;
    readonly commit_sha: string;
  }): Promise<{ readonly data: unknown }>;
  createCommit(params: {
    readonly owner: string;
    readonly repo: string;
    readonly message: string;
    readonly tree: string;
    readonly parents: string[];
  }): Promise<{ readonly data: unknown }>;
  getRef(params: {
    readonly owner: string;
    readonly repo: string;
    readonly ref: string;
  }): Promise<{ readonly data: unknown }>;
  updateRef(params: {
    readonly owner: string;
    readonly repo: string;
    readonly ref: string;
    readonly sha: string;
    readonly force: boolean;
  }): Promise<{ readonly data: unknown }>;
}

/** A GitHub client (real Octokit or test mock) carrying the user's token. */
export interface ContentClient {
  readonly rest: {
    readonly repos: ContentReposApi;
    readonly git?: ContentGitApi;
  };
}

/**
 * The content operations exposed by the adapter. Parameters follow Task
 * 4.1 exactly: repository reference plus the path relative to the
 * configured content root (and, for writes, UTF-8 content plus an optional
 * commit message / expected SHA).
 */
export interface ContentAdapter {
  /** The server-resolved content root for the target repository. */
  readonly contentRoot: string;

  /**
   * Task 4.2 — read a single path: the directory listing when the path is
   * empty or denotes a directory, the UTF-8 file content when it denotes a
   * file. One upstream request per call; the Contents API response shape
   * (array vs. single object) determines which result is returned. Never
   * recurses and never reaches outside the content root.
   */
  getContent(
    owner: string,
    repo: string,
    path: string,
  ): Promise<ContentResult>;

  /**
   * List the immediate children of a directory inside the content root.
   * `path` is relative to the content root; the empty path lists the
   * content root itself. Never recurses and never reaches outside the root.
   */
  listContent(
    owner: string,
    repo: string,
    path: string,
  ): Promise<DirectoryListing>;

  /**
   * Read a UTF-8 file inside the content root, returned exactly as stored
   * (no Markdown rendering, sanitization, or rewriting — that is the web
   * preview layer's responsibility).
   */
  readContent(
    owner: string,
    repo: string,
    path: string,
  ): Promise<FileContent>;

  /**
   * Create a new file. Fails with `FILE_EXISTS` when anything already
   * exists at the path (checked before the write; the write is never
   * silently overwritten). The commit is attributed by GitHub through the
   * authenticated token (no fabricated committer metadata).
   */
  createContent(
    owner: string,
    repo: string,
    path: string,
    content: string,
    message?: string,
  ): Promise<WriteResult>;

  /**
   * Update an existing file with SHA-based conflict detection. Fails with
   * `FILE_NOT_FOUND` when the file does not exist, and with
   * `SHA_CONFLICT` (carrying the current blob SHA) when the expected SHA
   * does not match — a newer version is never silently overwritten.
   */
  updateContent(
    owner: string,
    repo: string,
    path: string,
    content: string,
    expectedSha: string,
    message?: string,
  ): Promise<WriteResult>;

  /**
   * Design-gitdatnote-ui task 4.2 (repository-image scenario) — read a
   * single image file from ANYWHERE inside the repository (not scoped to
   * the content root: preview images may live in `Images/`, `static/`, or
   * beside the article). `path` is relative to the repository root and
   * must stay inside it. Returns the raw image bytes with a content type
   * derived from the byte payload itself (magic bytes), never from the
   * file name. Rejects: paths escaping the repository root (`PATH_INVALID`,
   * before any upstream request), directories, images above the supported
   * size limit (GitHub's inline-content threshold — 1 MB per GitHub's
   * documentation, 1 MiB in practice — including LFS pointers:
   * `CONTENT_TOO_LARGE`), and payloads that are not a supported image
   * format (PNG, JPEG, GIF, WebP).
   */
  readImage(owner: string, repo: string, path: string): Promise<ImageFile>;

  /**
   * Task 4.7 — rename an existing file without changing its bytes.
   *
   * `fromPath`/`toPath` are relative to the configured content root (the root
   * is applied exactly once); both must stay within it. Fails with
   * `FILE_NOT_FOUND` when the source is missing, `SHA_CONFLICT` (carrying the
   * current source SHA) when the source no longer matches `expectedSha`, and
   * `FILE_EXISTS` when anything already exists at the destination. The move
   * is atomic at the commit/ref level — one commit adds the destination (same
   * blob, bytes unchanged) and removes the source, then a NON-force branch
   * update — so a partial failure never leaves duplicates or loses data.
   * Returns the new path (relative to the content root) and the unchanged
   * blob SHA.
   */
  renameContent(
    owner: string,
    repo: string,
    fromPath: string,
    toPath: string,
    expectedSha: string,
    message?: string,
  ): Promise<WriteResult>;

  /**
   * Content-root configuration — verify that a candidate content root
   * (a repository-root-relative directory path) exists in the repository
   * before it is persisted as the repository's content root.
   *
   * `path` is relative to the REPOSITORY ROOT (the candidate root itself),
   * validated with the shared validator before any upstream request:
   * absolute paths, backslashes, control characters, and any traversal that
   * escapes the repository root are rejected with `PATH_INVALID`. The
   * empty root is rejected as well — a content root must name a directory
   * below the repository root (the built-in default is the fallback, not a
   * savable value). One read-only upstream Contents API call: a missing
   * path fails with `FILE_NOT_FOUND`; a path that exists but is not a
   * directory (a file, a symlink) fails with `PATH_INVALID`.
   *
   * Returns the canonical repository path of the verified directory — the
   * exact value the caller should persist.
   */
  verifyContentDirectory(owner: string, repo: string, path: string): Promise<string>;
}

/**
 * A supported image blob ready to serve: raw bytes plus the content type
 * detected from the payload (magic bytes). `path` is the normalized,
 * repository-root-relative path that was read.
 */
export interface ImageFile {
  readonly type: 'image';
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly sha: string;
  readonly size: number;
}

/**
 * Typed result of a successful write: the path relative to the content
 * root and the new blob SHA (mirrors the future `{ path, sha }` HTTP
 * responses of Tasks 4.3/4.4).
 */
export interface WriteResult {
  readonly path: string;
  readonly sha: string;
}

/**
 * Narrow service-level error for the content adapter. `detail` uses the
 * shared safe error vocabulary; `message` is the safe display message.
 * Future HTTP handlers translate it into the standard error envelope
 * without re-deriving anything (and keep a definitive `UNAUTHORIZED`
 * distinguishable for session invalidation).
 */
export class ContentAdapterError extends Error {
  constructor(
    public readonly detail: ErrorDetail,
  ) {
    super(detail.message);
    this.name = 'ContentAdapterError';
  }
}

/**
 * Dependencies injected at construction (the narrowly scoped boundary).
 *
 * - `client`: an authenticated client built from the currently valid,
 *   refreshed GitHub App user access token of the authenticated user.
 * - `contentRoot`: the content root resolved server-side for the target
 *   repository (never browser-supplied).
 */
export interface ContentAdapterDeps {
  readonly client: ContentClient;
  readonly contentRoot: string;
}
