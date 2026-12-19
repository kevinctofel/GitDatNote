/**
 * HTTP route handlers for the GitHub App user web flow (task 3.2).
 *
 * Endpoints:
 * - `GET  /api/auth/github/start`    — begin OAuth (302 to GitHub)
 * - `GET  /api/auth/github/callback` — complete OAuth (302 to the app)
 * - `GET  /api/session`              — session probe for the frontend
 * - `POST /api/auth/logout`          — session deletion; CSRF enforced by
 *                                     the centralized boundary (task 3.3)
 * - `GET  /api/repositories`         — Task 3.2 repository discovery boundary
 *
 * Security notes:
 * - State, verifiers, cookies, authorization codes, and tokens are never
 *   logged. Callback failures redirect to `/error?reason=<safe-code>`;
 *   GitHub error text, codes, and internal messages are never echoed.
 * - The callback query string contains the authorization code, so request
 *   logging must never include query strings (the existing logging
 *   middleware logs pathname only — preserved here).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { clearPendingAuthCookie, issuePendingAuthCookie, parsePendingAuthCookie } from './cookies.js';
import { GITHUB_AUTHORIZATION_URL, GITHUB_APP_SCOPE } from './config.js';
import { exchangeUserToken, fetchUserProfile, listAccessibleRepositories } from './github.js';
import type { TokenRefreshService } from './refresh.js';
import {
  clearSessionCookie,
  issueSessionCookie,
  parseSessionCookie,
  SessionStorageError,
  type SessionConfig,
  type SessionStorage,
  type SessionLookupResult,
} from '../session/index.js';
import { DEFAULT_CONTENT_ROOT } from '../../shared/types.js';
import { errorDetail } from '../../shared/errors.js';
import type { ErrorDetail } from '../../shared/types.js';
import {
  AuthError,
  type AuthConfig,
  type PendingStateStore,
  type TokenResponseData,
} from './types.js';
import type { Logger } from '../middleware/logging.js';

export interface AuthRouteDeps {
  readonly logger: Logger;
  readonly now: () => number;
  readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  /** `null` when the GitHub App web-flow configuration is absent. */
  readonly authConfig: AuthConfig | null;
  /** `null` when session storage is unavailable. */
  readonly stateStore: PendingStateStore | null;
  readonly session: { storage: SessionStorage; config: SessionConfig } | null;
  /**
   * Task 3.5 token refresh service. `null` when auth configuration or
   * session storage is unavailable; authenticated GitHub routes then treat
   * the stored access token as the only credential (no refresh possible).
   */
  readonly refresh: TokenRefreshService | null;
  /** `true` when cookies must carry `Secure` (production/HTTPS). */
  readonly cookieSecure: boolean;
  /**
   * Resolves the content root AND its configuration revision for a
   * repository from a SINGLE read, so the picker stamps each entry with a
   * root and a staleness token that come from the same snapshot. The root
   * is the saved per-repository override, or the built-in default when no
   * override is saved or the durable store is unavailable; the revision is
   * `0` for the built-in default, `1` after the first saved override,
   * incrementing with every save. Surfaced as
   * `Repository.contentRoot` / `Repository.contentRootRevision` so article
   * write requests can echo the revision they observed; the server rejects
   * a write with `409 CONTENT_ROOT_CHANGED` when the repository is at a
   * newer revision. Optional: without a resolver the built-in default root
   * and revision `0` apply.
   */
  readonly contentRootSettingResolver?: (
    owner: string,
    repo: string,
  ) => { contentRoot: string; revision: number };
}

type ErrorReason =
  | 'auth_unconfigured'
  | 'state_invalid'
  | 'state_expired'
  | 'state_replayed'
  | 'consent_denied'
  | 'token_error'
  | 'profile_error'
  | 'session_error'
  | 'github_unavailable'
  | 'rate_limited'
  | 'internal';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' } as const;

function sendRedirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  const headers: Record<string, string | string[]> = { Location: location };
  if (cookies.length > 0) headers['Set-Cookie'] = cookies;
  res.writeHead(302, headers);
  res.end();
}

function redirectWithError(res: ServerResponse, reason: ErrorReason): void {
  if (res.headersSent) return;
  sendRedirect(res, `/error?reason=${reason}`);
}

function sendJson(res: ServerResponse, status: number, detail: ErrorDetail): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(detail));
}

function storageErrorName(err: unknown): string {
  return err instanceof SessionStorageError ? err.code : 'INTERNAL';
}

function codeToReason(err: AuthError): ErrorReason {
  switch (err.code) {
    case 'STATE_INVALID':
      return 'state_invalid';
    case 'STATE_EXPIRED':
      return 'state_expired';
    case 'STATE_REPLAYED':
      return 'state_replayed';
    case 'CONSENT_DENIED':
      return 'consent_denied';
    case 'TOKEN_ERROR':
    case 'UNAUTHORIZED':
      return 'token_error';
    case 'PROFILE_ERROR':
      return 'profile_error';
    case 'SESSION_ERROR':
      return 'session_error';
    case 'RATE_LIMITED':
      return 'rate_limited';
    case 'GITHUB_UNAVAILABLE':
      return 'github_unavailable';
    case 'AUTH_NOT_CONFIGURED':
      return 'auth_unconfigured';
    default:
      return 'internal';
  }
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * `GET /api/auth/github/start`
 *
 * Generates a cryptographically random state and PKCE verifier, stores the
 * pending authorization server-side (10-minute TTL, one-time consumption),
 * binds the attempt to the initiating browser with an HttpOnly cookie, and
 * redirects to GitHub's authorization URL with `scope=offline_access`.
 */
export function handleAuthStart(
  _req: IncomingMessage,
  res: ServerResponse,
  deps: AuthRouteDeps,
): void {
  if (deps.authConfig === null || deps.stateStore === null || deps.session === null) {
    deps.logger.warn({ event: 'auth_start_unavailable' });
    redirectWithError(res, 'auth_unconfigured');
    return;
  }
  const nowMs = deps.now();
  const state = randomBytes(32).toString('hex');
  const verifier = randomBytes(32).toString('hex');
  try {
    deps.stateStore.create(state, verifier, nowMs);
  } catch (err) {
    deps.logger.error({ event: 'auth_state_store_error', code: storageErrorName(err) });
    redirectWithError(res, 'internal');
    return;
  }
  const authorizationUrl = new URL(GITHUB_AUTHORIZATION_URL);
  authorizationUrl.searchParams.set('client_id', deps.authConfig.clientId);
  authorizationUrl.searchParams.set('redirect_uri', deps.authConfig.callbackUrl);
  authorizationUrl.searchParams.set('state', state);
  authorizationUrl.searchParams.set('scope', GITHUB_APP_SCOPE);
  authorizationUrl.searchParams.set('code_challenge', pkceChallenge(verifier));
  authorizationUrl.searchParams.set('code_challenge_method', 'S256');
  const cookie = issuePendingAuthCookie(state, deps.cookieSecure, nowMs);
  deps.logger.info({ event: 'auth_start' });
  sendRedirect(res, authorizationUrl.toString(), [cookie]);
}

/**
 * `GET /api/auth/github/callback`
 *
 * Validates the browser binding, consumes the state exactly once, exchanges
 * the authorization code (with the PKCE verifier), fetches `/user`, creates
 * an encrypted session, sets the session cookie, clears the pending
 * binding, and redirects to the fixed local application destination (`/`).
 *
 * Every failure path redirects to `/error?reason=<safe-code>`. The pending
 * state is consumed (and therefore unreplayable) even on failure.
 */
export async function handleAuthCallback(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthRouteDeps,
): Promise<void> {
  try {
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const errorParam = query.get('error');
    const state = query.get('state');
    const code = query.get('code');

    // Provider-side consent denial or other GitHub error: handle safely.
    // The raw query value is never logged — the callback query string is
    // user-controlled and must not be echoed into the log stream.
    if (errorParam !== null) {
      deps.logger.warn({ event: 'auth_consent_denied' });
      redirectWithError(res, 'consent_denied');
      return;
    }

    if (deps.authConfig === null || deps.stateStore === null || deps.session === null) {
      redirectWithError(res, 'auth_unconfigured');
      return;
    }

    if (state === null || code === null || state.length !== 64) {
      redirectWithError(res, 'state_invalid');
      return;
    }

    // Browser binding: the callback must carry the pending-auth cookie that
    // was issued to the browser that started sign-in.
    const boundState = parsePendingAuthCookie(req.headers.cookie);
    if (boundState === null || !timingSafeEqualHex(boundState, state)) {
      deps.logger.warn({ event: 'auth_callback_binding_mismatch' });
      redirectWithError(res, 'state_invalid');
      return;
    }

    const nowMs = deps.now();
    const consumed = deps.stateStore.consume(state, nowMs);
    if (consumed.kind !== 'consumed') {
      const reason: ErrorReason =
        consumed.kind === 'missing'
          ? 'state_invalid'
          : consumed.kind === 'expired'
            ? 'state_expired'
            : 'state_replayed';
      deps.logger.warn({ event: 'auth_callback_state_rejected', reason });
      redirectWithError(res, reason);
      return;
    }

    let tokens: TokenResponseData;
    try {
      tokens = await exchangeUserToken(
        deps.authConfig,
        code,
        consumed.verifier,
        deps.fetchImpl,
      );
    } catch (err) {
      fail(res, deps, err, 'auth_callback_token_failed');
      return;
    }

    let profile;
    try {
      profile = await fetchUserProfile(tokens.accessToken, deps.fetchImpl);
    } catch (err) {
      fail(res, deps, err, 'auth_callback_profile_failed');
      return;
    }

    let session;
    try {
      session = deps.session.storage.createSession({
        user: {
          login: profile.login,
          // GitHub `name` is nullable; fall back to the login handle so the
          // session contract (non-empty string) always holds.
          name: profile.name ?? profile.login,
          avatarUrl: profile.avatarUrl,
        },
        credentials: {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          tokenExpiresAt: nowMs + tokens.accessExpiresIn * 1000,
          refreshExpiresAt: nowMs + tokens.refreshExpiresIn * 1000,
        },
      });
    } catch (err) {
      deps.logger.error({ event: 'auth_session_create_failed', code: storageErrorName(err) });
      redirectWithError(res, 'session_error');
      return;
    }

    const sessionCookie = issueSessionCookie(session.sessionId, {
      secure: deps.cookieSecure,
      maxAgeDays: deps.session.config.maxAgeDays,
      now: deps.now,
    });
    deps.logger.info({ event: 'auth_login' });
    sendRedirect(res, '/', [sessionCookie, clearPendingAuthCookie(deps.cookieSecure)]);
  } catch (err) {
    // Unexpected failure: never leak internals into the browser URL.
    deps.logger.error({ event: 'auth_callback_unexpected', code: storageErrorName(err) });
    if (!res.headersSent) redirectWithError(res, 'internal');
  }
}

function fail(res: ServerResponse, deps: AuthRouteDeps, err: unknown, event: string): void {
  const reason: ErrorReason = err instanceof AuthError ? codeToReason(err) : 'internal';
  const code = err instanceof AuthError ? err.code : 'INTERNAL';
  deps.logger.warn({ event, code, reason });
  if (!res.headersSent) redirectWithError(res, reason);
}

/**
 * `GET /api/session`
 *
 * Returns `{ connected: false }` for unauthenticated requests. For valid
 * sessions it returns only `connected`, the non-secret identity fields, and
 * the per-session CSRF token. Tokens, refresh tokens, session ids, and
 * internal database information are never returned.
 *
 * Task 3.5: when a session's stored access token AND refresh token are both
 * expired, the GitHub connection is irrecoverably expired. The session is
 * invalidated server-side so this endpoint never reports a usable
 * connection for dead credentials (it mirrors what the next authenticated
 * GitHub call would produce).
 */
export async function handleSession(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AuthRouteDeps,
): Promise<void> {
  const body: {
    connected: boolean;
    user?: { login: string; name: string; avatarUrl: string };
    csrfToken?: string;
  } = { connected: false };

  const session = deps.session;
  if (session !== null) {
    const sessionId = parseSessionCookie(req.headers.cookie);
    if (sessionId !== null) {
      try {
        const result = session.storage.getSession(sessionId);
        if (result.status === 'found') {
          const nowMs = deps.now();
          const credentials = result.session.credentials;
          if (
            credentials.tokenExpiresAt <= nowMs &&
            credentials.refreshExpiresAt <= nowMs
          ) {
            // Both credentials are expired: the session cannot be recovered
            // (a refresh would be rejected by GitHub). Invalidate it so the
            // frontend reconnects through the normal authorization flow.
            session.storage.deleteSession(sessionId);
            deps.logger.warn({ event: 'session_irrecoverably_expired' });
            body.connected = false;
          } else {
            body.connected = true;
            body.user = {
              login: result.session.user.login,
              name: result.session.user.name,
              avatarUrl: result.session.user.avatarUrl,
            };
            body.csrfToken = result.session.csrfToken;
          }
        }
        // Expired and missing sessions behave as unauthenticated.
      } catch (err) {
        // Never expose storage internals; treat as disconnected.
        deps.logger.error({ event: 'session_lookup_failed', code: storageErrorName(err) });
      }
    }
  }
  res.writeHead(200, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/**
 * `POST /api/auth/logout`
 *
 * Task 3.3: this handler executes only after the centralized CSRF boundary
 * in `src/server/index.ts` has authenticated the session and verified the
 * session-bound `X-CSRF-Token` header (constant-time). It deletes the
 * session server-side and clears the session cookie.
 */
export function handleLogout(
  res: ServerResponse,
  deps: AuthRouteDeps,
  sessionId: string,
): void {
  if (deps.session === null) {
    sendJson(res, 401, errorDetail('UNAUTHORIZED'));
    return;
  }
  let deleted: boolean;
  try {
    deleted = deps.session.storage.deleteSession(sessionId);
  } catch (err) {
    deps.logger.error({ event: 'session_delete_failed', code: storageErrorName(err) });
    sendJson(res, 500, errorDetail('INTERNAL_ERROR'));
    return;
  }
  if (deleted === false) {
    // The validated session no longer exists: nothing to delete.
    sendJson(res, 401, errorDetail('UNAUTHORIZED'));
    return;
  }
  res.writeHead(204, { 'Set-Cookie': clearSessionCookie({ secure: deps.cookieSecure }) });
  res.end();
  deps.logger.info({ event: 'logout' });
}

/**
 * `GET /api/repositories`
 *
 * Task 3.2 discovery boundary. Requires an authenticated session and uses
 * the user's own access token (never an application-wide privileged token)
 * with the two-step installations flow. `canRead`/`canWrite` are truthful
 * per-repository permissions; the fixed default content root is preserved.
 *
 * Task 3.5: the access token used for the GitHub call comes from the token
 * refresh service, which transparently refreshes (rotating both
 * credentials) when the stored access token has expired. Refresh failures
 * map to 401 (unrecoverable), 429 (rate limited), or 502 (transient
 * upstream failure) without leaking credential values.
 */
export async function handleRepositories(
  _req: IncomingMessage,
  res: ServerResponse,
  deps: AuthRouteDeps,
): Promise<void> {
  try {
    if (deps.authConfig === null || deps.session === null) {
      sendJson(res, 401, errorDetail('UNAUTHORIZED'));
      return;
    }
    const sessionId = parseSessionCookie(_req.headers.cookie);
    if (sessionId === null) {
      sendJson(res, 401, errorDetail('UNAUTHORIZED'));
      return;
    }
    let result: SessionLookupResult;
    try {
      result = deps.session.storage.getSession(sessionId);
    } catch (err) {
      deps.logger.error({ event: 'session_lookup_failed', code: storageErrorName(err) });
      sendJson(res, 500, errorDetail('INTERNAL_ERROR'));
      return;
    }
    if (result.status !== 'found') {
      sendJson(res, 401, errorDetail('UNAUTHORIZED'));
      return;
    }

    // Task 3.5: obtain a currently valid user access token. This refreshes
    // (and rotates both credentials) when the stored access token has
    // expired, per the documented GitHub App user-token refresh flow.
    let accessToken: string;
    if (deps.refresh === null) {
      // No refresh capability (auth/session unconfigured): the stored token
      // is the only credential; the existing 401/429/502 mapping below still
      // applies when GitHub rejects it.
      accessToken = result.session.credentials.accessToken;
    } else {
      const token = await deps.refresh.getValidAccessToken(result.session.sessionId);
      if (token.status === 'rate_limited') {
        sendJson(res, 429, errorDetail('RATE_LIMITED'));
        return;
      }
      if (token.status === 'upstream_unavailable') {
        sendJson(res, 502, errorDetail('GITHUB_UNAVAILABLE'));
        return;
      }
      if (token.status !== 'valid') {
        // Session missing, expired, or credentials irrecoverably invalid.
        sendJson(res, 401, errorDetail('UNAUTHORIZED'));
        return;
      }
      accessToken = token.accessToken;
    }

    let repos;
    try {
      repos = await listAccessibleRepositories(
        accessToken,
        deps.fetchImpl,
      );
    } catch (err) {
      deps.logger.warn({
        event: 'repositories_failed',
        code: err instanceof AuthError ? err.code : 'INTERNAL',
      });
      if (err instanceof AuthError) {
        if (err.code === 'UNAUTHORIZED') {
          // A definitive GitHub 401 against the user's stored credentials
          // proves they are invalid or revoked: invalidate the session so
          // /api/session reports disconnected. Permission denials (403)
          // and rate limits must NOT invalidate.
          deps.session.storage.deleteSession(sessionId);
          deps.logger.warn({ event: 'session_invalidated', reason: 'github_401' });
          sendJson(res, 401, errorDetail('UNAUTHORIZED'));
          return;
        }
        if (err.code === 'RATE_LIMITED') {
          sendJson(res, 429, errorDetail('RATE_LIMITED'));
          return;
        }
        if (err.code === 'GITHUB_UNAVAILABLE') {
          sendJson(res, 502, errorDetail('GITHUB_UNAVAILABLE'));
          return;
        }
      }
      sendJson(res, 500, errorDetail('INTERNAL_ERROR'));
      return;
    }

    const body = repos.map((r) => {
      // A SINGLE read per entry supplies both the root and its revision, so
      // the stamped root and its staleness token always come from the same
      // snapshot (a setting change mid-listing cannot produce an entry whose
      // root and revision disagree).
      const setting = deps.contentRootSettingResolver?.(r.owner, r.name);
      return {
        owner: r.owner,
        name: r.name,
        // The server-resolved content root: the saved per-repository
        // override when one exists, otherwise the built-in default. This is
        // the single source of truth the repository picker and every
        // article operation share.
        contentRoot: setting?.contentRoot ?? DEFAULT_CONTENT_ROOT,
        // The content-root configuration revision the client must echo back
        // in article write requests (stale writes are rejected with 409
        // CONTENT_ROOT_CHANGED after a root change).
        contentRootRevision: setting?.revision ?? 0,
        canRead: r.canRead,
        canWrite: r.canWrite,
        private: r.isPrivate,
      };
    });
    res.writeHead(200, JSON_HEADERS);
    res.end(JSON.stringify(body));
  } catch (err) {
    deps.logger.error({ event: 'repositories_unexpected', code: storageErrorName(err) });
    if (!res.headersSent) sendJson(res, 500, errorDetail('INTERNAL_ERROR'));
  }
}
