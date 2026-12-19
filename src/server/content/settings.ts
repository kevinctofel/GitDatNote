/**
 * Persistent per-repository content root configuration.
 *
 * The content root of an authorized repository is a server-side setting
 * scoped to the (owner, repo) pair. When the user saves a new content root,
 * the canonicalized directory path is persisted in a dedicated SQLite table
 * (`repository_content_roots`) inside the session database file — the same
 * file, a separate table, following the established pattern of the pending
 * authorization state store (task 3.2) and the session store (task 3.1).
 *
 * Each row also carries a monotonically increasing `revision`: `1` after
 * the first save, incremented by one on every subsequent save. The revision
 * is the server-side staleness token for article writes: write requests
 * carry the revision they observed (from `GET /api/repositories` or the
 * settings read), and the server rejects the write with `409
 * CONTENT_ROOT_CHANGED` when the repository is at a newer revision — a
 * stale write after a root change. The destination root itself is always
 * server-resolved; the revision only proves the observed root is still
 * current, so the browser never chooses a write destination. A repository
 * with no saved override sits at revision `0` (the built-in default).
 *
 * The built-in default (`DEFAULT_CONTENT_ROOT`) remains the fallback when no
 * override is saved (or when the store is unavailable). Stored values are
 * always canonical: no leading slash, no backslashes, no control characters,
 * no `..` segments, never empty. Every read defensively revalidates the
 * stored value: a corrupted or otherwise invalid row can never leak an
 * unsafe path into a content operation — it is reported as a warning and the
 * default root applies (at revision `0`).
 *
 * The store performs no authorization: callers MUST have enforced the
 * established authenticated boundary (session + per-repository check) before
 * reading or writing a setting.
 */

import Database from 'better-sqlite3';

import { DEFAULT_CONTENT_ROOT, type ContentRootSource } from '../../shared/types.js';
import { validateContentPath } from '../../shared/validate.js';
import type { Logger } from '../middleware/logging.js';

type DatabaseHandle = InstanceType<typeof Database>;

/**
 * The result of a single content-root lookup, distinguishing the three states
 * the store can report: no row was ever saved (`absent` — a healthy store
 * confirming no override, so the built-in default applies), a row was saved
 * and revalidated successfully (`saved` — the canonical path and the
 * repository's configuration revision, the stale-write token a client must
 * echo on article writes; `0` for the built-in default), or a row exists but
 * failed revalidation (`invalid` — the server must not act on it). Callers
 * that fail closed (article writes) rely on this distinction; read paths
 * (listing, the settings read) treat both `absent` and `invalid` as the
 * built-in default.
 */
export type ContentRootLookup =
  | { readonly status: 'absent' }
  | {
      readonly status: 'saved';
      /** Canonical content root (no leading slash, no backslashes). */
      readonly contentRoot: string;
      /** `1` after the first save; increments with every subsequent save. */
      readonly revision: number;
    }
  | { readonly status: 'invalid' };

/**
 * Durable store for per-repository content root overrides.
 */
export interface ContentRootStore {
  /**
   * Read the saved content root for a repository in a single lookup,
   * reporting one of three states: no override was saved (`absent` — the
   * built-in default applies), a saved row revalidated successfully
   * (`saved` — the canonical path and configuration revision), or a saved
   * row failed revalidation (`invalid` — never returned as a value). The
   * distinction between `absent` and `invalid` is what lets the fail-closed
   * write path block on a corrupt row while a healthy no-override store
   * still resolves to the default.
   */
  get(owner: string, repo: string): ContentRootLookup;
  /**
   * Save (upsert) the content root for a repository. `contentRoot` must be
   * a non-empty canonical repository-root-relative directory path; throws
   * if the value would not validate — an invalid value is never persisted.
   * Returns the configuration revision the repository is at after the
   * write: `1` on the first save, the previous revision plus one on a
   * subsequent save.
   */
  set(owner: string, repo: string, contentRoot: string, nowMs: number): number;
  /** Close the underlying database handle (idempotent). */
  close(): void;
}

/**
 * Resolve the effective content root for a repository: the saved override,
 * or the built-in default when the store is unavailable or no override is
 * saved.
 */
export function resolveContentRoot(
  store: ContentRootStore | null,
  owner: string,
  repo: string,
): string {
  if (store === null) {
    return DEFAULT_CONTENT_ROOT;
  }
  const lookup = store.get(owner, repo);
  return lookup.status === 'saved' ? lookup.contentRoot : DEFAULT_CONTENT_ROOT;
}

/**
 * Resolve the full content root setting for a repository: the effective
 * root, where it comes from, and the configuration revision. The revision
 * is `0` when the built-in default applies — or when a stored row fails
 * revalidation (the row is treated as absent for resolution, with a
 * warning) — and `1` or greater for a saved override.
 */
export function resolveContentRootSetting(
  store: ContentRootStore | null,
  owner: string,
  repo: string,
): { contentRoot: string; source: ContentRootSource; revision: number } {
  if (store === null) {
    return { contentRoot: DEFAULT_CONTENT_ROOT, source: 'default', revision: 0 };
  }
  const lookup = store.get(owner, repo);
  if (lookup.status === 'saved') {
    return {
      contentRoot: lookup.contentRoot,
      source: 'saved',
      revision: lookup.revision,
    };
  }
  // Absent (no override) and invalid (a saved row failed revalidation) both
  // serve the built-in default on read paths: listing and the settings read
  // are reads, and the built-in directory is always safe to display. The
  // fail-closed write path uses `readContentRootSnapshot`, which blocks on
  // `invalid`.
  return { contentRoot: DEFAULT_CONTENT_ROOT, source: 'default', revision: 0 };
}

/**
 * A single-read snapshot of the content-root setting for a repository, used
 * by article writes so the staleness check and the destination root come
 * from the SAME read. `ok: true` when a valid setting is established (a
 * saved override, or the built-in default when a healthy store confirms no
 * override); `ok: false` when the server cannot establish a valid setting —
 * the store is unavailable, or a saved row failed revalidation — and the
 * write must be blocked before any upstream request.
 */
export type ContentRootSnapshot =
  | {
      readonly ok: true;
      readonly contentRoot: string;
      readonly source: ContentRootSource;
      readonly revision: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'store-unavailable' | 'invalid-row';
    };

/**
 * Read the content-root setting for a repository exactly once and return a
 * snapshot the caller uses for BOTH the revision check and the destination
 * root, so the two can never disagree: a setting change between an older
 * check and a destination lookup can no longer redirect the write to a newly
 * configured root. The snapshot is `ok` only when a valid setting is
 * established; it is not `ok` when the store is unavailable or a saved row
 * failed revalidation (the write is then blocked with no upstream mutation).
 */
export function readContentRootSnapshot(
  store: ContentRootStore | null,
  owner: string,
  repo: string,
): ContentRootSnapshot {
  if (store === null) {
    return { ok: false, reason: 'store-unavailable' };
  }
  const lookup = store.get(owner, repo);
  if (lookup.status === 'saved') {
    return {
      ok: true,
      contentRoot: lookup.contentRoot,
      source: 'saved',
      revision: lookup.revision,
    };
  }
  if (lookup.status === 'invalid') {
    return { ok: false, reason: 'invalid-row' };
  }
  return {
    ok: true,
    contentRoot: DEFAULT_CONTENT_ROOT,
    source: 'default',
    revision: 0,
  };
}

/**
 * Validate a candidate content root against the repository root and return
 * its canonical form. Returns `null` when the candidate is invalid —
 * including the empty root, which is rejected: a content root must name a
 * directory below the repository root (the default root is not expressed as
 * an override, it is the fallback).
 */
function canonicalContentRoot(candidate: string): string | null {
  const validation = validateContentPath(candidate, '', 'directory');
  if (!validation.ok) {
    return null;
  }
  if (validation.repositoryPath === '') {
    return null;
  }
  return validation.repositoryPath;
}

/**
 * Open the content root store on the given SQLite file (creating the file
 * and table when needed). The caller owns the resulting handle: `close`
 * must run when the server shuts down.
 *
 * Databases created before the revision column existed are migrated in
 * place: the column is added with a default of `1`, which is correct for a
 * pre-existing row (it represents at least one saved override).
 */
export function openContentRootStore(
  dbPath: string,
  logger: Logger,
): ContentRootStore {
  let db: DatabaseHandle | null = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS repository_content_roots (
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      content_root TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (owner, repo)
    );
  `);

  // Migration for databases that predate the revision column: ALTER TABLE
  // ADD COLUMN ... NOT NULL DEFAULT fills existing rows with the default,
  // so every pre-existing override lands at revision 1.
  const columns = db
    .prepare('PRAGMA table_info(repository_content_roots)')
    .all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'revision')) {
    db.exec(
      'ALTER TABLE repository_content_roots ADD COLUMN revision INTEGER NOT NULL DEFAULT 1',
    );
  }

  const fetchRoot = db.prepare(
    'SELECT content_root, revision FROM repository_content_roots WHERE owner = ? AND repo = ?',
  );
  const upsert = db.prepare(
    `INSERT INTO repository_content_roots (owner, repo, content_root, updated_at, revision)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (owner, repo) DO UPDATE SET
       content_root = excluded.content_root,
       updated_at = excluded.updated_at,
       revision = repository_content_roots.revision + 1`,
  );
  const fetchRevision = db.prepare(
    'SELECT revision FROM repository_content_roots WHERE owner = ? AND repo = ?',
  );

  return {
    get(owner: string, repo: string): ContentRootLookup {
      const row = fetchRoot.get(owner, repo) as
        | { content_root: string; revision: number }
        | undefined;
      if (row === undefined) {
        return { status: 'absent' };
      }
      const canonical = canonicalContentRoot(row.content_root);
      if (canonical === null) {
        // A stored value that no longer validates must never reach a content
        // operation: report it as `invalid` so the fail-closed write path can
        // block on it (read paths fall back to the default). The row is left
        // untouched (diagnostics only — no silent repair of durable state).
        logger.warn({
          event: 'content_root_row_invalid',
          owner,
          repo,
        });
        return { status: 'invalid' };
      }
      return { status: 'saved', contentRoot: canonical, revision: row.revision };
    },
    set(owner: string, repo: string, contentRoot: string, nowMs: number): number {
      const canonical = canonicalContentRoot(contentRoot);
      if (canonical === null) {
        // Defense in depth: the HTTP layer validates before persisting; this
        // guard makes it impossible for any caller to store an unsafe root.
        throw new Error('Invalid content root value');
      }
      upsert.run(owner, repo, canonical, nowMs);
      const revisionRow = fetchRevision.get(owner, repo) as { revision: number };
      return revisionRow.revision;
    },
    close(): void {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // Already closed; nothing to do.
        }
        db = null;
      }
    },
  };
}
