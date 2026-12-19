/**
 * Shared domain types for GitDatNote repository content operations.
 *
 * Platform-independent: no Octokit response types, no DOM types, no Node
 * types. These mirror the API contract in design.md (A-05) and the
 * `repository-content` specification.
 */

/**
 * Default repository content root (design.md A-05). The built-in fallback
 * applied when a repository has no saved content root override (the
 * per-repository setting is saved through
 * `/api/repos/{owner}/{repo}/settings/content-root`).
 */
export const DEFAULT_CONTENT_ROOT = 'src/posts';

/** A repository the connected user can operate on (API `GET /api/repositories`). */
export interface Repository {
  /** Repository owner (GitHub user or organization login). */
  owner: string;
  /** Repository name. */
  name: string;
  /**
   * Content root within the repository, relative to the repository root,
   * forward slashes (e.g. `Journal`, `src/posts`).
   */
  contentRoot: string;
  /**
   * Content-root configuration revision: `0` when the built-in default
   * applies, `1` after the first saved override, incrementing with every
   * save. Article write requests must carry the revision they observed so
   * the server can reject a stale write after a root change (`409
   * CONTENT_ROOT_CHANGED`) — the browser still never chooses the
   * destination root; the value only proves the observed root is still
   * current. Optional on the wire for backward compatibility; a missing
   * value parses to `0` (the default root's revision).
   */
  contentRootRevision?: number;
  /** Whether the current user may read the repository. */
  canRead: boolean;
  /** Whether the current user may write to the repository. */
  canWrite: boolean;
  /**
   * Whether the repository is private. Field name matches the API wire
   * format (`"private"`).
   */
  private: boolean;
}

/**
 * Where a repository's configured content root comes from
 * (API `GET /api/repos/{owner}/{repo}/settings/content-root`).
 */
export type ContentRootSource = 'saved' | 'default';

/**
 * The per-repository content root setting (API contract).
 *
 * `contentRoot` is the effective content root — the saved override when
 * one exists, otherwise the built-in default. `source` distinguishes the
 * two so the client can tell a user-saved value from the fallback without
 * string-comparing against the default.
 */
export interface ContentRootSetting {
  /** Content root, relative to the repository root, forward slashes. */
  contentRoot: string;
  /** `'saved'` for a persisted user override, `'default'` for the fallback. */
  source: ContentRootSource;
  /**
   * The configuration revision this root is at: `0` for the built-in
   * default, `1` after the first save, incrementing with every save. The
   * same value `GET /api/repositories` reports as
   * `Repository.contentRootRevision` for this repository. Optional on the
   * wire for backward compatibility.
   */
  revision?: number;
}

/** File content within the content root (API 200 file response). */
export interface FileContent {
  type: 'file';
  /** Path relative to the content root, forward slashes. */
  path: string;
  /** File content, UTF-8 decoded. */
  content: string;
  /** Git blob SHA as reported by the GitHub Contents API. */
  sha: string;
  /** File size in bytes. */
  size: number;
}

/** A single entry in a directory listing. */
export interface DirectoryChild {
  /** Entry name (file or directory name, not a path). */
  name: string;
  type: 'file' | 'dir';
  /** Git SHA of the entry. */
  sha: string;
  /** Entry size in bytes. */
  size: number;
}

/** A directory within the content root (API 200 directory response). */
export interface DirectoryListing {
  type: 'directory';
  /** Path relative to the content root; empty string for the root itself. */
  path: string;
  /** Immediate children of the directory. */
  children: DirectoryChild[];
}

/** Result of a content read: a file, or a directory listing. */
export type ContentResult = FileContent | DirectoryListing;

/** Machine-readable error codes (API contract, design.md A-05). */
export type ErrorDomain =
  | 'UNAUTHORIZED'
  | 'REPO_NOT_ALLOWED'
  | 'CSRF_INVALID'
  | 'PATH_INVALID'
  | 'FILE_NOT_FOUND'
  | 'FILE_EXISTS'
  | 'SHA_CONFLICT'
  | 'CONTENT_ROOT_CHANGED'
  | 'CONTENT_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'GITHUB_UNAVAILABLE'
  | 'INTERNAL_ERROR';

/** HTTP status values used by the standard API error format. */
export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502;

/** The `error` object of the standard API error response. */
export interface ErrorDetail {
  code: ErrorDomain;
  /** Human-readable, client-safe message. Never contains stack traces, tokens, or request content. */
  message: string;
  /** Whether the client should offer a retry (UI retry button). */
  retryable: boolean;
  status: ErrorStatus;
  /**
   * Optional validated rate-limit delay in whole seconds (task 4.5).
   * Present only on `RATE_LIMITED` details when the upstream supplied a
   * trustworthy delay; the HTTP layer surfaces it as a `Retry-After`
   * response header. Optional and backward-compatible: existing
   * envelopes omit the field entirely.
   */
  retryAfterSeconds?: number;
}

/** The standard API error response body. */
export interface ErrorResponse {
  error: ErrorDetail;
}

/**
 * The `error` object of a `SHA_CONFLICT` response: the standard fields
 * plus the file's current blob SHA. The `repository-content` specification
 * requires that a stale update be rejected with `409 SHA_CONFLICT` and
 * that the response "include the current SHA in the response", so the
 * conflict response extends the standard error shape with exactly this
 * one field.
 */
export interface ShaConflictErrorDetail extends ErrorDetail {
  code: 'SHA_CONFLICT';
  /** Current blob SHA of the file at the time of the conflict. */
  currentSha: string;
}

/** API error response body for `SHA_CONFLICT` (409). */
export interface ShaConflictErrorResponse {
  error: ShaConflictErrorDetail;
}

/**
 * The `error` object of a `CONTENT_ROOT_CHANGED` response: the standard
 * fields plus the repository's current content-root revision. Article
 * write requests must carry the content-root revision they observed (from
 * `GET /api/repositories` or the settings read); the server re-resolves
 * the root at write time — it never takes a destination from the browser —
 * and rejects the write with `409 CONTENT_ROOT_CHANGED` when the observed
 * revision is stale. The response carries the current revision so the
 * client can refresh its state (re-fetch the repository list) and retry
 * with the current value.
 */
export interface ContentRootChangedErrorDetail extends ErrorDetail {
  code: 'CONTENT_ROOT_CHANGED';
  /** The content-root configuration revision the repository is at now. */
  currentRevision: number;
}

/** API error response body for `CONTENT_ROOT_CHANGED` (409). */
export interface ContentRootChangedErrorResponse {
  error: ContentRootChangedErrorDetail;
}

/**
 * Path naming convention (design.md A-02/A-05):
 * - `RelativePath`   — path relative to the content root (what the API uses).
 * - `RepositoryPath` — the same path resolved against the content root
 *   (what the GitHub Contents API addresses, relative to the repository root).
 */
export type RelativePath = string;
export type RepositoryPath = string;
