/**
 * Task 4.7 — HTTP contract tests for the atomic rename endpoint
 * `POST /api/repos/{owner}/{repo}/content/rename`.
 *
 * Exercises the endpoint through `createApp` over real HTTP on an
 * ephemeral port, with the GitHub REST client injected via
 * `AppOptions.contentClientFactory`. The mock client models the Git
 * data API (getCommit / getRef / createTree / createCommit / updateRef)
 * plus the Contents `getContent` reads the adapter performs, so no real
 * GitHub credentials, tokens, or repositories are used.
 *
 * Scenarios: a successful atomic rename (byte-identical, returned
 * path+SHA), body-shape and traversal rejections (422), CSRF denial
 * (403), a read-only repository denied by the write boundary (403), a
 * stale source SHA (409 SHA_CONFLICT with currentSha), and an existing
 * destination (409 FILE_EXISTS).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../src/server/index.js';
import type { ContentClient } from '../../../src/server/content/types.js';

/* ------------------------------------------------------------------ */
/* Test-only credential constants (obviously fake)                    */
/* ------------------------------------------------------------------ */

const CLIENT_ID = 'Iv1.ab1112223334445c';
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
/** Writable repository (the rename target in the success/error tests). */
const REPO_WRITE = {
  owner: { login: 'octo-tester' },
  name: 'notes',
  private: true,
  permissions: { admin: true, push: true, pull: true },
};
/** Read-only repository (denied by the write boundary). */
const REPO_READ = {
  owner: { login: 'octo-tester' },
  name: 'docs',
  private: false,
  permissions: { admin: false, push: false, pull: true },
};

/* 40-char lowercase hex SHAs (valid per the content rules). */
const SHA_SRC = '0123456789abcdef0123456789abcdef01234567';
const SHA_OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_DEST = '9999999999999999999999999999999999999999';
const HEAD_COMMIT = 'c'.repeat(40);
const HEAD_TREE = 'e'.repeat(40);

/* ------------------------------------------------------------------ */
/* Fixtures / helpers                                                 */
/* ------------------------------------------------------------------ */

interface Entry {
  readonly kind: 'file' | 'missing';
  readonly sha?: string;
}

interface RenameFixture {
  /** Source entry for `getContent(fromPath)`; destination for `toPath`. */
  readonly source: Entry;
  readonly dest: Entry;
  /** Ordered getRef results (index advanced per call). */
  readonly refShas: string[];
  /** commit sha -> tree sha (for getCommit). */
  readonly treeForCommit: Record<string, string>;
  /** Ordered updateRef outcomes ('ok' | 'conflict'). */
  readonly updateRef: Array<'ok' | 'conflict'>;
  readonly networkFailure?: boolean;
}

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

function httpError(status: number): Error & { status: number } {
  const err = new Error(`GitHub API ${status}`) as Error & { status: number };
  err.status = status;
  return err;
}

function fileFixture(content: string, sha: string): Record<string, unknown> {
  const bytes = Buffer.from(content, 'utf8');
  return {
    type: 'file',
    sha,
    size: bytes.length,
    encoding: 'base64',
    content: bytes.toString('base64'),
  };
}

interface Harness {
  readonly server: Server;
  readonly base: string;
  readonly fetchImpl: ReturnType<typeof vi.fn>;
  readonly dir: string;
  readonly factoryTokens: string[];
  readonly gitCalls: {
    getContent: string[];
    getRef: number;
    createTree: number;
    createCommit: number;
    updateRef: number;
  };
  setFixture: (f: RenameFixture) => void;
}

let fixture: RenameFixture = {
  source: { kind: 'file', sha: SHA_SRC },
  dest: { kind: 'missing' },
  refShas: [HEAD_COMMIT],
  treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
  updateRef: ['ok'],
};

function defaultFixture(): RenameFixture {
  return {
    source: { kind: 'file', sha: SHA_SRC },
    dest: { kind: 'missing' },
    refShas: [HEAD_COMMIT],
    treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
    updateRef: ['ok'],
  };
}

async function createHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gitdatnote-rename-ep-'));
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
  const gitCalls = {
    getContent: [] as string[],
    getRef: 0,
    createTree: 0,
    createCommit: 0,
    updateRef: 0,
  };
  let current: RenameFixture = fixture;

  const contentClientFactory = (accessToken: string): ContentClient => {
    factoryTokens.push(accessToken);
    return {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main' } }),
          getContent: async (params: { path: string }) => {
            if (current.networkFailure) throw new TypeError('fetch failed');
            gitCalls.getContent.push(params.path);
            const isSource = params.path.endsWith('old.md');
            const entry = isSource ? current.source : current.dest;
            if (entry.kind === 'missing') throw httpError(404);
            return {
              data: fileFixture('article body', entry.sha as string),
            };
          },
          createOrUpdateFileContents: async () => {
            throw httpError(500);
          },
        },
        git: {
          getCommit: async (params: { commit_sha: string }) => {
            const tree = current.treeForCommit[params.commit_sha];
            if (tree === undefined) throw httpError(404);
            return { data: { tree: { sha: tree } } };
          },
          getRef: async () => {
            const sha = current.refShas[gitCalls.getRef];
            if (sha === undefined) throw httpError(404);
            gitCalls.getRef += 1;
            return { data: { object: { sha } } };
          },
          createTree: async () => {
            gitCalls.createTree += 1;
            return { data: { sha: 'b2'.repeat(20) } };
          },
          createCommit: async () => {
            gitCalls.createCommit += 1;
            return { data: { sha: 'f3'.repeat(20) } };
          },
          updateRef: async () => {
            const outcome = current.updateRef[gitCalls.updateRef] ?? 'ok';
            gitCalls.updateRef += 1;
            if (outcome === 'conflict') throw httpError(409);
            return { data: {} };
          },
        },
      },
    };
  };

  const server = createApp({ env, fetchImpl, now, contentClientFactory });
  const port = await listen(server);
  mockGithub({ fetchImpl });
  const harness: Harness = {
    server,
    base: `http://127.0.0.1:${port}`,
    fetchImpl,
    dir,
    factoryTokens,
    gitCalls,
    setFixture: (f: RenameFixture): void => {
      current = f;
      fixture = f;
    },
  };
  return harness;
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
      return ghJson(200, { total_count: 2, repositories: [REPO_WRITE, REPO_READ] });
    }
    return ghJson(404, { message: 'Not Found' });
  });
}

/** Three-step sign-in -> `gitdatnote_session` cookie. */
async function completeSignin(h: Harness): Promise<string> {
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
  const cb = await fetch(
    `${h.base}/api/auth/github/callback?code=${AUTH_CODE}&state=${encodeURIComponent(state ?? '')}`,
    { headers: { cookie: pendingCookie as string }, redirect: 'manual' },
  );
  expect(cb.status).toBe(302);
  const sessionCookie = cb.headers
    .getSetCookie()
    .find((c) => c.startsWith('gitdatnote_session='));
  expect(sessionCookie).toBeTypeOf('string');
  return sessionCookie as string;
}

async function csrfTokenFor(h: Harness, sessionCookie: string): Promise<string> {
  const res = await fetch(h.base + '/api/session', {
    headers: { cookie: sessionCookie },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.csrfToken).toBeTypeOf('string');
  return body.csrfToken as string;
}

interface RenameResult {
  status: number;
  json: Record<string, unknown>;
  code: string | undefined;
}

// The app's client always sends the observed content-root configuration
// revision (0 for a repository with no saved override — the built-in
// default). The rename helper emulates the client, so it stamps the field
// into object payloads that do not already carry it; non-object payloads
// are passed through untouched so malformed-body tests keep exercising
// the handler's own validation.
function withContentRootRevision(body: unknown): unknown {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    if (!('contentRootRevision' in obj)) {
      return { ...obj, contentRootRevision: 0 };
    }
  }
  return body;
}

async function rename(
  h: Harness,
  repo: string,
  body: unknown,
  opts: { cookie?: string; csrf?: string } = {},
): Promise<RenameResult> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  if (opts.csrf !== undefined) headers['X-CSRF-Token'] = opts.csrf;
  const res = await fetch(`${h.base}/api/repos/octo-tester/${repo}/content/rename`, {
    method: 'POST',
    headers,
    body: JSON.stringify(withContentRootRevision(body)),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  const error = json.error as Record<string, unknown> | undefined;
  // The standard envelope wraps the detail in `error`; the centralized CSRF
  // gate sends the detail flat. Read the code from either shape.
  const code = (error?.code ?? json.code) as string | undefined;
  return { status: res.status, json, code };
}

let harness: Harness | null = null;

beforeEach(async () => {
  fixture = defaultFixture();
  harness = await createHarness();
});

afterEach(() => {
  if (harness !== null) {
    harness.server.close();
    harness.server.closeAllConnections();
    rmSync(harness.dir, { recursive: true, force: true });
    harness = null;
  }
});

describe('Task 4.7 rename endpoint', () => {
  it('renames atomically and returns the new path + source blob SHA', async () => {
    const h = harness as Harness;
    h.setFixture({
      source: { kind: 'file', sha: SHA_SRC },
      dest: { kind: 'missing' },
      refShas: [HEAD_COMMIT],
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(h, 'notes', {
      fromPath: 'old.md',
      toPath: 'new.md',
      expectedSha: SHA_SRC,
    }, { cookie, csrf });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ path: 'new.md', sha: SHA_SRC });
    // Exactly one atomic commit+ref update (no two-write fallback).
    expect(h.gitCalls.createTree).toBe(1);
    expect(h.gitCalls.createCommit).toBe(1);
    expect(h.gitCalls.updateRef).toBe(1);
    // The client is built from the authorized (non-refreshed) credential.
    expect(h.factoryTokens).toContain(ACCESS_TOKEN);
  });

  it('rejects a malformed body with 422 PATH_INVALID before any rename', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    // Missing expectedSha.
    const res = await rename(h, 'notes', { fromPath: 'old.md', toPath: 'new.md' }, { cookie, csrf });
    expect(res.status).toBe(422);
    expect(res.code).toBe('PATH_INVALID');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('rejects a traversal path with 422 PATH_INVALID', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: '../secret.md', toPath: 'new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(422);
    expect(res.code).toBe('PATH_INVALID');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('rejects a missing CSRF token with 403 CSRF_INVALID', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const res = await rename(
      h, 'notes',
      { fromPath: 'old.md', toPath: 'new.md', expectedSha: SHA_SRC },
      { cookie },
    );
    expect(res.status).toBe(403);
    expect(res.code).toBe('CSRF_INVALID');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('denies a read-only repository with 403 before the rename', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'docs',
      { fromPath: 'old.md', toPath: 'new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(403);
    expect(res.code).toBe('REPO_NOT_ALLOWED');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('returns 409 SHA_CONFLICT with currentSha when the source changed', async () => {
    const h = harness as Harness;
    h.setFixture({
      source: { kind: 'file', sha: SHA_OTHER },
      dest: { kind: 'missing' },
      refShas: [HEAD_COMMIT],
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: 'old.md', toPath: 'new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(409);
    expect(res.code).toBe('SHA_CONFLICT');
    const error = res.json.error as Record<string, unknown>;
    expect(error.currentSha).toBe(SHA_OTHER);
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('returns 409 FILE_EXISTS when the destination already exists', async () => {
    const h = harness as Harness;
    h.setFixture({
      source: { kind: 'file', sha: SHA_SRC },
      dest: { kind: 'file', sha: SHA_DEST },
      refShas: [HEAD_COMMIT],
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: 'old.md', toPath: 'new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(409);
    expect(res.code).toBe('FILE_EXISTS');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('rejects a directory move with 422 PATH_INVALID before any Git write', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: 'a/old.md', toPath: 'b/new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(422);
    expect(res.code).toBe('PATH_INVALID');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('rejects an extension change with 422 PATH_INVALID before any Git write', async () => {
    const h = harness as Harness;
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: 'old.md', toPath: 'new.txt', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(422);
    expect(res.code).toBe('PATH_INVALID');
    expect(h.gitCalls.createCommit).toBe(0);
  });

  it('renames within a nested directory and returns the new path + SHA', async () => {
    const h = harness as Harness;
    h.setFixture({
      source: { kind: 'file', sha: SHA_SRC },
      dest: { kind: 'missing' },
      refShas: [HEAD_COMMIT],
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const cookie = await completeSignin(h);
    const csrf = await csrfTokenFor(h, cookie);
    const res = await rename(
      h, 'notes',
      { fromPath: '2026/old.md', toPath: '2026/new.md', expectedSha: SHA_SRC },
      { cookie, csrf },
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ path: '2026/new.md', sha: SHA_SRC });
    expect(h.gitCalls.createCommit).toBe(1);
    expect(h.gitCalls.updateRef).toBe(1);
  });
});
