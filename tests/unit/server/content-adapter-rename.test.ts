/**
 * Task 4.7 — atomic rename adapter tests.
 *
 * All GitHub behavior is mocked (no real API calls). The adapter performs the
 * move with the git data API: it captures the live branch tip FIRST, pins BOTH
 * source and destination reads to that immutable commit, builds a single tree
 * that adds the destination (pointing at the source blob — bytes unchanged)
 * and deletes the source with `sha: null`, commits it, and moves the ref
 * non-force. A 409 on the ref update triggers exactly one re-capture +
 * revalidation (both reads re-pinned to the new tip) + retry.
 *
 * The mock models GitHub per-commit (each read returns the state of the
 * commit it is pinned to) and VALIDATES the real GitHub tree contract:
 * `base_tree` must be a 40-hex tree sha; a deletion entry must be exactly
 * `{ path, sha: null }` (no mode/type); an add entry must be a 40-hex blob
 * with `mode: '100644'` and `type: 'blob'`.
 */

import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import { createContentAdapter } from '../../../src/server/content/index.js';
import {
  ContentAdapterError,
  type ContentClient,
} from '../../../src/server/content/types.js';

const OWNER = 'octo-cat';
const REPO = 'notebook';
const CONTENT_ROOT = 'src/posts';
const SRC_REL = 'post-a.md';
const DEST_REL = 'post-b.md';
const SRC_REPO = `${CONTENT_ROOT}/${SRC_REL}`;
const DEST_REPO = `${CONTENT_ROOT}/${DEST_REL}`;

const SHA_SRC = '0123456789abcdef0123456789abcdef01234567';
const SHA_OTHER = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_DEST = '9999999999999999999999999999999999999999';
const HEAD_COMMIT = 'c'.repeat(40);
const NEW_HEAD_COMMIT = 'd'.repeat(40);
const HEAD_TREE = 'e'.repeat(40);
const NEW_HEAD_TREE = 'a1'.repeat(20);
const NEW_TREE = 'b2'.repeat(20);
const NEW_COMMIT = 'f3'.repeat(20);

function httpError(status: number) {
  return Object.assign(new Error('upstream error text'), {
    status,
    response: { headers: {} },
  });
}

function fileResponse(sha: string) {
  return {
    data: {
      type: 'file',
      name: 'post.md',
      sha,
      size: 4,
      encoding: 'base64',
      content: Buffer.from('# hi', 'utf8').toString('base64'),
    },
  };
}

type Entry = { kind: 'file'; sha: string } | 'missing';

/** The file state a commit exposes for the source and destination paths. */
interface Snapshot {
  source: Entry;
  dest: Entry;
}

interface TreeEntry {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string | null;
  content?: string;
}

interface Opts {
  /** Ordered branch tips: `getRef` returns these in sequence (one per capture). */
  tips: string[];
  /** Per-commit file state — reads return the state of the commit they are pinned to. */
  snapshots: Record<string, Snapshot>;
  /** commit sha -> the tree id `getCommit` reports for that commit. */
  treeForCommit: Record<string, string>;
  /** Ordered `updateRef` outcomes: 'conflict' 409s, 'ok' succeeds. */
  updateRef: Array<'ok' | 'conflict'>;
}

interface Calls {
  /** Ordered log of data-API calls (used to assert tip-capture precedes reads). */
  order: string[];
  /** Each read with the commit (`ref`) it was pinned to. */
  getContent: Array<{ path: string; ref?: string }>;
  getRef: number;
  createTree: Array<{ base_tree: string; tree: TreeEntry[] }>;
  createCommit: Array<{ tree: string; parents: string[]; message: string }>;
  updateRef: Array<{ sha: string; force: boolean }>;
}

/**
 * Enforce the real GitHub tree contract. A rename's tree must be built on a
 * valid base tree, where a deletion entry is exactly `{ path, sha: null }` and
 * every add entry is a 40-hex blob with `mode: '100644'` and `type: 'blob'`.
 * A malformed tree is rejected loudly (so a regression fails the test instead
 * of corrupting the repository tree).
 */
function assertTreeContract(baseTree: string, tree: TreeEntry[]): void {
  if (typeof baseTree !== 'string' || !/^[0-9a-f]{40}$/.test(baseTree)) {
    throw new Error(
      `createTree base_tree must be a 40-hex tree sha, got ${JSON.stringify(baseTree)}`,
    );
  }
  if (!Array.isArray(tree)) {
    throw new Error('createTree tree must be an array');
  }
  for (const entry of tree) {
    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      throw new Error('each tree entry must carry a non-empty path');
    }
    if (entry.sha === null) {
      if (entry.mode !== undefined || entry.type !== undefined) {
        throw new Error(
          `deletion entry for "${entry.path}" must be exactly { path, sha: null }, got ${JSON.stringify(entry)}`,
        );
      }
    } else if (entry.sha === undefined) {
      throw new Error(
        `tree entry for "${entry.path}" must carry a blob sha or sha: null (deletion)`,
      );
    } else if (
      entry.mode !== '100644' ||
      entry.type !== 'blob' ||
      typeof entry.sha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(entry.sha)
    ) {
      throw new Error(
        `tree entry for "${entry.path}" must be { path, mode: '100644', type: 'blob', sha: <40-hex> }, got ${JSON.stringify(entry)}`,
      );
    }
  }
}

function makeClient(opts: Opts) {
  const calls: Calls = {
    order: [],
    getContent: [],
    getRef: 0,
    createTree: [],
    createCommit: [],
    updateRef: [],
  };
  let tipIndex = 0;
  const client: ContentClient = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main' } }),
        getContent: async (params) => {
          calls.order.push('getContent');
          calls.getContent.push({ path: params.path, ref: params.ref });
          // Reads must be pinned to a captured tip commit; return that
          // commit's snapshot (the state of the commit the read targets).
          const snap =
            typeof params.ref === 'string' ? opts.snapshots[params.ref] : undefined;
          if (!snap) throw httpError(404);
          const entry = params.path === SRC_REPO ? snap.source : snap.dest;
          if (entry === 'missing') throw httpError(404);
          return fileResponse(entry.sha);
        },
        // Not used by rename; present to satisfy the ContentReposApi surface.
        createOrUpdateFileContents: async () => {
          throw httpError(500);
        },
      },
      git: {
        getRef: async () => {
          calls.order.push('getRef');
          calls.getRef += 1;
          const sha = opts.tips[Math.min(tipIndex, opts.tips.length - 1)];
          tipIndex += 1;
          return { data: { object: { sha } } };
        },
        getCommit: async (params) => {
          calls.order.push('getCommit');
          const treeSha = opts.treeForCommit[params.commit_sha];
          if (treeSha === undefined) throw httpError(404);
          return { data: { sha: params.commit_sha, tree: { sha: treeSha } } };
        },
        createTree: async (params) => {
          calls.order.push('createTree');
          // Validate the real GitHub tree contract before accepting the tree.
          assertTreeContract(params.base_tree, params.tree);
          calls.createTree.push({ base_tree: params.base_tree, tree: params.tree });
          return { data: { sha: NEW_TREE, tree: params.tree } };
        },
        createCommit: async (params) => {
          calls.order.push('createCommit');
          calls.createCommit.push({
            tree: params.tree,
            parents: params.parents,
            message: params.message,
          });
          return { data: { sha: NEW_COMMIT, tree: { sha: NEW_TREE } } };
        },
        updateRef: async (params) => {
          calls.order.push('updateRef');
          const outcome = opts.updateRef[calls.updateRef.length] ?? 'ok';
          calls.updateRef.push({ sha: params.sha, force: params.force });
          if (outcome === 'conflict') throw httpError(409);
          return { data: { ref: 'heads/main', object: { sha: params.sha } } };
        },
      },
    },
  };
  return { client, calls };
}

const adapter = (client: ContentClient) =>
  createContentAdapter({ client, contentRoot: CONTENT_ROOT });

async function expectError(
  p: Promise<unknown>,
  code: string,
): Promise<ContentAdapterError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ContentAdapterError);
    expect((err as ContentAdapterError).detail).toMatchObject({ code });
    return err as ContentAdapterError;
  }
  throw new Error(`expected ${code} but the operation resolved`);
}

describe('Task 4.7 adapter.renameContent (atomic move)', () => {
  it('succeeds: captures the tip first, pins both reads to it, and one tree adds the destination (same blob) and deletes the source with sha:null', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const result = await adapter(client).renameContent(
      OWNER,
      REPO,
      SRC_REL,
      DEST_REL,
      SHA_SRC,
    );
    // The destination adopts the source blob (bytes unchanged); the source is
    // deleted in the same commit.
    expect(result).toEqual({ path: DEST_REL, sha: SHA_SRC });

    // The branch tip is captured BEFORE either path is read.
    const firstGetRef = calls.order.indexOf('getRef');
    const firstGetContent = calls.order.indexOf('getContent');
    expect(firstGetRef).toBeGreaterThanOrEqual(0);
    expect(firstGetRef).toBeLessThan(firstGetContent);

    // BOTH reads are pinned to the captured (immutable) tip commit.
    expect(calls.getContent[0]).toEqual({ path: SRC_REPO, ref: HEAD_COMMIT });
    expect(calls.getContent[1]).toEqual({ path: DEST_REPO, ref: HEAD_COMMIT });

    // One atomic tree, built on the tip's tree.
    expect(calls.createTree).toHaveLength(1);
    expect(calls.createTree[0].base_tree).toBe(HEAD_TREE);
    // The real GitHub tree contract: destination added at the source blob;
    // source deleted with sha:null (no mode/type on a deletion entry).
    expect(calls.createTree[0].tree).toEqual([
      { path: DEST_REPO, mode: '100644', type: 'blob', sha: SHA_SRC },
      { path: SRC_REPO, sha: null },
    ]);
    expect(calls.createCommit).toHaveLength(1);
    expect(calls.createCommit[0]).toEqual({
      tree: NEW_TREE,
      parents: [HEAD_COMMIT],
      message: 'Rename post-a.md to post-b.md',
    });
    expect(calls.updateRef).toHaveLength(1);
    expect(calls.updateRef[0]).toEqual({ sha: NEW_COMMIT, force: false });
    // The move is one commit + one non-force ref update; no second write.
    expect(calls.getRef).toBe(1);
  });

  it('enforces the GitHub tree contract: a deletion entry must be exactly { path, sha: null }', async () => {
    const { client } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    // A deletion that keeps a blob mode/type would corrupt the tree; the
    // adapter (and the mock's contract check) must reject it.
    await expect(
      client.rest.git!.createTree({
        owner: OWNER,
        repo: REPO,
        base_tree: HEAD_TREE,
        tree: [{ path: SRC_REPO, mode: '100644', type: 'blob', sha: SHA_SRC }],
      }),
    ).resolves.toBeDefined(); // a blob add IS valid
    await expect(
      client.rest.git!.createTree({
        owner: OWNER,
        repo: REPO,
        base_tree: HEAD_TREE,
        tree: [{ path: SRC_REPO, mode: '100644', type: 'blob', sha: '' }],
      }),
    ).rejects.toThrow(/must be \{ path, mode: '100644', type: 'blob', sha: <40-hex> \}/);
    // A deletion carrying mode/type is rejected.
    await expect(
      client.rest.git!.createTree({
        owner: OWNER,
        repo: REPO,
        base_tree: HEAD_TREE,
        tree: [{ path: SRC_REPO, sha: null, mode: '100644', type: 'blob' }],
      }),
    ).rejects.toThrow(/deletion entry .* must be exactly \{ path, sha: null \}/);
  });

  it('enforces the GitHub tree contract: base_tree must be a 40-hex tree sha', async () => {
    const { client } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    await expect(
      client.rest.git!.createTree({
        owner: OWNER,
        repo: REPO,
        base_tree: '',
        tree: [{ path: DEST_REPO, mode: '100644', type: 'blob', sha: SHA_SRC }],
      }),
    ).rejects.toThrow(/base_tree must be a 40-hex tree sha/);
  });

  it('rejects a stale source SHA before any write (with currentSha)', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_OTHER }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    const err = await expectError(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
      'SHA_CONFLICT',
    );
    expect(err.detail).toMatchObject({ currentSha: SHA_OTHER });
    // No tree/commit/ref work was attempted.
    expect(calls.createTree).toHaveLength(0);
    expect(calls.createCommit).toHaveLength(0);
    expect(calls.updateRef).toHaveLength(0);
  });

  it('rejects an existing destination before any write (FILE_EXISTS)', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: {
          source: { kind: 'file', sha: SHA_SRC },
          dest: { kind: 'file', sha: SHA_DEST },
        },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    await expectError(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
      'FILE_EXISTS',
    );
    expect(calls.createTree).toHaveLength(0);
    expect(calls.createCommit).toHaveLength(0);
    expect(calls.updateRef).toHaveLength(0);
  });

  it('rejects a missing source (FILE_NOT_FOUND) without writing', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: 'missing', dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    await expectError(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
      'FILE_NOT_FOUND',
    );
    expect(calls.createTree).toHaveLength(0);
    expect(calls.updateRef).toHaveLength(0);
  });

  it('retries once on a 409 ref conflict, re-pins both reads to the new tip, and rebuilds against it', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT, NEW_HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
        [NEW_HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE, [NEW_HEAD_COMMIT]: NEW_HEAD_TREE },
      updateRef: ['conflict', 'ok'],
    });
    const result = await adapter(client).renameContent(
      OWNER,
      REPO,
      SRC_REL,
      DEST_REL,
      SHA_SRC,
    );
    expect(result).toEqual({ path: DEST_REL, sha: SHA_SRC });
    // Two attempts: the first against HEAD_TREE, the retry against the new
    // tip's tree; both ref updates are non-force.
    expect(calls.createTree).toHaveLength(2);
    expect(calls.createTree[0].base_tree).toBe(HEAD_TREE);
    expect(calls.createTree[1].base_tree).toBe(NEW_HEAD_TREE);
    expect(calls.createCommit[1].parents).toEqual([NEW_HEAD_COMMIT]);
    expect(calls.updateRef).toHaveLength(2);
    expect(calls.updateRef[0].force).toBe(false);
    expect(calls.updateRef[1].force).toBe(false);
    // The branch was re-captured (getRef) before the retry's reads.
    expect(calls.getRef).toBe(2);
    // The retry re-pinned BOTH reads to the NEW immutable tip.
    expect(calls.getContent[0]).toEqual({ path: SRC_REPO, ref: HEAD_COMMIT });
    expect(calls.getContent[1]).toEqual({ path: DEST_REPO, ref: HEAD_COMMIT });
    expect(calls.getContent[2]).toEqual({ path: SRC_REPO, ref: NEW_HEAD_COMMIT });
    expect(calls.getContent[3]).toEqual({ path: DEST_REPO, ref: NEW_HEAD_COMMIT });
  });

  it('changes between validation and ref update: the source moved at the new tip, so the retry reports SHA_CONFLICT', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT, NEW_HEAD_COMMIT],
      snapshots: {
        // Valid at the first tip; the source blob moves before the first ref
        // update lands, so at the re-captured tip the expected SHA is stale.
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
        [NEW_HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_OTHER }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE, [NEW_HEAD_COMMIT]: NEW_HEAD_TREE },
      updateRef: ['conflict'],
    });
    const err = await expectError(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
      'SHA_CONFLICT',
    );
    expect(err.detail).toMatchObject({ currentSha: SHA_OTHER });
    // Only the first attempt built a tree; the retry re-pinned to the new tip,
    // found the source moved, and aborted before a second write.
    expect(calls.createTree).toHaveLength(1);
    expect(calls.updateRef).toHaveLength(1);
    expect(calls.getRef).toBe(2);
    expect(calls.getContent[2]).toEqual({ path: SRC_REPO, ref: NEW_HEAD_COMMIT });
  });

  it('is bounded: a second 409 propagates instead of retrying again', async () => {
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT, NEW_HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
        [NEW_HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE, [NEW_HEAD_COMMIT]: NEW_HEAD_TREE },
      updateRef: ['conflict', 'conflict'],
    });
    // Both ref updates 409; the adapter retries once, then propagates the
    // upstream error (no third attempt, no force update, no overwrite).
    await expect(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
    ).rejects.toBeDefined();
    expect(calls.createTree).toHaveLength(2);
    expect(calls.updateRef).toHaveLength(2);
    expect(calls.updateRef.every((u) => u.force === false)).toBe(true);
  });

  it('never falls back to a two-write move when the git data API is absent', async () => {
    // A client with only the Contents API (no git data API) cannot make an
    // atomic move; the adapter fails safely rather than create+delete.
    const { client, calls } = makeClient({
      tips: [HEAD_COMMIT],
      snapshots: {
        [HEAD_COMMIT]: { source: { kind: 'file', sha: SHA_SRC }, dest: 'missing' },
      },
      treeForCommit: { [HEAD_COMMIT]: HEAD_TREE },
      updateRef: ['ok'],
    });
    // Remove the git data API surface.
    (client.rest as { git?: unknown }).git = undefined;
    await expectError(
      adapter(client).renameContent(OWNER, REPO, SRC_REL, DEST_REL, SHA_SRC),
      'INTERNAL_ERROR',
    );
    expect(calls.createTree).toHaveLength(0);
    expect(calls.updateRef).toHaveLength(0);
  });
});
