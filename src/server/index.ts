/**
 * GitDatNote backend entry point (OpenSpec task 2.4).
 *
 * A standalone Node HTTP server using only built-in modules:
 * - `GET /api/health` -> `200 { "status": "ok" }` (no authentication; confirms
 *   only that the HTTP process is responding — not GitHub or SQLite).
 * - Unknown `/api/*` route -> standard JSON 404 envelope.
 * - Malformed request targets (request lines that `new URL()` cannot parse,
 *   e.g. an absolute-form `http://x:99999/`) -> safe shared `PATH_INVALID`
 *   422 envelope; the request log line uses a fixed marker path and never
 *   echoes the raw target.
 * - Non-`/api` paths -> plain-text 404 (the frontend is served by Vite in dev
 *   and by static hosting in production).
 * - Structured request logging: method, route label, status, duration. Never
 *   logs bodies, query strings, headers, or credentials. Request lines log
 *   a minimal, deterministic route label (`labelRequestPath`) rather than
 *   raw path segments.
 * - Standard API error handling via the shared contracts in `src/shared`.
 *
 * Authentication routes (task 3.2), all server-side:
 * - `GET /api/auth/github/start` -> 302 to GitHub's App authorization URL.
 * - `GET /api/auth/github/callback` -> validates state/browser binding,
 *   exchanges the code, creates an encrypted session, 302 to `/`.
 * - `GET /api/session` -> `{ connected: false }` or `{ connected: true,
 *   user: { login, name, avatarUrl }, csrfToken }`.
 * - `POST /api/auth/logout` -> CSRF-protected session deletion (204).
 * - `GET /api/repositories` -> authenticated repository discovery boundary.
 *   Every entry carries the server-resolved `contentRoot` (the saved
 *   per-repository override, or the built-in default) and the
 *   `contentRootRevision` (0 for the built-in default, 1 after the first
 *   saved override, incrementing with every save).
 *
 * Per-repository content root configuration:
 * - `GET /api/repos/{owner}/{repo}/settings/content-root` -> `{
 *   contentRoot, source, revision }`, the saved override (`'saved'`) or the
 *   built-in default (`'default'`) with its configuration revision; read
 *   access, no upstream request.
 * - `PUT /api/repos/{owner}/{repo}/settings/content-root` -> CSRF-protected
 *   save of a new content root (body `{ contentRoot }`): validated with the
 *   shared path validator and verified to exist as a directory in the
 *   repository (one read-only upstream Contents API call) before persisting;
 *   a failed or rejected save never writes. Write access. Responds with the
 *   new `{ contentRoot, source: 'saved', revision }`.
 *
 * Every article write (`POST /content`, `PUT /content`, `POST
 * /content/rename`) REQUIRES `contentRootRevision` — the revision the
 * client observed — in its JSON body. The destination root is always
 * server-resolved (the browser never supplies it); the revision is the
 * staleness token: a missing or malformed revision is `422 PATH_INVALID`,
 * and a stale revision (the root changed after the client loaded its state)
 * is `409 CONTENT_ROOT_CHANGED` carrying the current revision, in both
 * cases before any upstream request is made.
 *
 * The content surface (`GET/POST/PUT /api/repos/{owner}/{repo}/content`,
 * `POST .../content/rename`, `GET .../content/image`) resolves the same
 * per-repository content root for every operation, so the picker and all
 * article operations share one root.
 *
 * Centralized CSRF security boundary (task 3.3): every state-changing
 * (`POST`/`PUT`/`DELETE`) `/api/*` request must pass session authentication
 * plus the session-bound `X-CSRF-Token` header before any handler executes
 * (see `src/server/middleware/csrf.ts`). Read-only routes — including the
 * GitHub OAuth callback, which validates its own state parameter — are
 * unaffected.
 * Missing GitHub App credentials make these routes fail safely (redirect to
 * `/error?reason=auth_unconfigured` or 401) without affecting health,
 * logging, or frontend serving.
 *
 * Configuration (environment variables):
 * - `PORT`     — listen port (default: 3000, matching the Vite `/api` proxy).
 *   If `PORT` is set to a value that is not a base-10 integer in 1–65535
 *   (e.g. `3999abc`), the server logs `invalid_port` and exits with code 1
 *   instead of silently falling back to the default port.
 * - `HOST`     — bind address (default: 127.0.0.1).
 * - `LOG_LEVEL` — debug | info | warn | error (default: info).
 */

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createLogger,
  labelRequestPath,
  logRequest,
  resolveLogLevel,
} from './middleware/logging.js';
import type { Logger, LogLevel } from './middleware/logging.js';
import { sendApiNotFound, sendJsonError, sendUnexpectedError } from './middleware/errorHandling.js';
import { checkCsrf, respondToCsrf } from './middleware/csrf.js';
import {
  enforceContentBoundary,
  matchContentRepositoryRef,
  matchRepositorySettingsRef,
  type ContentRepositoryRef,
} from './middleware/repositoryAuth.js';
import {
  createAuthenticatedContentClient,
  createContentAdapter,
} from './content/index.js';
import { ContentAdapterError, type ContentClient, type ImageFile } from './content/types.js';
import {
  openContentRootStore,
  resolveContentRootSetting,
  readContentRootSnapshot,
  type ContentRootStore,
} from './content/settings.js';
import { DEFAULT_CONTENT_ROOT, type ContentRootSetting, type ContentResult } from '../shared/types.js';
import { contentRootChangedDetail, errorDetail } from '../shared/errors.js';
import {
  handleAuthCallback,
  handleAuthStart,
  handleLogout,
  handleRepositories,
  handleSession,
  resolveAuthConfig,
  type AuthRouteDeps,
} from './auth/index.js';
import { createTokenRefreshService } from './auth/refresh.js';
import type { PendingStateStore } from './auth/index.js';
import { openPendingStateStore } from './auth/state.js';
import {
  openSessionStorage,
  resolveSessionConfig,
  resolveCookieSecure,
  SessionStorageError,
  type SessionConfig,
  type SessionStorage,
} from './session/index.js';
import type { StoredSession } from './session/types.js';

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';
const JSON_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'application/json; charset=utf-8',
};
/**
 * Fixed marker logged for requests whose target `new URL()` cannot parse.
 * Never echoes the raw target: an absolute-form request line may carry
 * credentials in its userinfo/query.
 */
const UNPARSEABLE_PATH = '(unparseable)';

export interface AppOptions {
  /** Log level; defaults to the `LOG_LEVEL` environment variable (`info`). */
  readonly logLevel?: LogLevel;
  /** Environment map (defaults to `process.env`); tests inject fakes. */
  readonly env?: Record<string, string | undefined>;
  /** Injectable fetch for GitHub calls (tests mock all upstream traffic). */
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Injectable clock (epoch milliseconds) for deterministic tests. */
  readonly now?: () => number;
  /**
   * Task 4.2: injectable factory for the authenticated content client of
   * the read-only content endpoint. Defaults to
   * `createAuthenticatedContentClient`. Tests inject a factory that
   * records which access token it receives, proving the handler builds
   * its client from the authorized-request credential (possibly
   * refreshed) rather than a fresh session-storage read.
   */
  readonly contentClientFactory?: (accessToken: string) => ContentClient;
  /**
   * Injectable content root store. Defaults to opening the store from the
   * session database file. Tests may inject `null` to simulate an
   * unavailable store (the fail-closed write contract: a write with
   * revision 0 cannot be verified, so it is rejected before any upstream
   * request) or a fake store.
   */
  readonly contentRootStore?: ContentRootStore | null;
}

/**
 * Build the HTTP application (route dispatch + logging + error boundary).
 * Exported so tests can bind to an ephemeral port; the process entry point
 * (`main`) performs the actual listen.
 */
export function createApp(options: AppOptions = {}): Server {
  const logger = createLogger(options.logLevel ?? resolveLogLevel());
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const cookieSecure = resolveCookieSecure(env);

  // Task 3.1 session storage and task 3.2 pending-authorization state both
  // live in the same SQLite file but in separate tables with separate
  // lifetimes. A broken session database degrades auth safely: the auth
  // endpoints report 401 / a safe error, while health, logging, and
  // frontend serving keep working. The per-repository content root
  // setting (this change) is a third table in the same file: when the
  // database is unavailable the built-in default content root simply
  // applies everywhere (no override can be read or saved).
  let session: { storage: SessionStorage; config: SessionConfig } | null = null;
  let stateStore: PendingStateStore | null = null;
  let contentRootStore: ContentRootStore | null = null;
  try {
    const config = resolveSessionConfig(env, now);
    session = { storage: openSessionStorage(config), config };
    stateStore = openPendingStateStore(config.dbPath, logger, now);
    // An explicitly injected store (including `null` to simulate
    // unavailability) is used as-is; otherwise the store is opened from
    // the session database file.
    contentRootStore =
      options.contentRootStore !== undefined
        ? options.contentRootStore
        : openContentRootStore(config.dbPath, logger);
  } catch (err) {
    const code = err instanceof SessionStorageError ? err.code : 'DB_ERROR';
    logger.warn({ event: 'session_storage_unavailable', code });
  }

  const authResult = resolveAuthConfig(env);
  const authConfig = authResult.status === 'ok' ? authResult.config : null;
  if (authResult.status === 'unconfigured') {
    logger.warn({ event: 'auth_not_configured', reason: authResult.reason });
  }

  // Task 3.5: token refresh service. Both auth configuration and session
  // storage must be available; otherwise authenticated routes fall back to
  // the stored token without refresh capability (existing error mapping).
  const refresh =
    authConfig !== null && session !== null
      ? createTokenRefreshService({
          storage: session.storage,
          authConfig,
          now,
          fetchImpl,
          logger,
        })
      : null;

  const authDeps: AuthRouteDeps = {
    logger,
    now,
    fetchImpl,
    authConfig,
    stateStore,
    session,
    refresh,
    cookieSecure,
    // The content-root setting (the server-resolved root AND its revision)
    // from a SINGLE read per repository. Repository discovery stamps both on
    // every entry so the picker and every article operation share one root
    // and one staleness token; the revision is the token article write
    // requests must echo back so a stale write after a root change is
    // rejected with 409 CONTENT_ROOT_CHANGED. One read per entry keeps the
    // stamped root and its token consistent (a setting change mid-listing
    // cannot produce an entry whose root and revision disagree).
    contentRootSettingResolver: (owner, repo) => {
      const setting = resolveContentRootSetting(contentRootStore, owner, repo);
      return { contentRoot: setting.contentRoot, revision: setting.revision };
    },
  };

  // Task 4.2: the authenticated content client factory for the read-only
  // content endpoint. The default builds the real Octokit client from the
  // access token carried by the authorized-boundary outcome (the exact,
  // possibly refreshed credential of the authorized request — never a
  // fresh session-storage read); tests may inject a factory that records
  // the token it receives. One client per operation context, never shared
  // or cached across requests.
  const contentClientFactory =
    options.contentClientFactory ?? createAuthenticatedContentClient;

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const startedAt = process.hrtime.bigint();
    // URL parsing lives inside the handler's exception boundary: a malformed
    // request target must not become an uncaught synchronous exception.
    let pathname: string;
    let urlParseFailed = false;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = UNPARSEABLE_PATH;
      urlParseFailed = true;
    }

    // Task 3.7: the request log line carries a deterministic route label
    // instead of the raw pathname. Routing itself still uses the raw
    // pathname (see the dispatch below).
    const logPath = urlParseFailed ? UNPARSEABLE_PATH : labelRequestPath(pathname);

    // Log exactly once per completed response, with the final status.
    res.on('finish', () => {
      const durationMs = Math.max(
        0,
        Math.round(Number(process.hrtime.bigint() - startedAt) / 1_000_000),
      );
      logRequest(logger, {
        method: req.method ?? 'GET',
        path: logPath,
        status: res.statusCode,
        durationMs,
      });
    });

    try {
      if (urlParseFailed) {
        // Malformed request target: safe shared PATH_INVALID envelope (422).
        sendJsonError(res, errorDetail('PATH_INVALID'));
        return;
      }

      // Centralized CSRF security boundary (task 3.3, design A-05): every
      // state-changing /api request must pass session authentication plus
      // the session-bound X-CSRF-Token header before any handler executes.
      // The authorization decision is unconditional: when session storage
      // is unavailable no authenticated session can exist, so the request
      // fails closed with the established 401 before route dispatch —
      // future state-changing handlers can never bypass this boundary.
      const method = req.method ?? 'GET';
      if (
        pathname.startsWith('/api/') &&
        (method === 'POST' || method === 'PUT' || method === 'DELETE')
      ) {
        if (session === null) {
          res.writeHead(401, JSON_HEADERS);
          res.end(JSON.stringify(errorDetail('UNAUTHORIZED')));
          return;
        }
        const csrf = checkCsrf(req, session.storage, logger);
        if (csrf.status !== 'ok') {
          respondToCsrf(res, csrf);
          return;
        }
        if (pathname === '/api/auth/logout' && method === 'POST') {
          handleLogout(res, authDeps, csrf.sessionId);
          return;
        }
        // Task 3.4 / 4.3 / 4.4: state-changing content operations pass the
        // CSRF boundary above, then the repository authorization boundary
        // with write access — authorization never substitutes for CSRF, and
        // CSRF never substitutes for authorization.
        const contentRef = matchContentRepositoryRef(pathname);
        if (contentRef !== null) {
          // Task 4.3 / 4.4: POST on exactly /api/repos/{owner}/{repo}/content
          // is the file-creation endpoint, and PUT on that same path is the
          // file-update endpoint. Only those exact method+path pairs invoke
          // their handlers; every other state-changing request on the
          // content surface has no registered handler yet (later tasks) and
          // receives the standard 404 after passing write authorization.
          const contentEndpointPath = `/api/repos/${contentRef.owner}/${contentRef.repo}/content`;
          const isContentCreate = method === 'POST' && pathname === contentEndpointPath;
          const isContentUpdate = method === 'PUT' && pathname === contentEndpointPath;
          const isContentRename =
            method === 'POST' && pathname === `${contentEndpointPath}/rename`;
          void enforceContentBoundary(req, res, contentRef, 'write', authDeps, logger).then(
            (outcome) => {
              if (!outcome.authorized) {
                // The boundary has already written the safe error response.
                return;
              }
              if (isContentCreate) {
                void handleContentCreate(req, res, contentRef, outcome.session, {
                  authDeps,
                  logger,
                  contentClientFactory,
                  contentRootStore,
                }).catch((err: unknown) => {
                  sendUnexpectedError(res, logger, err);
                });
                return;
              }
              if (isContentUpdate) {
                void handleContentUpdate(req, res, contentRef, outcome.session, {
                  authDeps,
                  logger,
                  contentClientFactory,
                  contentRootStore,
                }).catch((err: unknown) => {
                  sendUnexpectedError(res, logger, err);
                });
                return;
              }
              if (isContentRename) {
                void handleContentRename(req, res, contentRef, outcome.session, {
                  authDeps,
                  logger,
                  contentClientFactory,
                  contentRootStore,
                }).catch((err: unknown) => {
                  sendUnexpectedError(res, logger, err);
                });
                return;
              }
              // Authorized: no state-changing content handler is registered
              // yet (a later task), so the standard 404 is the safe
              // response today.
              sendApiNotFound(res);
            },
          ).catch((err: unknown) => {
            sendUnexpectedError(res, logger, err);
          });
          return;
        }
        // Per-repository content root configuration (state-changing):
        // PUT /api/repos/{owner}/{repo}/settings/content-root passes the
        // CSRF boundary above, then the repository authorization boundary
        // with write access — the same rules as the content surface it
        // configures. CSRF proves the request came from the authenticated
        // browser session; authorization proves the session is permitted
        // on the target repository.
        const settingsRef = matchRepositorySettingsRef(pathname);
        if (settingsRef !== null) {
          const contentRootPath = `/api/repos/${settingsRef.owner}/${settingsRef.repo}/settings/content-root`;
          const isContentRootSave = method === 'PUT' && pathname === contentRootPath;
          void enforceContentBoundary(req, res, settingsRef, 'write', authDeps, logger).then(
            (outcome) => {
              if (!outcome.authorized) {
                // The boundary has already written the safe error response.
                return;
              }
              if (isContentRootSave) {
                void handleContentRootSave(req, res, settingsRef, outcome.session, {
                  authDeps,
                  logger,
                  contentClientFactory,
                  contentRootStore,
                  now,
                }).catch((err: unknown) => {
                  sendUnexpectedError(res, logger, err);
                });
                return;
              }
              // Authorized, but no state-changing settings handler is
              // registered for this route: the standard 404 is the safe
              // response.
              sendApiNotFound(res);
            },
          ).catch((err: unknown) => {
            sendUnexpectedError(res, logger, err);
          });
          return;
        }
        // No handler is registered for this state-changing route. The
        // request already proved authentication and CSRF, so the safe
        // standard 404 is the established response.
        sendApiNotFound(res);
        return;
      }

      // Task 3.4 / 4.2: fail-closed authorization boundary for the
      // content-operation surface (/api/repos/{owner}/{repo}/content). This
      // boundary runs after the CSRF boundary above and never substitutes
      // for it: CSRF proves the request came from the authenticated browser
      // session; authorization proves the session is permitted on the
      // target repository. The boundary outcome carries the exact session
      // state (including any refreshed access token) the authorization
      // decision was made on.
      const contentRef = matchContentRepositoryRef(pathname);
      if (contentRef !== null) {
        // Task 4.2 (post-review correction): GET on exactly
        // /api/repos/{owner}/{repo}/content is the read-only content
        // endpoint (the requested path arrives in the `path` query
        // parameter, relative to the content root). Authorization
        // semantics are restored to the original Task 3.4 rule: every
        // GET and HEAD request on the content surface requires
        // repository read access; POST, PUT, DELETE, and other
        // state-changing operations require write access. Only the
        // exact GET endpoint invokes the content-read handler.
        const isContentRead =
          method === 'GET' &&
          pathname === `/api/repos/${contentRef.owner}/${contentRef.repo}/content`;
        // Task 4.2 (repository-image scenario): GET on exactly
        // /api/repos/{owner}/{repo}/content/image serves the raw bytes of
        // one supported image file from anywhere inside the repository.
        // The requested image path arrives in the `path` query parameter,
        // repository-root-relative (the preview resolves the article's
        // relative Markdown image reference against the actual article
        // directory before requesting it). Read access only — the same
        // authorization boundary as the content-read endpoint.
        const isContentImage =
          method === 'GET' &&
          pathname === `/api/repos/${contentRef.owner}/${contentRef.repo}/content/image`;
        const requiredAccess: 'read' | 'write' =
          method === 'GET' || method === 'HEAD' ? 'read' : 'write';
        void enforceContentBoundary(req, res, contentRef, requiredAccess, authDeps, logger).then(
          (outcome) => {
            if (!outcome.authorized) {
              // The boundary has already written the safe error response.
              return;
            }
            if (isContentRead) {
              void handleContentRead(req, res, contentRef, outcome.session, {
                authDeps,
                logger,
                contentClientFactory,
              }).catch((err: unknown) => {
                sendUnexpectedError(res, logger, err);
              });
              return;
            }
            if (isContentImage) {
              void handleContentImage(req, res, contentRef, outcome.session, {
                authDeps,
                logger,
                contentClientFactory,
              }).catch((err: unknown) => {
                sendUnexpectedError(res, logger, err);
              });
              return;
            }
            // Authorized, but no handler is registered for this route: the
            // standard 404 remains the safe response.
            sendApiNotFound(res);
          },
        ).catch((err: unknown) => {
          sendUnexpectedError(res, logger, err);
        });
        return;
      }

      // Per-repository content root configuration (read): GET
      // /api/repos/{owner}/{repo}/settings/content-root goes through the
      // same fail-closed authorization boundary as the content surface it
      // configures (read access for GET/HEAD, write access for any other
      // method), and reports the setting from durable server state only —
      // no upstream request is made.
      const settingsRef = matchRepositorySettingsRef(pathname);
      if (settingsRef !== null) {
        const contentRootPath = `/api/repos/${settingsRef.owner}/${settingsRef.repo}/settings/content-root`;
        const isContentRootRead = method === 'GET' && pathname === contentRootPath;
        const requiredAccess: 'read' | 'write' =
          method === 'GET' || method === 'HEAD' ? 'read' : 'write';
        void enforceContentBoundary(req, res, settingsRef, requiredAccess, authDeps, logger).then(
          (outcome) => {
            if (!outcome.authorized) {
              // The boundary has already written the safe error response.
              return;
            }
            if (isContentRootRead) {
              handleContentRootRead(res, settingsRef, {
                logger,
                contentRootStore,
              });
              return;
            }
            // Authorized, but no read settings handler is registered for
            // this route: the standard 404 remains the safe response.
            sendApiNotFound(res);
          },
        ).catch((err: unknown) => {
          sendUnexpectedError(res, logger, err);
        });
        return;
      }

      if (pathname === '/api/health' && req.method === 'GET') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (pathname === '/api/auth/github/start' && req.method === 'GET') {
        handleAuthStart(req, res, authDeps);
        return;
      }
      if (pathname === '/api/auth/github/callback' && req.method === 'GET') {
        // The callback query string contains the authorization code, so it
        // must never be logged; the request logger records pathname only.
        void handleAuthCallback(req, res, authDeps).catch((err: unknown) => {
          sendUnexpectedError(res, logger, err);
        });
        return;
      }
      if (pathname === '/api/session' && req.method === 'GET') {
        void handleSession(req, res, authDeps).catch((err: unknown) => {
          sendUnexpectedError(res, logger, err);
        });
        return;
      }
      if (pathname === '/api/repositories' && req.method === 'GET') {
        void handleRepositories(req, res, authDeps).catch((err: unknown) => {
          sendUnexpectedError(res, logger, err);
        });
        return;
      }
      if (pathname.startsWith('/api/')) {
        sendApiNotFound(res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      sendUnexpectedError(res, logger, err);
    }
  };

  const server = http.createServer(handler);
  server.on('close', () => {
    stateStore?.close();
    contentRootStore?.close();
    session?.storage.close();
  });
  return server;
}

/**
 * Task 4.2 — handler for `GET /api/repos/{owner}/{repo}/content`.
 *
 * Called only after `enforceContentBoundary` returned an authorized
 * outcome, so `session` is the exact session state (including the
 * refreshed access token when one was needed) the authorization decision
 * was made on. The authenticated content client is built from that token —
 * never from a fresh session-storage read (which may still hold the
 * pre-refresh token) and never from another user's credential — and the
 * Task 4.1 content adapter performs the single upstream Contents API
 * request. A missing or empty `path` query parameter means the content
 * root itself; an invalid path is rejected by the shared validator before
 * any request is sent.
 *
 * Error contract: adapter failures are the shared safe `ErrorDetail`
 * envelope (no Octokit text, tokens, or file content). A definitive GitHub
 * 401 (user credential revoked) invalidates the session through the
 * established session-storage mechanism — the same behavior as repository
 * discovery and the boundary. Ordinary 403 permission denials and 429 rate
 * limits never invalidate the session.
 *
 * File content is returned exactly as stored (raw UTF-8 Markdown); no
 * rendering or sanitization happens here (web preview layer's
 * responsibility).
 */
async function handleContentRead(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory } = deps;

  // The `path` query parameter is relative to the repository's content
  // root. The dispatcher has already parsed the request target safely
  // (unparseable targets answered 422 before dispatch), so the query can
  // be read the same way.
  const query = new URLSearchParams(
    new URL(req.url ?? '/', 'http://localhost').search,
  );
  const rawPath = query.get('path');
  const relativePath = rawPath === null ? '' : rawPath;

  const client = contentClientFactory(session.credentials.accessToken);
  const adapter = createContentAdapter({
    client,
    // The server-resolved content root: the saved per-repository override,
    // or the built-in default when none is saved or the store is
    // unavailable. Every article operation shares the same root the
    // repository picker reports.
    contentRoot:
      authDeps.contentRootSettingResolver?.(ref.owner, ref.repo)?.contentRoot ??
      DEFAULT_CONTENT_ROOT,
  });

  let result: ContentResult;
  try {
    result = await adapter.getContent(ref.owner, ref.repo, relativePath);
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        // A definitive GitHub 401 proves the stored user credential is
        // invalid or revoked: invalidate the session through the
        // established session-storage mechanism (same as repository
        // discovery and the boundary). 403 and 429 do not invalidate.
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      // The adapter's ErrorDetail is already the shared safe envelope.
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(result));
}

/**
 * Task 4.2 (repository-image scenario) — handler for
 * `GET /api/repos/{owner}/{repo}/content/image`.
 *
 * Called only after `enforceContentBoundary` returned an authorized
 * outcome, so `session` is the exact session state (including the
 * refreshed access token when one was needed) the authorization decision
 * was made on. The authenticated content client is built from that token
 * — never from a fresh session-storage read and never from another
 * user's credential — and the Task 4.1 content adapter's `readImage`
 * performs the single upstream Contents API request.
 *
 * The `path` query parameter is the repository-root-relative image path
 * the preview resolved the article's relative Markdown image reference
 * to (against the actual article directory, which may place the image
 * anywhere inside the repository, including outside the content root).
 * The adapter re-validates it with the shared validator before any
 * upstream request: absolute paths, backslashes, control characters, and
 * traversal that escapes the repository root are all rejected here.
 *
 * Success is the image's raw bytes with the content type sniffed from
 * the payload (magic bytes), never from the file name. GitHub
 * credentials only ever travel in the server-side authenticated client —
 * never in the URL, the query, or any response.
 *
 * Error contract: adapter failures are the shared safe `ErrorDetail`
 * envelope (no Octokit text, tokens, or file content). A definitive
 * GitHub 401 (user credential revoked) invalidates the session through
 * the established session-storage mechanism — the same behavior as the
 * content-read endpoint and repository discovery. Ordinary 403 permission
 * denials and 429 rate limits never invalidate the session.
 */
async function handleContentImage(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory } = deps;

  const query = new URLSearchParams(
    new URL(req.url ?? '/', 'http://localhost').search,
  );
  const rawPath = query.get('path');
  // A missing `path` query parameter is not an image request: the shared
  // safe PATH_INVALID envelope (422) is the established answer. (An
  // empty string is accepted as a candidate — the adapter's shared
  // validator rejects it as a non-file path before any upstream request.)
  if (rawPath === null) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }

  const client = contentClientFactory(session.credentials.accessToken);
  const adapter = createContentAdapter({
    client,
    // The server-resolved content root: the saved per-repository override,
    // or the built-in default when none is saved or the store is
    // unavailable. Every article operation shares the same root the
    // repository picker reports.
    contentRoot:
      authDeps.contentRootSettingResolver?.(ref.owner, ref.repo)?.contentRoot ??
      DEFAULT_CONTENT_ROOT,
  });

  let result: ImageFile;
  try {
    result = await adapter.readImage(ref.owner, ref.repo, rawPath);
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        // A definitive GitHub 401 proves the stored user credential is
        // invalid or revoked: invalidate the session through the
        // established session-storage mechanism. 403 and 429 do not
        // invalidate.
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      // The adapter's ErrorDetail is already the shared safe envelope.
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  // Raw image bytes; the content type comes from sniffing the payload,
  // and `no-store` keeps a later repository change from being served
  // stale. No GitHub credential material appears in the response.
  res.writeHead(200, {
    'Content-Type': result.contentType,
    'Content-Length': result.bytes.byteLength,
    'Cache-Control': 'no-store',
  });
  res.end(result.bytes);
}

/**
 * Handler for `GET /api/repos/{owner}/{repo}/settings/content-root`.
 *
 * Called only after `enforceContentBoundary` returned an authorized
 * outcome. Reports the content root configured for the repository from
 * durable server state — the saved per-repository override
 * (`source: 'saved'`) or the built-in default (`source: 'default'`) — and
 * the configuration revision the repository is at (`0` for the built-in
 * default, `1` after the first saved override, incrementing with every
 * save). No upstream request is made: the setting is pure server-side
 * state, so no authenticated content client is constructed and no session
 * invalidation path exists here.
 *
 * Response (200): `{ "contentRoot": "<root>", "source": "saved" | "default",
 * "revision": <number> }`.
 */
function handleContentRootRead(
  res: ServerResponse,
  ref: ContentRepositoryRef,
  deps: {
    readonly logger: Logger;
    readonly contentRootStore: ContentRootStore | null;
  },
): void {
  const body: ContentRootSetting = resolveContentRootSetting(
    deps.contentRootStore,
    ref.owner,
    ref.repo,
  );
  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/**
 * Handler for `PUT /api/repos/{owner}/{repo}/settings/content-root`.
 *
 * Called only after the centralized CSRF gate and the write boundary
 * returned an authorized outcome, so `session` is the exact session state
 * (including the refreshed access token when one was needed) the
 * authorization decision was made on. Request body (JSON):
 *
 *   { "contentRoot": "Articles" }
 *
 * The candidate is a repository-root-relative directory path. Saving runs
 * two checks in order, and only then persists:
 *
 * 1. Validation — the shared path validator (empty root, absolute paths,
 *    backslashes, control characters, and traversal outside the repository
 *    root are rejected with `PATH_INVALID` before any client is
 *    constructed).
 * 2. Existence — one read-only upstream Contents API call through the
 *    content adapter's `verifyContentDirectory`: a missing path fails with
 *    `FILE_NOT_FOUND`; a path that exists but is not a directory (a file,
 *    a symlink) fails with `PATH_INVALID`.
 *
 * Only after both pass is the canonical value written to the durable
 * per-repository store. A failed or rejected save never writes, so a
 * previously saved setting always stays intact.
 *
 * Body-shape failures (unparseable JSON, a non-object payload, or a
 * missing/non-string `contentRoot` — including explicit null) are
 * rejected with 422 `PATH_INVALID` before any client is constructed —
 * the same established client-input error as the content surface. An
 * aborted or incomplete upload settles the body reader as 'aborted' and
 * is answered with nothing; a body over the size cap is rejected with 422
 * `CONTENT_TOO_LARGE`.
 *
 * The authenticated content client is built from the authorized session's
 * credential — never from a fresh session-storage read (which may still
 * hold the pre-refresh token) and never from another user's credential.
 *
 * Error contract mirrors `handleContentRead`: adapter failures are the
 * shared safe `ErrorDetail` envelope (no Octokit text, tokens, or file
 * content); a definitive GitHub 401 (user credential revoked) invalidates
 * the session through the established session-storage mechanism; ordinary
 * 403 permission denials and 429 rate limits never invalidate.
 *
 * Response on success (200):
 * `{ "contentRoot": "<canonical root>", "source": "saved", "revision":
 * <number> }`, where `revision` is the configuration revision the
 * repository is at after the save (`1` on the first save, the previous
 * revision plus one on a subsequent save).
 */
async function handleContentRootSave(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
    readonly contentRootStore: ContentRootStore | null;
    readonly now: () => number;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory, contentRootStore, now } = deps;

  const raw = await readCreateBody(req);
  if (!raw.ok) {
    if (raw.reason === 'too_large') {
      // A content root candidate is short; an oversized body is a
      // malformed request. The shared size code applies and is sent
      // before any JSON parsing or upstream request.
      sendJsonError(res, errorDetail('CONTENT_TOO_LARGE'));
      res.once('finish', () => req.destroy());
    }
    // 'aborted': the client hung up mid-body; the socket is already gone,
    // so there is nothing to write.
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  const fields = payload as Record<string, unknown>;
  const contentRoot = fields.contentRoot;
  if (typeof contentRoot !== 'string') {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }

  // The store must be available to persist the setting. When session
  // storage (and its database) is unavailable no authenticated session
  // can exist in the first place, so this branch is unreachable in
  // practice; the safe error is the established answer either way.
  if (contentRootStore === null) {
    sendUnexpectedError(res, logger, new Error('Content root store unavailable'));
    return;
  }

  const client = contentClientFactory(session.credentials.accessToken);
  // `verifyContentDirectory` operates repository-root-relative, so the
  // adapter's content root plays no part in the check; the resolved root
  // is used for uniformity with the other handlers.
  const adapter = createContentAdapter({
    client,
    // The server-resolved content root: the saved per-repository override,
    // or the built-in default when none is saved or the store is
    // unavailable. Every article operation shares the same root the
    // repository picker reports.
    contentRoot:
      authDeps.contentRootSettingResolver?.(ref.owner, ref.repo)?.contentRoot ??
      DEFAULT_CONTENT_ROOT,
  });

  let canonical: string;
  try {
    canonical = await adapter.verifyContentDirectory(ref.owner, ref.repo, contentRoot);
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        // A definitive GitHub 401 proves the stored user credential is
        // invalid or revoked: invalidate the session through the
        // established session-storage mechanism (same as repository
        // discovery, the boundary, and the content handlers). 403 and
        // 429 do not invalidate.
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      // The adapter's ErrorDetail is already the shared safe envelope.
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  // Both checks passed: persist the canonical value. The store
  // revalidates (defense in depth) and a write failure here never
  // touches the repository — the durable setting is the only state this
  // endpoint mutates.
  let savedRevision: number;
  try {
    savedRevision = contentRootStore.set(ref.owner, ref.repo, canonical, now());
  } catch (err) {
    sendUnexpectedError(res, logger, err);
    return;
  }
  logger.info({
    event: 'content_root_saved',
    owner: ref.owner,
    repo: ref.repo,
    contentRoot: canonical,
    revision: savedRevision,
  });

  const body: ContentRootSetting = { contentRoot: canonical, source: 'saved', revision: savedRevision };
  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/**
 * Task 4.3 — hard cap for a file-creation request body. The 1 MB content
 * limit can expand to ~2 MB in a JSON string in the worst case (every byte
 * escaped: quotes, backslashes, newlines), plus headroom for the optional
 * commit message and JSON structure. Larger bodies are rejected with the
 * safe `CONTENT_TOO_LARGE` envelope before any JSON parsing or GitHub
 * request.
 */
const CREATE_BODY_MAX_BYTES = 3 * 1024 * 1024;

/**
 * Collect the full request body as UTF-8 text, enforcing
 * `CREATE_BODY_MAX_BYTES`. The promise settles exactly once: on a complete
 * body ('end' with every declared byte received), on 'too_large' as soon
 * as the cap is exceeded (buffering stops, so an oversized body can never
 * be retained in memory), or on a premature close of the upload —
 * 'aborted', 'error', or a 'close' that arrived without a complete 'end'
 * (including a cleanly closed body that delivered fewer bytes than its
 * declared `Content-Length`, which is an incomplete upload and must never
 * be parsed, let alone turned into content). The caller owns the socket
 * afterwards (the size-cap path drops it once the error response has been
 * written; the aborted paths no longer own a socket to write to).
 *
 * Only this reader's own listeners are removed when it settles — no
 * other listener on the request is ever touched — and its 'error'
 * listener is deliberately left attached for the stream's lifetime so a
 * late stream error can never surface as an uncaught event.
 */
function readCreateBody(
  req: IncomingMessage,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' | 'aborted' }> {
  return new Promise((resolve) => {
    let settled = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const detach = (): void => {
      // Remove only this reader's own listeners. The 'error' listener is
      // intentionally left attached for the stream's lifetime (a late
      // stream error then stays handled instead of becoming an uncaught
      // event).
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const finish = (
      result: { ok: true; text: string } | { ok: false; reason: 'too_large' | 'aborted' },
    ): void => {
      if (settled) return;
      settled = true;
      detach();
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > CREATE_BODY_MAX_BYTES) {
        finish({ ok: false, reason: 'too_large' });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      // An 'end' with fewer bytes than the declared Content-Length is an
      // incomplete upload: the body was cut short, so it is never parsed.
      const declared = req.headers['content-length'];
      if (declared !== undefined && size < Number(declared)) {
        finish({ ok: false, reason: 'aborted' });
        return;
      }
      finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    };
    const onAborted = (): void => {
      finish({ ok: false, reason: 'aborted' });
    };
    const onError = (): void => {
      finish({ ok: false, reason: 'aborted' });
    };
    const onClose = (): void => {
      // Backstop for a premature teardown: the stream closed without a
      // complete 'end', so the upload is incomplete.
      finish({ ok: false, reason: 'aborted' });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

/**
 * Task 4.3/4.4/4.7 (v5 single-snapshot correction) — resolve the content
 * root for a content write endpoint from a SINGLE snapshot read.
 *
 * Every article write request carries `contentRootRevision`, the
 * content-root configuration revision the client observed (from
 * `GET /api/repositories` or the settings read). The server reads the
 * repository's content-root setting exactly ONCE, taking a single
 * `{ contentRoot, revision }` snapshot, and uses that same snapshot for BOTH
 * the staleness check and the destination root. Because the two come from
 * one read, a setting change between an older check and a destination
 * lookup can no longer redirect the write to a newly configured root.
 *
 * The destination root is ALWAYS the snapshot's root (the exact root the
 * client observed) — the browser never chooses a write destination. The
 * carried revision is a staleness token only.
 *
 * Returns the snapshot's content root when the write may proceed against it,
 * or `null` (having already sent the error) when the write is rejected:
 *
 * - The server cannot establish a valid setting — the store is unavailable
 *   or a saved row failed revalidation — and is rejected with `500
 *   INTERNAL_ERROR`. The built-in default (`src/posts`) applies only when a
 *   HEALTHY store confirms there is no saved override.
 * - `contentRootRevision` is missing or malformed (a non-integer or negative
 *   number): `422 PATH_INVALID` — the token is required and is the same
 *   client-input error the write endpoints use for every other body-shape
 *   failure.
 * - The carried revision is stale: `409 CONTENT_ROOT_CHANGED` carrying the
 *   snapshot's revision, so the client can refresh its state and retry with
 *   the current value.
 *
 * No upstream request is made for either outcome: the check is pure
 * server-side state.
 */
function resolveWriteContentRoot(
  res: ServerResponse,
  contentRootStore: ContentRootStore | null,
  owner: string,
  repo: string,
  fields: Record<string, unknown>,
): string | null {
  const snapshot = readContentRootSnapshot(contentRootStore, owner, repo);
  if (!snapshot.ok) {
    // Fail closed: the store is unavailable, or a saved row failed
    // revalidation. The server cannot establish a valid setting, so the
    // write is rejected before any upstream request. The built-in default
    // (src/posts) applies only when a HEALTHY store confirms no override.
    sendJsonError(res, errorDetail('INTERNAL_ERROR'));
    return null;
  }
  const revision = fields.contentRootRevision;
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 0
  ) {
    // The token is required: a missing or malformed revision is a malformed
    // client request, rejected before any upstream call.
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return null;
  }
  if (revision !== snapshot.revision) {
    sendJsonError(res, contentRootChangedDetail(snapshot.revision));
    return null;
  }
  // The write lands in the snapshot's root — the exact root the client
  // observed — never a root re-resolved after the check.
  return snapshot.contentRoot;
}

/**
 * Task 4.3 — handler for `POST /api/repos/{owner}/{repo}/content`
 * (file creation).
 *
 * Called only after the centralized CSRF gate and the Task 3.4/3.5 write
 * boundary returned an authorized outcome, so `session` is the exact
 * session state (including the refreshed access token when one was
 * needed) the authorization decision was made on. Request body (JSON):
 *
 *   { "path": "2026/hello-world.md", "content": "# Hello", "message": "..." }
 *
 * `path` is relative to the configured content root; `message` is
 * optional (the adapter defaults it to `Create {path}`). Success is 201
 * with the created file's `{ path, sha }`.
 *
 * The handler itself performs only request-body handling: path and
 * content validation, the existence pre-check, and the upstream write all
 * happen inside the Task 4.1 content adapter (`createContent`), which
 * uses the shared safe error vocabulary. This handler never calls the
 * GitHub Contents API directly, never fabricates committer metadata
 * (design decision A-05), and never silently overwrites an existing file.
 *
 * Body-shape failures (unparseable JSON, a non-object payload, a
 * missing/non-string `path`/`content`, or a present non-string `message` —
 * including explicit null) are rejected with 422 `PATH_INVALID` before any
 * client is constructed — the shared vocabulary has no separate
 * invalid-body code, and `PATH_INVALID` is the established client-input
 * error. An aborted or incomplete upload settles the body reader as
 * 'aborted' and is answered with nothing (the socket is already gone) —
 * partial JSON is never parsed, and no upstream write is attempted. A body
 * over the size cap is rejected with 422 `CONTENT_TOO_LARGE`. `message` is
 * optional: accepted only when omitted or a string.
 *
 * `contentRootRevision` (a non-negative integer) is REQUIRED: the
 * content-root configuration revision the client observed. A missing or
 * malformed revision is rejected with 422 `PATH_INVALID`; a stale revision
 * (the root changed after the client loaded its state) is rejected with
 * 409 `CONTENT_ROOT_CHANGED` carrying the current revision — in both cases
 * before any client is constructed. The destination root is always
 * server-resolved; the revision only proves the observed root is still
 * current (the browser never chooses a write destination).
 *
 * Error contract mirrors `handleContentRead`: adapter failures are the
 * shared safe `ErrorDetail` envelope (no Octokit text, tokens, or file
 * content); a definitive GitHub 401 invalidates the session; 403 and 429
 * never do.
 */
async function handleContentCreate(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
    readonly contentRootStore: ContentRootStore | null;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory, contentRootStore } = deps;

  const raw = await readCreateBody(req);
  if (!raw.ok) {
    if (raw.reason === 'too_large') {
      // The body exceeded the hard cap: either the content is over the
      // 1 MB limit, or the (otherwise truncated to 200 chars) commit
      // message is pathologically large. The shared vocabulary's size
      // code applies and is sent before any JSON parsing or upstream
      // request. The excess body keeps streaming, so drop the connection
      // once this response has been written — it is never buffered or
      // served further.
      sendJsonError(res, errorDetail('CONTENT_TOO_LARGE'));
      res.once('finish', () => req.destroy());
    }
    // 'aborted': the client hung up mid-body; the socket is already gone,
    // so there is nothing to write.
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  const fields = payload as Record<string, unknown>;
  const path = fields.path;
  const content = fields.content;
  const message = fields.message;
  if (typeof path !== 'string' || typeof content !== 'string') {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  // `message` is optional: accepted only when omitted or a string. An
  // explicit null, number, boolean, array, or object is rejected with the
  // established client-input error — and, like the other body-shape
  // failures, no content client is constructed for invalid input.
  if (message !== undefined && typeof message !== 'string') {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  const commitMessage = message;

  // Resolve the content root from a SINGLE snapshot read: the same snapshot
  // drives both the staleness check and the destination root, so a setting
  // change between an older check and a destination lookup can never
  // redirect the write to a newly configured root.
  const contentRoot = resolveWriteContentRoot(res, contentRootStore, ref.owner, ref.repo, fields);
  if (contentRoot === null) {
    return;
  }

  const client = contentClientFactory(session.credentials.accessToken);
  const adapter = createContentAdapter({
    client,
    // The snapshot's root — the exact root the client observed, resolved
    // once and shared by the staleness check and the destination.
    contentRoot,
  });

  let result: { path: string; sha: string };
  try {
    result = await adapter.createContent(ref.owner, ref.repo, path, content, commitMessage);
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        // A definitive GitHub 401 proves the stored user credential is
        // invalid or revoked: invalidate the session through the
        // established session-storage mechanism (same as repository
        // discovery, the boundary, and the read handler). 403 and 429 do
        // not invalidate.
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      // The adapter's ErrorDetail is already the shared safe envelope.
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  res.writeHead(201, JSON_HEADERS);
  res.end(JSON.stringify(result));
}

/**
 * Task 4.4 — handler for `PUT /api/repos/{owner}/{repo}/content`
 * (file update).
 *
 * Invoked only after the centralized CSRF gate and the Task 3.4/3.5 write
 * boundary returned an authorized outcome, so `session` is the exact
 * session state (including a refreshed access token when one was needed)
 * the authorization decision was made against. Request body (JSON):
 *
 *   { "path": "2026/note.md", "content": "# Updated", "expectedSha": "a1b2…", "message": "…" }
 *
 * `path` is relative to the configured content root; `expectedSha` is
 * REQUIRED — the SHA of the file revision this update is based on;
 * `message` is optional (the adapter defaults it to `Update {path}`).
 * Success is 200 with the updated file's `{ path, sha }`.
 *
 * The handler performs only request-body handling. The SHA-protected
 * update (validating the expected SHA, the existence pre-check, the
 * mismatch check, and the upstream write) all happens inside the Task 4.1
 * content adapter (`updateContent`). The adapter reports a missing path as
 * `404 FILE_NOT_FOUND`, a SHA mismatch as `409 SHA_CONFLICT` carrying the
 * file's current SHA in the shared `ShaConflictErrorDetail` envelope, and a
 * concurrent-update 409 from GitHub (one read-only refetch, never a write
 * retry) as `409 SHA_CONFLICT`. This handler never calls the GitHub
 * Contents API directly, never fabricates committer metadata (design
 * decision A-05), and never overwrites a newer revision.
 *
 * Body-shape failures (unparseable JSON, a non-object payload, a
 * missing/non-string `path`/`content`/`expectedSha`, or a present
 * non-string `message` — including explicit null) are rejected with 422
 * `PATH_INVALID` before any client is constructed. A missing or malformed
 * `expectedSha` is additionally rejected by the adapter's `isBlobSha`
 * validation (422) before any GitHub request. An aborted or incomplete
 * upload settles the body reader as 'aborted' and is answered with nothing
 * (the socket is already gone). A body over the size cap is rejected with
 * 422 `CONTENT_TOO_LARGE`.
 *
 * `contentRootRevision` (a non-negative integer) is REQUIRED: the
 * content-root configuration revision the client observed. A missing or
 * malformed revision is rejected with 422 `PATH_INVALID`; a stale revision
 * (the root changed after the client loaded its state) is rejected with
 * 409 `CONTENT_ROOT_CHANGED` carrying the current revision — in both cases
 * before any client is constructed. The destination root is always
 * server-resolved; the revision only proves the observed root is still
 * current (the browser never chooses a write destination).
 *
 * Error contract mirrors `handleContentCreate`: adapter failures are the
 * shared safe `ErrorDetail` envelope; a definitive GitHub 401 invalidates
 * the session; 403 and 429 never do.
 */
async function handleContentUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
    readonly contentRootStore: ContentRootStore | null;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory, contentRootStore } = deps;

  const raw = await readCreateBody(req);
  if (!raw.ok) {
    if (raw.reason === 'too_large') {
      sendJsonError(res, errorDetail('CONTENT_TOO_LARGE'));
      res.once('finish', () => req.destroy());
    }
    // 'aborted': the client hung up mid-body; the socket is already gone.
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  const fields = payload as Record<string, unknown>;
  const path = fields.path;
  const content = fields.content;
  const expectedSha = fields.expectedSha;
  const message = fields.message;
  if (
    typeof path !== 'string' ||
    typeof content !== 'string' ||
    typeof expectedSha !== 'string'
  ) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  // `message` is optional: accepted only when omitted or a string.
  if (message !== undefined && typeof message !== 'string') {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }

  // Resolve the content root from a SINGLE snapshot read: the same snapshot
  // drives both the staleness check and the destination root, so a setting
  // change between an older check and a destination lookup can never
  // redirect the write to a newly configured root.
  const contentRoot = resolveWriteContentRoot(res, contentRootStore, ref.owner, ref.repo, fields);
  if (contentRoot === null) {
    return;
  }

  const client = contentClientFactory(session.credentials.accessToken);
  const adapter = createContentAdapter({
    client,
    // The snapshot's root — the exact root the client observed, resolved
    // once and shared by the staleness check and the destination.
    contentRoot,
  });

  let result: { path: string; sha: string };
  try {
    result = await adapter.updateContent(
      ref.owner,
      ref.repo,
      path,
      content,
      expectedSha,
      message,
    );
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(result));
}

/**
 * Task 4.7 — handler for `POST /api/repos/{owner}/{repo}/content/rename`.
 *
 * Invoked only after the centralized CSRF gate and the Task 3.4/3.5 write
 * boundary returned an authorized outcome, so `session` is the exact session
 * state the authorization decision was made against. Request body (JSON):
 *
 *   { "fromPath": "2026/note.md", "toPath": "2026/rename-note.md", "expectedSha": "a1b2…", "message": "…" }
 *
 * `fromPath` and `toPath` are relative to the configured content root (the
 * root is applied exactly once inside the adapter); `expectedSha` is the SHA
 * the source file currently has. `message` is optional (the adapter defaults
 * it to `Rename {fromPath} to {toPath}`). Success is 200 with the moved file's
 * `{ path, sha }`.
 *
 * The handler performs only request-body handling. The atomic rename
 * (validating both paths, the source SHA match, destination absence, the
 * single atomic tree/commit/ref update, and the bounded non-force retry) all
 * happens inside the Task 4.1 content adapter (`renameContent`). The adapter
 * reports a missing source as `404 FILE_NOT_FOUND`, a source SHA mismatch as
 * `409 SHA_CONFLICT` carrying the current source SHA, and an existing
 * destination as `422 FILE_EXISTS`.
 *
 * Body-shape failures (unparseable JSON, a non-object payload, a missing or
 * non-string `fromPath`/`toPath`/`expectedSha`, or a present non-string
 * `message` — including explicit null) are rejected with 422 `PATH_INVALID`
 * before any client is constructed. A malformed `expectedSha` is additionally
 * rejected by the adapter's `isBlobSha` validation (422) before any GitHub
 * request. A body over the size cap is rejected with 422 `CONTENT_TOO_LARGE`.
 *
 * `contentRootRevision` (a non-negative integer) is REQUIRED: the
 * content-root configuration revision the client observed. A missing or
 * malformed revision is rejected with 422 `PATH_INVALID`; a stale revision
 * (the root changed after the client loaded its state) is rejected with
 * 409 `CONTENT_ROOT_CHANGED` carrying the current revision — in both cases
 * before any client is constructed. The destination root is always
 * server-resolved; the revision only proves the observed root is still
 * current (the browser never chooses a write destination).
 *
 * Error contract mirrors `handleContentUpdate`: adapter failures are the
 * shared safe `ErrorDetail` envelope (no Octokit text, tokens, or file
 * content); a definitive GitHub 401 invalidates the session; 403 and 429
 * never do.
 */
async function handleContentRename(
  req: IncomingMessage,
  res: ServerResponse,
  ref: ContentRepositoryRef,
  session: StoredSession,
  deps: {
    readonly authDeps: AuthRouteDeps;
    readonly logger: Logger;
    readonly contentClientFactory: (accessToken: string) => ContentClient;
    readonly contentRootStore: ContentRootStore | null;
  },
): Promise<void> {
  const { authDeps, logger, contentClientFactory, contentRootStore } = deps;

  const raw = await readCreateBody(req);
  if (!raw.ok) {
    if (raw.reason === 'too_large') {
      sendJsonError(res, errorDetail('CONTENT_TOO_LARGE'));
      res.once('finish', () => req.destroy());
    }
    // 'aborted': the client hung up mid-body; the socket is already gone.
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  const fields = payload as Record<string, unknown>;
  const fromPath = fields.fromPath;
  const toPath = fields.toPath;
  const expectedSha = fields.expectedSha;
  const message = fields.message;
  if (
    typeof fromPath !== 'string' ||
    typeof toPath !== 'string' ||
    typeof expectedSha !== 'string'
  ) {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }
  if (message !== undefined && typeof message !== 'string') {
    sendJsonError(res, errorDetail('PATH_INVALID'));
    return;
  }

  // Resolve the content root from a SINGLE snapshot read: the same snapshot
  // drives both the staleness check and the destination root, so a setting
  // change between an older check and a destination lookup can never
  // redirect the write to a newly configured root.
  const contentRoot = resolveWriteContentRoot(res, contentRootStore, ref.owner, ref.repo, fields);
  if (contentRoot === null) {
    return;
  }

  const client = contentClientFactory(session.credentials.accessToken);
  const adapter = createContentAdapter({
    client,
    // The snapshot's root — the exact root the client observed, resolved
    // once and shared by the staleness check and the destination.
    contentRoot,
  });

  let result: { path: string; sha: string };
  try {
    result = await adapter.renameContent(
      ref.owner,
      ref.repo,
      fromPath,
      toPath,
      expectedSha,
      message,
    );
  } catch (err) {
    if (err instanceof ContentAdapterError) {
      if (err.detail.code === 'UNAUTHORIZED') {
        if (authDeps.session !== null) {
          authDeps.session.storage.deleteSession(session.sessionId);
        }
        logger.warn({ event: 'session_invalidated', reason: 'github_401' });
      }
      sendJsonError(res, err.detail);
      return;
    }
    sendUnexpectedError(res, logger, err);
    return;
  }

  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(result));
}

/**
 * Resolve the listen port from the environment.
 *
 * `undefined`/empty `PORT` falls back to the default (3000). Any other value
 * that is not a base-10 integer in 1–65535 (e.g. `3999abc`, `+5`, `1e3`,
 * `0`, `65536`) is invalid and yields `null` — the caller must fail fast
 * (`main` logs `invalid_port` and exits 1) rather than silently substituting
 * the default port.
 */
export function resolvePort(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const raw = env.PORT;
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const trimmed = raw.trim();
  const parsed = Number.parseInt(trimmed, 10);
  const valid =
    trimmed === String(parsed) && parsed >= 1 && parsed <= 65_535;
  return valid ? parsed : null;
}

function resolveHost(
  env: Record<string, string | undefined> = process.env,
): string {
  const host = env.HOST?.trim();
  return host === undefined || host === '' ? DEFAULT_HOST : host;
}

export function main(): void {
  const logger = createLogger(resolveLogLevel());
  const host = resolveHost();
  const port = resolvePort();
  if (port === null) {
    logger.error({ event: 'invalid_port' });
    process.exit(1);
  }
  const server = createApp();

  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info({ event: 'shutdown', signal });
    server.close(() => process.exit(0));
    // Never hang on stuck connections.
    const force = setTimeout(() => process.exit(1), 5_000);
    force.unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.on('error', (err: Error) => {
    logger.error({ event: 'server_error', name: err.name });
    process.exit(1);
  });

  server.listen(port, host, () => {
    logger.info({ event: 'server_listening', host, port });
  });
}

// Run only when executed directly (`node dist-server/server/index.js`,
// `tsx src/server/index.ts`) — not when imported by tests.
const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  main();
}
