/**
 * Content-root configuration — real-server endpoint tests (tasks 6.3 + 6.5).
 *
 * Exercises the settings endpoints through the real server over real HTTP
 * (ephemeral port, real session cookie + real CSRF token) with the SQLite
 * content-root store opened against a temporary database file:
 *
 * - `GET /api/repos/{owner}/{repo}/settings/content-root` — the read-only
 *   current value (`{ contentRoot, source, revision }`), with the
 *   `src/posts` default for a repository that has never saved an override
 *   (`source: 'default'`, `revision: 0`);
 * - `PUT .../settings/content-root` — the authenticated write (CSRF
 *   required): the server verifies the candidate directory against the
 *   upstream Contents API with the session's own user access token
 *   (injected factory — no real GitHub credentials) and persists the
 *   canonical repository path; the response and every subsequent read
 *   report the saved value with `source: 'saved'` and the new numeric
 *   `revision` (the stale-write token for article writes);
 * - persistence: a saved value survives a full server restart (the SQLite
 *   database is reopened from the same file);
 * - repository discovery stamps the server-resolved root AND its revision
 *   onto every entry (`contentRoot` / `contentRootRevision`), so the picker
 *   and every article operation share one root and one token;
 * - the fail-closed contract: unauthenticated 401, missing CSRF 403
 *   CSRF_INVALID, traversal / non-directory / non-existent candidates 422 /
 *   404, and a definitive upstream 401 on a write invalidates the session;
 * - the real-server persistence fixture (task 6.5): after saving `Articles`
 *   and reopening the SQLite database, the article list, read, create,
 *   update, and rename operations all target `Articles/` (never `src/posts`),
 *   while a second repository with no saved override still uses
 *   `src/posts`.
 *
 * Upstream calls are mocked (fetch implementation + injected content client
 * factory); the session DB and the content-root store are real.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../src/server/index.js';
import type { ContentClient } from '../../../src/server/content/types.js';
import type { ContentRootLookup, ContentRootStore } from '../../../src/server/content/settings.js';

/* ------------------------------------------------------------------ */
/* Test-only credential constants (obviously fake)                    */
/* ------------------------------------------------------------------ */

const CLIENT_ID = 'Iv1.aa11122233344455';
const CLIENT_SECRET = 'test-client-secret-0123456789abcdef0123456789';
const CALLBACK = 'https://example.com/api/auth/github/callback';
const SESSION_KEY =
  '3a7bd3e2360a3d29eea436fcfbefe70c434e20d53060c66e0c2f6a3f4a9c7e58';
const AUTH_CODE = 'test-authorization-code-123';
const BASE_NOW = 1_700_000_000_000;

const ACCESS_TOKEN = 'ghu_test_access_token_value';
const PROFILE = {
  login: 'octo-tester',
  name: 'Octo Tester',
  avatar_url: 'https://avatars.example/octo.png',
};
const INSTALLATION_FULL = {
  id: 111,
  account: { login: 'octo-tester', id: 9001 },
  permissions: { contents: 'write' },
  suspended_at: null,
};
const REPO = {
  owner: { login: 'octo-tester' },
  name: 'notes',
  private: true,
  permissions: { admin: true, push: true, pull: true },
};

/** 40-char lowercase hex blob SHA. */
const BLOB_SHA = '0123456789abcdef0123456789abcdef01234567';

const DEFAULT_CONTENT_ROOT = 'src/posts';

/* ------------------------------------------------------------------ */
/* Fixtures / helpers                                                 */
/* ------------------------------------------------------------------ */

function ghJson(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

interface Harness {
  readonly server: Server;
  readonly base: string;
  readonly fetchImpl: ReturnType<typeof vi.fn>;
  readonly dir: string;
  readonly factoryTokens: string[];
  /** Upstream Contents-API calls seen by the injected content client. */
  readonly upstreamCalls: UpstreamCall[];
  setRepoListing: (entries: Record<string, unknown>[]) => void;
  /**
   * Force every subsequent upstream Contents call to fail with the given
   * HTTP status (null restores normal behavior). Used to exercise the
   * definitive-401 session-invalidation path.
   */
  forceUpstreamStatus: (status: number | null) => void;
}

type UpstreamCallKind = 'getContent' | 'write';

interface UpstreamCall {
  readonly repo: string;
  readonly kind: UpstreamCallKind;
  readonly path: string;
  /** The SHA-protected-update `sha` argument (writes only). */
  readonly sha?: string;
}

async function createHarness(
  contentRootStore?: ContentRootStore | null,
  contentClientFactory?: (accessToken: string) => ContentClient,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gitdatnote-crs-'));
  const env = {
    GITHUB_APP_CLIENT_ID: CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    GITHUB_OAUTH_CALLBACK_URL: CALLBACK,
    SESSION_ENCRYPTION_KEY: SESSION_KEY,
    SESSION_DB_PATH: join(dir, 'sessions.db'),
  };
  const now = () => BASE_NOW;
  const fetchImpl = vi.fn();
  const factoryTokens: string[] = [];
  const upstreamCalls: UpstreamCall[] = [];
  let forcedStatus: number | null = null;
  let repoListing: Record<string, unknown>[] = [
    { name: 'Articles', type: 'dir', sha: BLOB_SHA, size: 0 },
  ];

  const defaultContentClientFactory = (accessToken: string): ContentClient => {
    factoryTokens.push(accessToken);
    return {
      rest: {
        repos: {
          getContent: async (params: { owner: string; repo: string; path: string }) => {
            upstreamCalls.push({
              repo: params.repo,
              kind: 'getContent',
              path: params.path,
            });
            if (forcedStatus !== null) {
              const err = new Error(`GitHub API ${forcedStatus}`) as Error & {
                status: number;
              };
              err.status = forcedStatus;
              throw err;
            }
            if (params.path === 'Articles') {
              return { data: repoListing };
            }
            if (params.path === 'Articles/one.md') {
              return { data: fileObject('one body', BLOB_SHA) };
            }
            // A plain FILE at the repository root: the "not a directory"
            // rejection fixture.
            if (params.path === 'README.md') {
              return { data: fileObject('readme', BLOB_SHA) };
            }
            // Everything else is missing.
            const err = new Error('GitHub API 404') as Error & { status: number };
            err.status = 404;
            throw err;
          },
          createOrUpdateFileContents: async (params: {
            owner: string;
            repo: string;
            path: string;
            sha?: string;
          }) => {
            upstreamCalls.push({
              repo: params.repo,
              kind: 'write',
              path: params.path,
              sha: params.sha,
            });
            const err = new Error('GitHub API 500') as Error & { status: number };
            err.status = 500;
            throw err;
          },
        },
      },
    };
  };

  const server = createApp({
    env,
    fetchImpl,
    now,
    contentClientFactory: contentClientFactory ?? defaultContentClientFactory,
    ...(contentRootStore !== undefined ? { contentRootStore } : {}),
  });
  const port = await listen(server);
  mockGithub({ fetchImpl });
  return {
    server,
    base: `http://127.0.0.1:${port}`,
    fetchImpl,
    dir,
    factoryTokens,
    upstreamCalls,
    setRepoListing: (entries: Record<string, unknown>[]): void => {
      repoListing = entries;
    },
    forceUpstreamStatus: (status: number | null): void => {
      forcedStatus = status;
    },
  };
}

function listen(server: Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server has no port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function mockGithub(h: { fetchImpl: ReturnType<typeof vi.fn> }): void {
  h.fetchImpl.mockImplementation(async (input: string): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/login/oauth/access_token') {
      return ghJson(200, {
        access_token: ACCESS_TOKEN,
        refresh_token: 'ghr_test_refresh_token_value',
        expires_in: 28800,
        refresh_token_expires_in: 15897600,
        token_type: 'bearer',
        scope: 'repo',
      });
    }
    if (url.pathname === '/user') return ghJson(200, PROFILE);
    if (url.pathname === '/user/installations') {
      return ghJson(200, { total_count: 1, installations: [INSTALLATION_FULL] });
    }
    if (
      url.pathname.startsWith('/user/installations/') &&
      url.pathname.endsWith('/repositories')
    ) {
      return ghJson(200, { total_count: 1, repositories: [REPO] });
    }
    return ghJson(404, { message: 'Not Found' });
  });
}

/** Three-step sign-in -> `gitdatnote_session` cookie. */
async function completeSignin(h: Pick<Harness, 'base' | 'fetchImpl'>): Promise<string> {
  const start = await fetch(h.base + '/api/auth/github/start', {
    redirect: 'manual',
  });
  expect(start.status).toBe(302);
  const location = start.headers.get('location');
  expect(location).toBeTypeOf('string');
  const pendingCookie = start.headers
    .getSetCookie()
    .find((c) => c.startsWith('gitdatnote_pending_auth='));
  expect(pendingCookie).toBeTypeOf('string');

  const state = new URL(location as string).searchParams.get('state');
  expect(state).toBeTypeOf('string');
  const callback = await fetch(
    h.base +
      '/api/auth/github/callback?code=' +
      AUTH_CODE +
      '&state=' +
      encodeURIComponent(state ?? ''),
    { headers: { cookie: pendingCookie as string }, redirect: 'manual' },
  );
  expect(callback.status).toBe(302);
  const sessionCookie = callback.headers
    .getSetCookie()
    .find((c) => c.startsWith('gitdatnote_session='));
  expect(sessionCookie).toBeTypeOf('string');
  return (sessionCookie as string).split(';')[0] as string;
}

/** Fetch the session's CSRF token for write requests. */
async function csrfFor(cookie: string, base: string): Promise<string> {
  const res = await fetch(base + '/api/session', { headers: { cookie } });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { csrfToken: string };
  expect(json.csrfToken).toBeTypeOf('string');
  expect(json.csrfToken.length).toBeGreaterThan(0);
  return json.csrfToken;
}

const SETTINGS_PATH = '/api/repos/octo-tester/notes/settings/content-root';

async function get(
  h: Harness,
  cookie?: string,
): Promise<{ status: number; json: unknown; code: string | undefined }> {
  const headers: Record<string, string> = {};
  if (cookie !== undefined) headers.cookie = cookie;
  const res = await fetch(h.base + SETTINGS_PATH, { headers });
  const json = (await res.json()) as { error?: { code?: string } };
  return { status: res.status, json, code: json.error?.code };
}

async function put(
  h: Harness,
  body: string,
  cookie?: string,
  csrf?: string,
): Promise<{ status: number; json: unknown; code: string | undefined }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie !== undefined) headers.cookie = cookie;
  if (csrf !== undefined) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(h.base + SETTINGS_PATH, {
    method: 'PUT',
    headers,
    body,
  });
  // Two error shapes exist: the centralized CSRF gate writes the shared
  // detail flat (`{code, ...}`), the route handlers wrap it in `{error}`.
  const json = (await res.json()) as {
    error?: { code?: string };
    code?: string;
  };
  return { status: res.status, json, code: json.error?.code ?? json.code };
}

async function shutdown(h: Harness): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    h.server.close((err) => (err ? reject(err) : resolve()));
  });
  rmSync(h.dir, { recursive: true, force: true });
}

function fileObject(content: string, sha: string): Record<string, unknown> {
  const bytes = Buffer.from(content, 'utf8');
  return {
    type: 'file',
    sha,
    size: bytes.length,
    encoding: 'base64',
    content: bytes.toString('base64'),
  };
}

/**
 * A content client whose upstream calls always fail with 500. The
 * settings read path makes no upstream calls at all, so this factory is
 * safe for the restart fixture (only the store is under test there).
 */
function makeThrowingClient(): ContentClient {
  const boom = async (): Promise<never> => {
    const err = new Error('GitHub API 500') as Error & { status: number };
    err.status = 500;
    throw err;
  };
  return {
    rest: {
      repos: {
        getContent: boom,
        createOrUpdateFileContents: boom,
      },
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* GET — read the current content root (no CSRF, read boundary)       */
/* ------------------------------------------------------------------ */

describe('GET /api/repos/{owner}/{repo}/settings/content-root', () => {
  it('reports the src/posts default with revision 0 for a repository that never saved an override', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const res = await get(h, cookie);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({
        contentRoot: DEFAULT_CONTENT_ROOT,
        source: 'default',
        revision: 0,
      });
    } finally {
      await shutdown(h);
    }
  });

  it('fails closed with 401 UNAUTHORIZED when unauthenticated', async () => {
    const h = await createHarness();
    try {
      const res = await get(h);
      expect(res.status).toBe(401);
      expect(res.code).toBe('UNAUTHORIZED');
    } finally {
      await shutdown(h);
    }
  });

  it('denies a user who lacks read access to the repository with 403 REPO_NOT_ALLOWED', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      // A repository the user has no read permission on: the write boundary
      // denies before the store is consulted.
      const res = await fetch(h.base + '/api/repos/octo-tester/forbidden/settings/content-root', {
        headers: { cookie },
      });
      const json = (await res.json()) as { error?: { code?: string } };
      expect(res.status).toBe(403);
      expect(json.error?.code).toBe('REPO_NOT_ALLOWED');
    } finally {
      await shutdown(h);
    }
  });
});

/* ------------------------------------------------------------------ */
/* PUT — verify + persist a candidate content root (CSRF required)    */
/* ------------------------------------------------------------------ */

describe('PUT /api/repos/{owner}/{repo}/settings/content-root', () => {
  it('verifies the candidate against the upstream Contents API and persists it (revision 1)', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);

      const res = await put(
        h,
        JSON.stringify({ contentRoot: 'Articles' }),
        cookie,
        csrf,
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });

      // The verification made exactly one read-only Contents call with the
      // session's own user access token (never a PAT, never the App token).
      expect(h.factoryTokens).toEqual([ACCESS_TOKEN]);
      expect(h.upstreamCalls.map((c) => c.path)).toEqual(['Articles']);

      // The saved value now serves on every subsequent read.
      const after = await get(h, cookie);
      expect(after.status).toBe(200);
      expect(after.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });
    } finally {
      await shutdown(h);
    }
  });

  it('persists across a server restart (the SQLite database is reopened)', async () => {
    const h = await createHarness();
    const cookie = await completeSignin(h);
    const csrf = await csrfFor(cookie, h.base);
    const saved = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie, csrf);
    expect(saved.status).toBe(200);
    // Close the server WITHOUT removing the directory: the database file
    // must survive the restart for this test to mean anything.
    const dbPath = join(h.dir, 'sessions.db');
    await new Promise<void>((resolve, reject) => {
      h.server.close((err) => (err ? reject(err) : resolve()));
    });

    // Reopen the SAME database file with a fresh server instance.
    const env = {
      GITHUB_APP_CLIENT_ID: CLIENT_ID,
      GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
      GITHUB_OAUTH_CALLBACK_URL: CALLBACK,
      SESSION_ENCRYPTION_KEY: SESSION_KEY,
      SESSION_DB_PATH: dbPath,
    };
    const fetchImpl = vi.fn();
    const server = createApp({
      env,
      fetchImpl,
      now: () => BASE_NOW,
      contentClientFactory: () => makeThrowingClient(),
    });
    const port = await listen(server);
    mockGithub({ fetchImpl });
    try {
      const cookie2 = await completeSignin({ base: `http://127.0.0.1:${port}`, fetchImpl });
      const res = await get(
        { ...h, server, base: `http://127.0.0.1:${port}`, fetchImpl },
        cookie2,
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  it('requires CSRF: a write without a valid token is 403 CSRF_INVALID', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const res = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie);
      expect(res.status).toBe(403);
      expect(res.code).toBe('CSRF_INVALID');
    } finally {
      await shutdown(h);
    }
  });

  it('rejects traversal, absolute, and backslash candidates with 422 before any upstream call', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      for (const bad of ['../outside', '/abs/root', 'a\\b', 'a/../../etc']) {
        const res = await put(
          h,
          JSON.stringify({ contentRoot: bad }),
          cookie,
          csrf,
        );
        expect(res.status).toBe(422);
        expect(res.code).toBe('PATH_INVALID');
      }
      // No upstream verification call was made for any of them. (The
      // client wrapper is constructed before candidate validation, but a
      // construction is not a call — the invariant is that GitHub was
      // never contacted.)
      expect(h.upstreamCalls).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('rejects the empty root with 422 PATH_INVALID (the default is the fallback, not a savable value)', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await put(h, JSON.stringify({ contentRoot: '' }), cookie, csrf);
      expect(res.status).toBe(422);
      expect(res.code).toBe('PATH_INVALID');
      expect(h.upstreamCalls).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('reports a missing candidate directory as 404 FILE_NOT_FOUND (nothing persisted)', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await put(
        h,
        JSON.stringify({ contentRoot: 'DoesNotExist' }),
        cookie,
        csrf,
      );
      expect(res.status).toBe(404);
      expect(res.code).toBe('FILE_NOT_FOUND');

      // Nothing was persisted: the read still reports the default.
      const after = await get(h, cookie);
      expect(after.json).toEqual({
        contentRoot: DEFAULT_CONTENT_ROOT,
        source: 'default',
        revision: 0,
      });
    } finally {
      await shutdown(h);
    }
  });

  it('rejects a path that exists but is not a directory with 422 PATH_INVALID', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await put(
        h,
        JSON.stringify({ contentRoot: 'README.md' }),
        cookie,
        csrf,
      );
      expect(res.status).toBe(422);
      expect(res.code).toBe('PATH_INVALID');
    } finally {
      await shutdown(h);
    }
  });

  it('invalidates the session on a definitive upstream 401 during verification', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      // Force the upstream verification to fail with a definitive 401:
      // the stored user credential is proven invalid or revoked.
      h.forceUpstreamStatus(401);
      const res = await put(
        h,
        JSON.stringify({ contentRoot: 'Articles' }),
        cookie,
        csrf,
      );
      expect(res.status).toBe(401);
      expect(res.code).toBe('UNAUTHORIZED');
      // The session was invalidated: the same cookie no longer authenticates.
      const after = await get(h, cookie);
      expect(after.status).toBe(401);
      expect(after.code).toBe('UNAUTHORIZED');
    } finally {
      await shutdown(h);
    }
  });

  it('rejects a non-object or missing contentRoot body with 422 before any upstream call', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      for (const body of ['null', '[]', '{}', JSON.stringify({ contentRoot: 42 })]) {
        const res = await put(h, body, cookie, csrf);
        expect(res.status).toBe(422);
        expect(res.code).toBe('PATH_INVALID');
      }
      expect(h.factoryTokens).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('saves the canonical path even when the candidate has a trailing slash', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await put(
        h,
        JSON.stringify({ contentRoot: 'Articles/' }),
        cookie,
        csrf,
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });
    } finally {
      await shutdown(h);
    }
  });

  it('upserts: a second save bumps the revision', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res1 = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie, csrf);
      expect(res1.status).toBe(200);
      expect(res1.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });
      // A re-save replaces the stored value and increments the revision —
      // the token a client observed before the re-save is now stale.
      const res2 = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie, csrf);
      expect(res2.status).toBe(200);
      expect(res2.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 2 });
      // One upstream verification call per save.
      expect(h.upstreamCalls.map((c) => c.path)).toEqual(['Articles', 'Articles']);
    } finally {
      await shutdown(h);
    }
  });

  it('leaves a previously saved value intact when a new save fails verification', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const ok = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie, csrf);
      expect(ok.status).toBe(200);
      // Now a save that fails verification (missing directory) must not
      // clobber the previously saved value.
      const bad = await put(
        h,
        JSON.stringify({ contentRoot: 'DoesNotExist' }),
        cookie,
        csrf,
      );
      expect(bad.status).toBe(404);
      const after = await get(h, cookie);
      expect(after.json).toEqual({ contentRoot: 'Articles', source: 'saved', revision: 1 });
    } finally {
      await shutdown(h);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Repository discovery stamps the resolved root + revision            */
/* ------------------------------------------------------------------ */

describe('repository discovery stamps contentRoot + contentRootRevision', () => {
  it('adds the server-resolved root and its revision to every repository entry', async () => {
    const h = await createHarness();
    try {
      const cookie = await completeSignin(h);

      // Default (no saved override): the built-in root, revision 0.
      // The endpoint returns a bare array of repository entries.
      const res = await fetch(h.base + '/api/repositories', {
        headers: { cookie },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as Array<{
        name: string;
        contentRoot?: string;
        contentRootRevision?: number;
      }>;
      expect(json).toHaveLength(1);
      expect(json[0]?.contentRoot).toBe(DEFAULT_CONTENT_ROOT);
      expect(json[0]?.contentRootRevision).toBe(0);

      // After saving an override: the saved root, revision 1.
      const csrf = await csrfFor(cookie, h.base);
      const putRes = await put(h, JSON.stringify({ contentRoot: 'Articles' }), cookie, csrf);
      expect(putRes.status).toBe(200);

      const res2 = await fetch(h.base + '/api/repositories', {
        headers: { cookie },
      });
      const json2 = (await res2.json()) as Array<{
        contentRoot?: string;
        contentRootRevision?: number;
      }>;
      expect(json2[0]?.contentRoot).toBe('Articles');
      expect(json2[0]?.contentRootRevision).toBe(1);
    } finally {
      await shutdown(h);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Real-server persistence fixture: saved root drives the article      */
/* endpoints across a database reopen (task 6.5)                       */
/* ------------------------------------------------------------------ */

describe('content root drives article operations after a database reopen', () => {
  // In-memory upstream repository trees (full repository-root-relative
  // paths). The notes repository holds its real articles under `Articles/`
  // and legacy content under `src/posts/` (which must never be touched
  // once the override is saved); the docs repository has no saved
  // override and keeps using the built-in `src/posts` default.
  const EXISTING_BODY = '# Existing article\n';
  const EXISTING_SIZE = Buffer.from(EXISTING_BODY, 'utf8').length;
  const SHA_EXISTING = '1111111111111111111111111111111111111111';
  const SHA_LEGACY = '2222222222222222222222222222222222222222';
  const SHA_HELLO = '3333333333333333333333333333333333333333';
  const SHA_NEW = '4444444444444444444444444444444444444444';
  const SHA_UPDATED = '5555555555555555555555555555555555555555';
  const HEAD_COMMIT = 'd'.repeat(40);
  const HEAD_TREE = 'f'.repeat(40);

  const NOTES_TREE: Record<string, unknown> = {
    Articles: [{ name: 'existing.md', type: 'file', sha: SHA_EXISTING, size: EXISTING_SIZE }],
    'Articles/existing.md': fileObject(EXISTING_BODY, SHA_EXISTING),
    'src/posts': [{ name: 'legacy.md', type: 'file', sha: SHA_LEGACY, size: 10 }],
    'src/posts/legacy.md': fileObject('# Legacy\n', SHA_LEGACY),
  };
  const DOCS_TREE: Record<string, unknown> = {
    'src/posts': [{ name: 'hello.md', type: 'file', sha: SHA_HELLO, size: 10 }],
    'src/posts/hello.md': fileObject('# Hello\n', SHA_HELLO),
  };
  const TREES: Record<string, Record<string, unknown>> = {
    notes: NOTES_TREE,
    docs: DOCS_TREE,
  };

  const REPO_WRITE = {
    owner: { login: 'octo-tester' },
    name: 'notes',
    private: true,
    permissions: { admin: true, push: true, pull: true },
  };
  const REPO_DOCS = {
    owner: { login: 'octo-tester' },
    name: 'docs',
    private: false,
    permissions: { admin: true, push: true, pull: true },
  };

  function upstreamClientFactory(
    calls: UpstreamCall[],
  ): (accessToken: string) => ContentClient {
    return () => ({
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main' } }),
          getContent: async (params: { owner: string; repo: string; path: string }) => {
            calls.push({ repo: params.repo, kind: 'getContent', path: params.path });
            const entry = TREES[params.repo]?.[params.path];
            if (entry === undefined) {
              const err = new Error('GitHub API 404') as Error & { status: number };
              err.status = 404;
              throw err;
            }
            return { data: entry };
          },
          createOrUpdateFileContents: async (params: {
            owner: string;
            repo: string;
            path: string;
            sha?: string;
          }) => {
            calls.push({
              repo: params.repo,
              kind: 'write',
              path: params.path,
              sha: params.sha,
            });
            return { data: { content: { sha: params.sha ? SHA_UPDATED : SHA_NEW } } };
          },
        },
        git: {
          getRef: async () => ({ data: { object: { sha: HEAD_COMMIT } } }),
          getCommit: async () => ({ data: { tree: { sha: HEAD_TREE } } }),
          createTree: async () => ({ data: { sha: 'a'.repeat(40) } }),
          createCommit: async () => ({ data: { sha: 'b'.repeat(40) } }),
          updateRef: async () => ({ data: {} }),
        },
      },
    });
  }

  function mockGithubTwoRepos(fetchImpl: ReturnType<typeof vi.fn>): void {
    fetchImpl.mockImplementation(async (input: string): Promise<Response> => {
      const url = new URL(input);
      if (url.pathname === '/login/oauth/access_token') {
        return ghJson(200, {
          access_token: ACCESS_TOKEN,
          refresh_token: 'ghr_test_refresh_token_value',
          expires_in: 28800,
          refresh_token_expires_in: 15897600,
          token_type: 'bearer',
          scope: 'repo',
        });
      }
      if (url.pathname === '/user') return ghJson(200, PROFILE);
      if (url.pathname === '/user/installations') {
        return ghJson(200, { total_count: 1, installations: [INSTALLATION_FULL] });
      }
      if (
        url.pathname.startsWith('/user/installations/') &&
        url.pathname.endsWith('/repositories')
      ) {
        return ghJson(200, {
          total_count: 2,
          repositories: [REPO_WRITE, REPO_DOCS],
        });
      }
      return ghJson(404, { message: 'Not Found' });
    });
  }

  it('list, read, create, update, and rename target Articles/ after saving + reopening the database; a second repo still uses src/posts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitdatnote-crs-persist-'));
    const env = {
      GITHUB_APP_CLIENT_ID: CLIENT_ID,
      GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
      GITHUB_OAUTH_CALLBACK_URL: CALLBACK,
      SESSION_ENCRYPTION_KEY: SESSION_KEY,
      SESSION_DB_PATH: join(dir, 'sessions.db'),
    };
    const fetchImpl = vi.fn();
    const calls: UpstreamCall[] = [];
    const now = () => BASE_NOW;

    // ---- Phase 1: save the override, then restart (database reopen). ---
    const server1 = createApp({
      env,
      fetchImpl,
      now,
      contentClientFactory: upstreamClientFactory(calls),
    });
    const port1 = await listen(server1);
    mockGithubTwoRepos(fetchImpl);
    const base1 = `http://127.0.0.1:${port1}`;
    const cookie1 = await completeSignin({ base: base1, fetchImpl });
    const csrf1 = await csrfFor(cookie1, base1);

    const saved = await fetch(
      base1 + '/api/repos/octo-tester/notes/settings/content-root',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          cookie: cookie1,
          'X-CSRF-Token': csrf1,
        },
        body: JSON.stringify({ contentRoot: 'Articles' }),
      },
    );
    expect(saved.status).toBe(200);
    expect((await saved.json()) as unknown).toEqual({
      contentRoot: 'Articles',
      source: 'saved',
      revision: 1,
    });

    await new Promise<void>((resolve, reject) => {
      server1.close((err) => (err ? reject(err) : resolve()));
    });

    // ---- Phase 2: reopen the SAME database and drive article ops. -----
    const server2 = createApp({
      env,
      fetchImpl,
      now,
      contentClientFactory: upstreamClientFactory(calls),
    });
    const port2 = await listen(server2);
    const base2 = `http://127.0.0.1:${port2}`;
    const cookie2 = await completeSignin({ base: base2, fetchImpl });
    const csrf2 = await csrfFor(cookie2, base2);
    const writeHeaders = (): Record<string, string> => ({
      'Content-Type': 'application/json',
      cookie: cookie2,
      'X-CSRF-Token': csrf2,
    });

    try {
      // (a) LIST — the article list targets Articles/ (never src/posts).
      const list = await fetch(base2 + '/api/repos/octo-tester/notes/content', {
        headers: { cookie: cookie2 },
      });
      expect(list.status).toBe(200);
      expect((await list.json()) as unknown).toEqual({
        type: 'directory',
        path: '',
        children: [
          { name: 'existing.md', type: 'file', sha: SHA_EXISTING, size: EXISTING_SIZE },
        ],
      });

      // (b) READ — the article body is read from Articles/existing.md.
      const read = await fetch(
        base2 + '/api/repos/octo-tester/notes/content?path=existing.md',
        { headers: { cookie: cookie2 } },
      );
      expect(read.status).toBe(200);
      expect((await read.json()) as unknown).toEqual({
        type: 'file',
        path: 'existing.md',
        content: EXISTING_BODY,
        sha: SHA_EXISTING,
        size: EXISTING_SIZE,
      });

      // (c) CREATE — a new draft lands in Articles/ (201).
      const create = await fetch(base2 + '/api/repos/octo-tester/notes/content', {
        method: 'POST',
        headers: writeHeaders(),
        body: JSON.stringify({
          path: 'new.md',
          content: '# New draft\n',
          message: 'Create draft "new"',
          contentRootRevision: 1,
        }),
      });
      expect(create.status).toBe(201);
      expect((await create.json()) as unknown).toEqual({ path: 'new.md', sha: SHA_NEW });

      // (d) UPDATE — the SHA-protected update targets Articles/existing.md.
      const update = await fetch(base2 + '/api/repos/octo-tester/notes/content', {
        method: 'PUT',
        headers: writeHeaders(),
        body: JSON.stringify({
          path: 'existing.md',
          content: '# Updated\n',
          expectedSha: SHA_EXISTING,
          contentRootRevision: 1,
        }),
      });
      expect(update.status).toBe(200);
      expect((await update.json()) as unknown).toEqual({
        path: 'existing.md',
        sha: SHA_UPDATED,
      });

      // (e) RENAME — the atomic rename moves Articles/existing.md ->
      //     Articles/renamed.md (bytes unchanged: same blob SHA returned).
      const rename = await fetch(
        base2 + '/api/repos/octo-tester/notes/content/rename',
        {
          method: 'POST',
          headers: writeHeaders(),
          body: JSON.stringify({
            fromPath: 'existing.md',
            toPath: 'renamed.md',
            expectedSha: SHA_EXISTING,
            contentRootRevision: 1,
          }),
        },
      );
      expect(rename.status).toBe(200);
      expect((await rename.json()) as unknown).toEqual({
        path: 'renamed.md',
        sha: SHA_EXISTING,
      });

      // (f) Second repository, no saved override — still the src/posts
      //     default.
      const docsList = await fetch(base2 + '/api/repos/octo-tester/docs/content', {
        headers: { cookie: cookie2 },
      });
      expect(docsList.status).toBe(200);
      expect((await docsList.json()) as unknown).toEqual({
        type: 'directory',
        path: '',
        children: [{ name: 'hello.md', type: 'file', sha: SHA_HELLO, size: 10 }],
      });

      // ---- Upstream-path assertions (the heart of the fixture). ------
      const notesGet = calls
        .filter((c) => c.repo === 'notes' && c.kind === 'getContent')
        .map((c) => c.path);
      // list -> Articles ; read/update-precheck/rename-source ->
      // Articles/existing.md ; create-precheck -> Articles/new.md ;
      // rename-destination check -> Articles/renamed.md
      expect(notesGet).toContain('Articles');
      expect(notesGet).toContain('Articles/existing.md');
      expect(notesGet).toContain('Articles/new.md');
      expect(notesGet).toContain('Articles/renamed.md');
      // The legacy content under src/posts was never touched.
      expect(notesGet.some((p) => p === 'src/posts' || p.startsWith('src/posts/'))).toBe(false);

      const notesWrites = calls.filter((c) => c.repo === 'notes' && c.kind === 'write');
      expect(notesWrites.map((w) => w.path)).toEqual([
        'Articles/new.md',
        'Articles/existing.md',
      ]);
      // Create: no SHA (existence was pre-verified). Update: SHA-protected.
      expect(notesWrites[0]?.sha).toBeUndefined();
      expect(notesWrites[1]?.sha).toBe(SHA_EXISTING);

      // The docs repository's single request targeted the default root.
      const docsGet = calls
        .filter((c) => c.repo === 'docs' && c.kind === 'getContent')
        .map((c) => c.path);
      expect(docsGet).toEqual(['src/posts']);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server2.close((err) => (err ? reject(err) : resolve()));
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Fail closed when the content-root settings store is unavailable     */
/* ------------------------------------------------------------------ */

/**
 * A content client factory that ALLOWS writes (returns 201) and reports the
 * built-in default root (`src/posts`) as a directory. Used to verify that a
 * healthy store with no saved override still resolves to the `src/posts`
 * default (the fail-closed change must not break the normal case).
 */
function allowWriteFactory(): (accessToken: string) => ContentClient {
  return () => ({
    rest: {
      repos: {
        getContent: async (params: {
          owner: string;
          repo: string;
          path: string;
          ref?: string;
        }): Promise<{ readonly data: unknown }> => {
          if (params.path === 'src/posts') {
            return {
              data: [
                { name: 'hello.md', type: 'file', sha: BLOB_SHA, size: 10 },
              ],
            };
          }
          const err = new Error('GitHub API 404') as Error & { status: number };
          err.status = 404;
          throw err;
        },
        createOrUpdateFileContents: async (): Promise<{ readonly data: unknown }> => {
          return { data: { content: { sha: BLOB_SHA } } };
        },
      },
    },
  });
}

describe('fail closed when the content-root settings store is unavailable', () => {
  // A write with contentRootRevision 0 (the client observed the default)
  // cannot be verified when the store is unavailable: a saved override may
  // exist that the server cannot read. The write is rejected before any
  // upstream request (zero mutations), and no client is constructed.

  it('create fails closed with 500 and zero upstream mutations', async () => {
    const h = await createHarness(null);
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          path: 'new.md',
          content: '# New',
          contentRootRevision: 0,
        }),
      });
      expect(res.status).toBe(500);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe('INTERNAL_ERROR');
      // Zero upstream mutations: no client was constructed.
      expect(h.upstreamCalls).toEqual([]);
      expect(h.factoryTokens).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('update/publish fails closed with 500 and zero upstream mutations', async () => {
    const h = await createHarness(null);
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          path: 'existing.md',
          content: '# Updated',
          expectedSha: BLOB_SHA,
          contentRootRevision: 0,
        }),
      });
      expect(res.status).toBe(500);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe('INTERNAL_ERROR');
      expect(h.upstreamCalls).toEqual([]);
      expect(h.factoryTokens).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('rename fails closed with 500 and zero upstream mutations', async () => {
    const h = await createHarness(null);
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content/rename', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          fromPath: 'existing.md',
          toPath: 'renamed.md',
          expectedSha: BLOB_SHA,
          contentRootRevision: 0,
        }),
      });
      expect(res.status).toBe(500);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe('INTERNAL_ERROR');
      expect(h.upstreamCalls).toEqual([]);
      expect(h.factoryTokens).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });

  it('a healthy store with no saved override still uses the src/posts default', async () => {
    // The fail-closed change must not break the normal case: a healthy
    // store that confirms there is no saved override resolves to the
    // built-in default (src/posts), and a write with revision 0 succeeds.
    const h = await createHarness(undefined, allowWriteFactory());
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          path: 'new.md',
          content: '# New',
          contentRootRevision: 0,
        }),
      });
      expect(res.status).toBe(201);
      const json = (await res.json()) as { path: string; sha: string };
      expect(json.path).toBe('new.md');
      expect(json.sha).toBe(BLOB_SHA);
    } finally {
      await shutdown(h);
    }
  });

  it('create fails closed with 500 when a saved row is invalid (revalidation fails)', async () => {
    // A saved row whose content_root fails revalidation (e.g. a path that
    // was valid when saved but no longer is) is reported as 'invalid' by
    // the store. The write path must fail closed (500, zero upstream
    // mutations) — it must NOT fall back to the built-in default, because
    // the invalid row may represent a partially-applied or corrupted
    // setting that the operator should be alerted to.
    const invalidStore: ContentRootStore = {
      get(): ContentRootLookup {
        return { status: 'invalid' };
      },
      set(): number {
        throw new Error('set() not expected in this test');
      },
      close(): void {
        // No-op.
      },
    };
    const h = await createHarness(invalidStore);
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          path: 'new.md',
          content: '# New',
          contentRootRevision: 1,
        }),
      });
      expect(res.status).toBe(500);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe('INTERNAL_ERROR');
      // Zero upstream mutations: the invalid row blocked the write before
      // any client was constructed.
      expect(h.upstreamCalls).toEqual([]);
      expect(h.factoryTokens).toEqual([]);
    } finally {
      await shutdown(h);
    }
  });
});

/* ------------------------------------------------------------------ */
/* v5 single snapshot: a write never lands in a concurrently           */
/* reconfigured root (the v4 check-then-act window, closed)            */
/* ------------------------------------------------------------------ */

/**
 * A content-root store that returns the root the client observed
 * (`Articles`, revision 1) on the write's snapshot read, and a newly
 * configured root (`NewRoot`, revision 2) on any later read. The old
 * check-then-act flow made a SECOND read for the destination after the
 * revision check, so a setting change in that window redirected the write
 * to the newly configured root. The v5 single snapshot resolves the check
 * AND the destination from one read, so the write stays in the observed
 * root even when the stored setting changes afterwards.
 */
function makeTOCTOUStore(): {
  store: ContentRootStore;
  getCallCount: () => number;
} {
  let calls = 0;
  const store: ContentRootStore = {
    get(): ContentRootLookup {
      calls += 1;
      // The write's snapshot read is the first store.get call (sign-in and
      // the CSRF fetch do not touch the store). It returns the root the
      // client observed. A subsequent read (a destination lookup in the old
      // flow) would see the newly configured root.
      if (calls <= 1) {
        return { status: 'saved', contentRoot: 'Articles', revision: 1 };
      }
      return { status: 'saved', contentRoot: 'NewRoot', revision: 2 };
    },
    set(
      _owner: string,
      _repo: string,
      _contentRoot: string,
      _nowMs: number,
    ): number {
      throw new Error('set() not expected in this test');
    },
    close(): void {
      // No-op: the in-memory fake holds no resources.
    },
  };
  return { store, getCallCount: () => calls };
}

describe('v5 single snapshot: a write lands in the observed root, never a concurrently reconfigured root', () => {
  it('create targets the snapshot root (Articles) even though a later store read reports NewRoot', async () => {
    const { store, getCallCount } = makeTOCTOUStore();
    const writePaths: string[] = [];
    const factory = (): ContentClient => ({
      rest: {
        repos: {
          // The destination-file pre-check: 404 means the file is free to
          // create (a create only verifies the destination does not exist).
          getContent: async (): Promise<{ readonly data: unknown }> => {
            const err = new Error('GitHub API 404') as Error & { status: number };
            err.status = 404;
            throw err;
          },
          createOrUpdateFileContents: async (params: {
            path: string;
          }): Promise<{ readonly data: unknown }> => {
            writePaths.push(params.path);
            return { data: { content: { sha: BLOB_SHA } } };
          },
        },
      },
    });

    const h = await createHarness(store, factory);
    try {
      const cookie = await completeSignin(h);
      const csrf = await csrfFor(cookie, h.base);
      const res = await fetch(h.base + '/api/repos/octo-tester/notes/content', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie,
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({
          path: 'new.md',
          content: '# New',
          contentRootRevision: 1,
        }),
      });
      expect(res.status).toBe(201);
      // The write targeted the snapshot root (Articles) — the exact root the
      // client observed — never the newly configured root (NewRoot).
      expect(writePaths).toEqual(['Articles/new.md']);
      expect(writePaths.some((p) => p.startsWith('NewRoot/'))).toBe(false);
      // The store was read exactly once for the write: the check and the
      // destination came from the SAME read (the single snapshot). The old
      // flow made a second read for the destination, which is what let a
      // concurrent setting change redirect the write.
      expect(getCallCount()).toBe(1);
    } finally {
      await shutdown(h);
    }
  });
});
