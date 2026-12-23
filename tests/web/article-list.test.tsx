// @vitest-environment happy-dom
/**
 * Article list component tests (design-gitdatnote-ui task 3.1, extended by
 * tasks 3.2 and 3.3):
 *
 * - one semantic row per article with the design §5.2 fields: small icon,
 *   front-matter title, description or safe plain-text excerpt, textual
 *   Draft/Published badge, and an Article date sourced only from front matter;
 * - sorting defaults to newest Article date (missing dates sort last) and the
 *   sort control switches honestly;
 * - client-side status filters (All / Drafts / Published) and a labeled
 *   search field (task 3.2) apply over the already-loaded rows — combining
 *   correctly, making no additional content requests, with distinct
 *   empty / no-match / empty-repository states and safe (text) rendering of
 *   the query;
 * - the per-row ⋯ affordance (task 3.3) is a keyboard-operable menu
 *   containing Edit only (no Delete), enabled whenever a readable
 *   repository is selected (editing is a read, so it needs no CSRF
 *   token); Edit hands the real file content plus the server-returned
 *   blob SHA to the editor;
 * - the prominent New Article control (task 3.3) is disabled, with an
 *   accessible reason, unless the session is connected with write
 *   access AND carries a usable CSRF token; a 409 FILE_EXISTS is a
 *   field error next to the title input that retains the entered
 *   values, and no create request is issued without a token;
 * - the list stays tied to the selected repository: no live content requests
 *   in sample preview or while disconnected, no stale rows after a
 *   repository switch, and session loss clears the loaded list;
 * - a failed file read or invalid front matter is an honest error, never a
 *   partial list presented as complete;
 * - no horizontal overflow at 320/768/1024/1280 px (unit-level layout check);
 * - each row's primary action is a real, visibly focusable button that opens
 *   the article through the task 3.3 Edit read + SHA handoff (enabled for
 *   read-only repositories), the ⋯ menu stays a separate sibling control,
 *   Tab/Enter/Space/ArrowUp/ArrowDown work over the currently visible rows
 *   with deliberate boundaries, and "Back to articles" restores focus to the
 *   originating row (or a sensible Articles control) after a re-list
 *   (task 3.5);
 *
 * All API data is mocked/local — no network, no SecondBrain.
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/web/api";
import type { ApiClient, SessionOutcome } from "../../src/web/api";
import { contentRootChangedDetail } from "../../src/shared/errors";
import { formatArticleDate } from "../../src/web/articles";
import type {
  ContentResult,
  ErrorDetail,
  Repository,
} from "../../shared/types";
import { buildFrontMatter } from "../../src/shared/frontMatter";
import { generateSlug } from "../../src/shared/slug";
import { App } from "../../src/web/App";
import { ThemeProvider } from "../../src/web/theme/theme-provider";
import {
  ArticleEditorForTest,
  decideRenameAdoption,
} from "../../src/web/components/ArticleList";
import { flush, mount, rerender } from "./test-utils";

const CONNECTED: SessionOutcome = {
  state: {
    connected: true,
    user: { login: "octo-tester", name: "Octo Tester" },
  },
};

/** Usable 64-hex CSRF token carried by CONNECTED_WITH_TOKEN (task 3.3). */
const TEST_CSRF =
  "9f2c4e7a1b83d05f6c1e4a9b2d7f03c8e5a61b4d90f3c7a2e8b5d1f40c6a9320";

/** Connected session carrying a usable CSRF token (task 3.3). */
const CONNECTED_WITH_TOKEN: SessionOutcome = {
  state: {
    connected: true,
    user: { login: "octo-tester", name: "Octo Tester" },
    csrfToken: TEST_CSRF,
  },
};

const DISCONNECTED: SessionOutcome = { state: { connected: false } };

const BLOG: Repository = {
  owner: "octo",
  name: "blog",
  contentRoot: "",
  canRead: true,
  canWrite: true,
  private: false,
};

const JOURNAL: Repository = {
  owner: "octo",
  name: "journal",
  contentRoot: "",
  canRead: true,
  canWrite: true,
  private: false,
};

/** Fixture content roots: `owner/name/relative-path` -> markdown. */
const BLOG_FILES: Record<string, string> = {
  "octo/blog/alpha.md": `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text for excerpt.
`,
  "octo/blog/beta.md": `---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta body with **bold** and a [link](https://example.com/a) plus ![image](https://example.com/i.png) text.
`,
  "octo/blog/gamma.md": `---
title: "Gamma: No Date"
---
Gamma body without a front-matter date.
`,
  "octo/blog/no-title.md": `---
---
Body of a post with no front-matter title.
`,
};

const JOURNAL_FILES: Record<string, string> = {
  "octo/journal/one.md": `---
title: "Journal One"
date: 2026-03-01
draft: true
---
Journal one body.
`,
};

interface ContentClientOptions {
  repos: Repository[];
  files: Record<string, string>;
  /** Serve a connected session that carries a usable CSRF token. */
  sessionWithToken?: boolean;
  /** createContent succeeds with this result (default: path + "sha-created"). */
  createResult?: { path: string; sha: string };
  /** createContent rejects with this detail. */
  createReject?: ErrorDetail;
  /** createContent never settles until resolveCreate() is called. */
  deferCreate?: boolean;
  /** Fixture key (`owner/name/relative-path`) that rejects on read. */
  failFile?: string;
  /** Fixture key whose read rejects with a 401 UNAUTHORIZED (session-gone). */
  unauthorizedFile?: string;
  /** Second-and-later file reads of this fixture key reject with this detail. */
  readRejectFor?: string;
  readRejectDetail?: ErrorDetail;
  /** Second-and-later file reads of this fixture key resolve as a directory. */
  readAsDirectoryFor?: string;
  /** Second-and-later file reads of this fixture key never settle. */
  deferReadFor?: string;
  /**
   * Per-read SHAs for a fixture key, 1-indexed by read order; falls back
   * to "sha-x". Lets a test prove which read's SHA the editor adopted.
   */
  readShasFor?: Record<string, string[]>;
  /** Fixture key whose root listing never settles (manual resolution). */
  deferListingFor?: string;
  /** Task 4.3: updateContent resolves with this result (default: path + "sha-updated"). */
  updateResult?: { path: string; sha: string };
  /** Task 4.3: updateContent rejects with this detail. */
  updateReject?: ErrorDetail;
  /** Task 4.3: updateContent never settles until resolveUpdate() is called. */
  deferUpdate?: boolean;
  /** Task 4.7: renameContent resolves with this result (default: toPath + "sha-renamed"). */
  renameResult?: { path: string; sha: string };
  /** Task 4.7: renameContent rejects with this detail. */
  renameReject?: ErrorDetail;
  /** Task 4.7: renameContent never settles until resolveRename()/rejectRename() is called. */
  deferRename?: boolean;
}

interface CreateCall {
  owner: string;
  repo: string;
  path: string;
  content: string;
  csrfToken: string;
  message?: string;
}

interface UpdateCall {
  owner: string;
  repo: string;
  path: string;
  content: string;
  expectedSha: string;
  csrfToken: string;
  message?: string;
}

interface RenameCall {
  owner: string;
  repo: string;
  fromPath: string;
  toPath: string;
  expectedSha: string;
  csrfToken: string;
  message?: string;
}

interface ContentClient {
  client: ApiClient;
  calls: Array<{ owner: string; repo: string; path: string }>;
  createCalls: CreateCall[];
  updateCalls: UpdateCall[];
  renameCalls: RenameCall[];
  resolveDeferredListing: (key: string) => void;
  /** Reject the deferred root listing with an optional error detail. */
  rejectDeferredListing: (key: string, detail?: ErrorDetail) => void;
  resolveCreate: () => void;
  /** Reject the deferred create with an optional error detail. */
  rejectCreate: (detail?: ErrorDetail) => void;
  /** Resolve the deferred update with an explicit result. */
  resolveUpdate: (value: { path: string; sha: string }) => void;
  /** Reject the deferred update with an optional error detail. */
  rejectUpdate: (detail?: ErrorDetail) => void;
  /** Task 4.7: resolve the deferred rename with an explicit result. */
  resolveRename: (value: { path: string; sha: string }) => void;
  /** Task 4.7: reject the deferred rename with an optional error detail. */
  rejectRename: (detail?: ErrorDetail) => void;
  resolveDeferredRead: (key: string) => void;
}

function makeContentClient(options: ContentClientOptions): ContentClient {
  const calls: Array<{ owner: string; repo: string; path: string }> = [];
  const createCalls: CreateCall[] = [];
  const updateCalls: UpdateCall[] = [];
  const deferredResolvers = new Map<
    string,
    { resolve: (value: ContentResult) => void; reject: (error: Error) => void }
  >();
  const deferredReadResolvers = new Map<
    string,
    Array<(value: ContentResult) => void>
  >();
  const readCounts = new Map<string, number>();
  let createResolve: ((value: { path: string; sha: string }) => void) | null =
    null;
  let createReject: ((error: Error) => void) | null = null;
  let updateResolve: ((value: { path: string; sha: string }) => void) | null =
    null;
  let updateRejectFn: ((error: Error) => void) | null = null;
  const renameCalls: RenameCall[] = [];
  let renameResolve: ((value: { path: string; sha: string }) => void) | null =
    null;
  let renameRejectFn: ((error: Error) => void) | null = null;

  const client = {
    getSession: () =>
      Promise.resolve(
        options.sessionWithToken ? CONNECTED_WITH_TOKEN : CONNECTED,
      ),
    listRepositories: () => Promise.resolve(options.repos),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
    readContent(owner: string, repo: string, path: string): Promise<ContentResult> {
      calls.push({ owner, repo, path });
      const base = `${owner}/${repo}`;
      const key = path === "" ? `${base}/<root>` : `${base}/${path}`;
      if (path === "" && options.deferListingFor === key) {
        return new Promise<ContentResult>((resolve, reject) => {
          deferredResolvers.set(key, { resolve, reject });
        });
      }
      if (options.failFile === key) {
        return Promise.reject(
          new ApiError({
            code: "GITHUB_UNAVAILABLE",
            message: "GitHub is temporarily unavailable.",
            retryable: true,
            status: 502,
          }),
        );
      }
      if (options.unauthorizedFile === key) {
        // Session-gone: a 401 UNAUTHORIZED must stay on the authentication
        // error path (repository-wide), never a per-file warning.
        return Promise.reject(
          new ApiError({
            code: "UNAUTHORIZED",
            message: "Your session is no longer valid. Please sign in again.",
            retryable: false,
            status: 401,
          }),
        );
      }

      // Task 3.3: a second read of the same file may reject, resolve as
      // a directory, or settle late (stale-response coverage for Edit).
      const readCount = (readCounts.get(key) ?? 0) + 1;
      readCounts.set(key, readCount);
      if (
        options.readRejectFor === key &&
        options.readRejectDetail !== undefined &&
        readCount > 1
      ) {
        return Promise.reject(new ApiError(options.readRejectDetail));
      }
      if (options.readAsDirectoryFor === key && readCount > 1) {
        return Promise.resolve({ type: "directory", path, children: [] });
      }
      if (options.deferReadFor === key && readCount > 1) {
        return new Promise<ContentResult>((resolve) => {
          const pending = deferredReadResolvers.get(key) ?? [];
          pending.push(resolve);
          deferredReadResolvers.set(key, pending);
        });
      }
      if (path === "") {
        const children = Object.keys(options.files)
          .filter((k) => k.startsWith(`${base}/`) && k.length > base.length + 1)
          .map((k) => k.slice(base.length + 1))
          .map((name) => ({ name, type: "file" as const, sha: "sha-x", size: 1 }));
        return Promise.resolve({ type: "directory", path: "", children });
      }
      const content = options.files[key];
      if (content === undefined) {
        return Promise.reject(
          new ApiError({
            code: "FILE_NOT_FOUND",
            message: "File not found.",
            retryable: false,
            status: 404,
          }),
        );
      }
      return Promise.resolve({
        type: "file",
        path,
        content,
        // Per-read SHA sequence: a test can give a later read (e.g. the
        // reload's read) a different SHA than the original read.
        sha: options.readShasFor?.[key]?.[readCount - 1] ?? "sha-x",
        size: content.length,
      });
    },
    createContent(
      owner: string,
      repo: string,
      path: string,
      content: string,
      csrfToken: string,
      message?: string,
    ): Promise<{ path: string; sha: string }> {
      createCalls.push({ owner, repo, path, content, csrfToken, message });
      if (options.createReject !== undefined) {
        return Promise.reject(new ApiError(options.createReject));
      }
      if (options.deferCreate) {
        return new Promise<{ path: string; sha: string }>((resolve, reject) => {
          createResolve = resolve;
          createReject = reject;
        });
      }
      return Promise.resolve(
        options.createResult ?? { path, sha: "sha-created" },
      );
    },
    updateContent(
      owner: string,
      repo: string,
      path: string,
      content: string,
      expectedSha: string,
      csrfToken: string,
      message?: string,
    ): Promise<{ path: string; sha: string }> {
      updateCalls.push({
        owner,
        repo,
        path,
        content,
        expectedSha,
        csrfToken,
        message,
      });
      if (options.updateReject !== undefined) {
        return Promise.reject(new ApiError(options.updateReject));
      }
      if (options.deferUpdate) {
        return new Promise<{ path: string; sha: string }>((resolve, reject) => {
          updateResolve = resolve;
          updateRejectFn = reject;
        });
      }
      return Promise.resolve(
        options.updateResult ?? { path, sha: "sha-updated" },
      );
    },
    renameContent(
      owner: string,
      repo: string,
      fromPath: string,
      toPath: string,
      expectedSha: string,
      csrfToken: string,
      message?: string,
    ): Promise<{ path: string; sha: string }> {
      renameCalls.push({
        owner,
        repo,
        fromPath,
        toPath,
        expectedSha,
        csrfToken,
        message,
      });
      if (options.renameReject !== undefined) {
        return Promise.reject(new ApiError(options.renameReject));
      }
      if (options.deferRename) {
        return new Promise<{ path: string; sha: string }>((resolve, reject) => {
          renameResolve = resolve;
          renameRejectFn = reject;
        });
      }
      return Promise.resolve(
        options.renameResult ?? { path: toPath, sha: "sha-renamed" },
      );
    },
  } as unknown as ApiClient;

  return {
    client,
    calls,
    createCalls,
    updateCalls,
    renameCalls,
    resolveCreate(): void {
      const last = createCalls[createCalls.length - 1];
      const result =
        options.createResult ??
        (last !== undefined
          ? { path: last.path, sha: "sha-created" }
          : undefined);
      if (result !== undefined) createResolve?.(result);
      createResolve = null;
      createReject = null;
    },
    rejectCreate(detail?: ErrorDetail): void {
      const error = new ApiError(
        detail ?? {
          code: "GITHUB_UNAVAILABLE",
          message: "GitHub is temporarily unavailable.",
          retryable: true,
          status: 502,
        },
      );
      createReject?.(error);
      createResolve = null;
      createReject = null;
    },
    resolveUpdate(value: { path: string; sha: string }): void {
      updateResolve?.(value);
      updateResolve = null;
      updateRejectFn = null;
    },
    rejectUpdate(detail?: ErrorDetail): void {
      const error = new ApiError(
        detail ?? {
          code: "GITHUB_UNAVAILABLE",
          message: "GitHub is temporarily unavailable.",
          retryable: true,
          status: 502,
        },
      );
      updateRejectFn?.(error);
      updateResolve = null;
      updateRejectFn = null;
    },
    resolveRename(value: { path: string; sha: string }): void {
      renameResolve?.(value);
      renameResolve = null;
      renameRejectFn = null;
    },
    rejectRename(detail?: ErrorDetail): void {
      const error = new ApiError(
        detail ?? {
          code: "GITHUB_UNAVAILABLE",
          message: "GitHub is temporarily unavailable.",
          retryable: true,
          status: 502,
        },
      );
      renameRejectFn?.(error);
      renameResolve = null;
      renameRejectFn = null;
    },
    resolveDeferredRead(key: string): void {
      const rel = key.slice(key.lastIndexOf("/") + 1);
      const content = options.files[key] ?? "";
      const value: ContentResult = {
        type: "file",
        path: rel,
        content,
        sha: "sha-x",
        size: content.length,
      };
      for (const resolve of deferredReadResolvers.get(key) ?? []) {
        resolve(value);
      }
      deferredReadResolvers.delete(key);
    },
    resolveDeferredListing(key: string): void {
      const entry = deferredResolvers.get(key);
      if (entry === undefined) return;
      deferredResolvers.delete(key);
      const base = key.slice(0, key.indexOf("<root>")); // "owner/name/"
      const children = Object.keys(options.files)
        .filter((k) => k.startsWith(base) && k.length > base.length)
        .map((k) => k.slice(base.length))
        .map((name) => ({ name, type: "file" as const, sha: "sha-x", size: 1 }));
      entry.resolve({ type: "directory", path: "", children });
    },
    rejectDeferredListing(key: string, detail?: ErrorDetail): void {
      const entry = deferredResolvers.get(key);
      if (entry === undefined) return;
      deferredResolvers.delete(key);
      entry.reject(
        new ApiError(
          detail ?? {
            code: "GITHUB_UNAVAILABLE",
            message: "GitHub is temporarily unavailable.",
            retryable: true,
            status: 502,
          },
        ),
      );
    },
  };
}

/**
 * Task 4.7 review finding 1: a stale rename response must leave the pending
 * operation alone when it belongs to a newer rename. The ownership decision is
 * extracted into `decideRenameAdoption` so this race can be exercised directly
 * (the editor's in-flight guard prevents two concurrent renames through the
 * editor UI).
 */
describe("rename adoption ownership (task 4.7 stale-response race)", () => {
  const editor = { path: "alpha.md", instanceId: 10, repoKey: "o/r" };
  const selectedRepo = "o/r";

  it("drops a stale response from an older rename while a newer rename is pending, preserving the newer binding", () => {
    // Rename A (older) started, then rename B (newer) started while A was
    // still in flight. B is the current pending operation.
    const responseA = {
      operationToken: 1,
      repoKey: selectedRepo,
      editorInstanceId: 10,
      initiatingPath: "alpha.md",
    };
    const bindingB = {
      operationToken: 2,
      repoKey: selectedRepo,
      editorInstanceId: 10,
      initiatingPath: "alpha.md",
    };

    // A's stale response arrives while B is pending. It must be dropped and
    // must NOT clear B's binding, so B can still be adopted.
    const decisionA = decideRenameAdoption({
      pending: bindingB,
      response: responseA,
      currentEditor: editor,
      selectedRepoKey: selectedRepo,
    });
    expect(decisionA).toEqual({ kind: "drop", clearBinding: false });

    // B's response arrives. It matches the current pending operation and the
    // editor, so it is adopted (its path/SHA are committed to the editor).
    const decisionB = decideRenameAdoption({
      pending: bindingB,
      response: bindingB,
      currentEditor: editor,
      selectedRepoKey: selectedRepo,
    });
    expect(decisionB).toEqual({ kind: "adopt" });
  });

  it("clears the pending binding when the dropped response belongs to the current operation", () => {
    const binding = {
      operationToken: 1,
      repoKey: selectedRepo,
      editorInstanceId: 10,
      initiatingPath: "alpha.md",
    };
    // The editor's path/instance changed (the user navigated away), so the
    // response is stale but belongs to the current pending operation. The
    // binding must be cleared because the operation can never be adopted.
    const decision = decideRenameAdoption({
      pending: binding,
      response: binding,
      currentEditor: { path: "beta.md", instanceId: 11, repoKey: selectedRepo },
      selectedRepoKey: selectedRepo,
    });
    expect(decision).toEqual({ kind: "drop", clearBinding: true });
  });

  it("adopts a response that matches the pending operation, editor, and selection", () => {
    const binding = {
      operationToken: 7,
      repoKey: selectedRepo,
      editorInstanceId: 22,
      initiatingPath: "alpha.md",
    };
    const decision = decideRenameAdoption({
      pending: binding,
      response: binding,
      currentEditor: { path: "alpha.md", instanceId: 22, repoKey: selectedRepo },
      selectedRepoKey: selectedRepo,
    });
    expect(decision).toEqual({ kind: "adopt" });
  });

  it("leaves a newer operation's binding intact when a same-token response arrives from a different editor instance, then adopts the newer operation", () => {
    // Rename A (older) and rename B (newer) share operationToken 1 but come
    // from different editor instances, same repository, same path. B is the
    // current pending operation; A's editor has since been replaced by B's.
    const responseA = {
      operationToken: 1,
      repoKey: selectedRepo,
      editorInstanceId: 10,
      initiatingPath: "alpha.md",
    };
    const bindingB = {
      operationToken: 1,
      repoKey: selectedRepo,
      editorInstanceId: 20,
      initiatingPath: "alpha.md",
    };
    const editorB = { path: "alpha.md", instanceId: 20, repoKey: selectedRepo };

    // A's stale response arrives while B is pending. It shares only the
    // operationToken with B (a different editorInstanceId), so it is a
    // different operation: it must be dropped WITHOUT clearing B's binding.
    const decisionA = decideRenameAdoption({
      pending: bindingB,
      response: responseA,
      currentEditor: editorB,
      selectedRepoKey: selectedRepo,
    });
    expect(decisionA).toEqual({ kind: "drop", clearBinding: false });

    // B's response arrives. It matches the current pending operation, the
    // current editor, and the selection, so it is adopted (path/SHA committed).
    const decisionB = decideRenameAdoption({
      pending: bindingB,
      response: bindingB,
      currentEditor: editorB,
      selectedRepoKey: selectedRepo,
    });
    expect(decisionB).toEqual({ kind: "adopt" });
  });

  it("leaves a newer operation's binding intact when a same-token response arrives from a different repository, then adopts the newer operation", () => {
    // Rename A (older) and rename B (newer) share operationToken 1 but come
    // from different repositories. B is the current pending operation; the
    // editor is showing B's repository.
    const repoB = "o/r2";
    const responseA = {
      operationToken: 1,
      repoKey: selectedRepo,
      editorInstanceId: 10,
      initiatingPath: "alpha.md",
    };
    const bindingB = {
      operationToken: 1,
      repoKey: repoB,
      editorInstanceId: 20,
      initiatingPath: "alpha.md",
    };
    const editorB = { path: "alpha.md", instanceId: 20, repoKey: repoB };

    // A's stale response arrives from the other repository while B is
    // pending. It shares only the operationToken with B (a different
    // repoKey), so it is a different operation: it must be dropped WITHOUT
    // clearing B's binding.
    const decisionA = decideRenameAdoption({
      pending: bindingB,
      response: responseA,
      currentEditor: editorB,
      selectedRepoKey: repoB,
    });
    expect(decisionA).toEqual({ kind: "drop", clearBinding: false });

    // B's response arrives and is adopted (path/SHA committed).
    const decisionB = decideRenameAdoption({
      pending: bindingB,
      response: bindingB,
      currentEditor: editorB,
      selectedRepoKey: repoB,
    });
    expect(decisionB).toEqual({ kind: "adopt" });
  });
});

function renderApp(client: ApiClient) {
  return mount(
    <ThemeProvider>
      <App client={client} />
    </ThemeProvider>,
  );
}

async function openArticles(host: HTMLElement): Promise<void> {
  await act(async () => {
    const articles = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Articles",
    );
    articles?.click();
  });
  await flush();
}

async function selectRepo(host: HTMLElement, owner: string, name: string): Promise<void> {
  const select = host.querySelector<HTMLSelectElement>(".repo-area select");
  if (select === null) throw new Error("no repository select rendered");
  const key = `${owner}/${name}`;
  await act(async () => {
    select.value = key;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

function rowTitles(host: HTMLElement): string[] {
  return Array.from(host.querySelectorAll(".article-row .article-title")).map(
    (el) => el.textContent ?? "",
  );
}

function rowFor(host: HTMLElement, title: string): HTMLElement | null {
  const rows = Array.from(host.querySelectorAll<HTMLElement>(".article-row"));
  return rows.find((r) => (r.querySelector(".article-title")?.textContent ?? "") === title) ?? null;
}

/** Write/Preview segmented-control button (task 4.2) by its visible label. */
function modeButton(scope: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(
    scope.querySelectorAll<HTMLButtonElement>(".article-editor-mode-button"),
  ).find((b) => b.textContent?.trim() === label);
  if (button === undefined) throw new Error(`no "${label}" mode button`);
  return button;
}

function makeDisconnectedClient(): ApiClient {
  return {
    getSession: () => Promise.resolve(DISCONNECTED),
    listRepositories: () => Promise.resolve([]),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
  } as unknown as ApiClient;
}

afterEach(() => {
  window.innerWidth = 1024;
  document.body.style.overflow = "";
});

describe("article list — rows and fields (design §5.2)", () => {
  it("renders one semantic row per article with title, description/excerpt, badge, date, and ⋯ menu", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const rows = mounted.host.querySelectorAll(".article-row");
      expect(rows.length).toBe(4);

      // Alpha: explicit description (not the excerpt), Draft badge, dated.
      const alpha = rowFor(mounted.host, "Alpha: First Post");
      expect(alpha).not.toBeNull();
      expect(alpha!.querySelector(".article-desc")?.textContent).toBe(
        "The very first article.",
      );
      expect(alpha!.textContent).not.toContain("Alpha body text for excerpt.");
      expect(alpha!.querySelector(".article-badge-draft")?.textContent).toBe("Draft");
      // The displayed date is the exact front-matter day (no timezone drift).
      expect(alpha!.querySelector(".article-date")?.textContent).toBe(
        formatArticleDate(new Date(2026, 0, 5)),
      );
      // Small article icon present on the row.
      expect(alpha!.querySelector(".article-icon svg")).not.toBeNull();

      // Beta: no description -> safe plain-text excerpt (no markdown, no URL).
      const beta = rowFor(mounted.host, "Beta: Second Post");
      expect(beta).not.toBeNull();
      const desc = beta!.querySelector(".article-desc")?.textContent ?? "";
      expect(desc).toContain("bold");
      expect(desc).toContain("link");
      expect(desc).not.toContain("**");
      expect(desc).not.toContain("](https://");
      expect(desc).not.toContain("i.png");
      expect(beta!.querySelector(".article-badge-published")?.textContent).toBe(
        "Published",
      );
      expect(beta!.querySelector(".article-date")?.textContent).toBe(
        formatArticleDate(new Date(2026, 1, 10)),
      );

      // Gamma: no front-matter date -> honest "No date".
      const gamma = rowFor(mounted.host, "Gamma: No Date");
      expect(gamma!.querySelector(".article-date")?.textContent).toBe("No date");

      // No-title: falls back to the file name (title is optional).
      const noTitle = rowFor(mounted.host, "no-title");
      expect(noTitle).not.toBeNull();
      expect(noTitle!.querySelector(".article-desc")?.textContent).toContain(
        "Body of a post with no front-matter title.",
      );

      // Per-row ⋯ affordance (task 3.3): a keyboard-operable menu,
      // enabled whenever a readable repository is selected — editing is
      // a read, so it needs no CSRF token (this fixture's session has
      // none).
      const menuButtons = mounted.host.querySelectorAll(".article-menu-toggle");
      expect(menuButtons.length).toBe(4);
      const alphaMenu = rowFor(mounted.host, "Alpha: First Post")!.querySelector(
        ".article-menu-toggle",
      ) as HTMLButtonElement;
      expect(alphaMenu.textContent).toContain("⋯");
      expect(alphaMenu.disabled).toBe(false);
      expect(alphaMenu.getAttribute("aria-label")).toBe(
        "Article actions for Alpha: First Post",
      );
      expect(alphaMenu.getAttribute("aria-haspopup")).toBe("menu");
      expect(alphaMenu.getAttribute("aria-expanded")).toBe("false");
      // No menu is open until the affordance is activated.
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
      // New Article (task 3.3) is prominent in the screen header. This
      // fixture's session carries no CSRF token, so the action is
      // disabled with a plain reason and no create can be issued.
      const newToggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(newToggle).not.toBeNull();
      expect(newToggle.textContent).toBe("New Article");
      expect(newToggle.disabled).toBe(true);
      const newReasonId = newToggle.getAttribute("aria-describedby");
      expect(newReasonId).not.toBeNull();
      const newReason = document.getElementById(newReasonId!);
      expect(newReason?.textContent).toBe(
        "Creating articles requires a connected session with write access.",
      );
      // The search field (task 3.2) is present, labeled, and empty.
      const screen = mounted.host.querySelector("main");
      const search = screen?.querySelector<HTMLInputElement>(
        "input[type='search']",
      );
      expect(search).not.toBeNull();
      expect(search!.value).toBe("");
      const searchLabel = document.querySelector(
        `label[for="${search!.id}"]`,
      );
      expect(searchLabel?.textContent).toBe("Search");
    } finally {
      mounted.unmount();
    }
  });

  it("sorts newest Article date first by default, and the control switches to oldest", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      // Newest first; missing dates sort last (title tie-break).
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
        "Gamma: No Date",
        "no-title",
      ]);

      const sort = mounted.host.querySelector<HTMLSelectElement>(".article-sort select");
      expect(sort).not.toBeNull();
      await act(async () => {
        sort!.value = "oldest";
        sort!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
      expect(rowTitles(mounted.host)).toEqual([
        "Alpha: First Post",
        "Beta: Second Post",
        "Gamma: No Date",
        "no-title",
      ]);
    } finally {
      mounted.unmount();
    }
  });

  it("an empty content root shows an honest empty state", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: {} });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(mounted.host.querySelector(".article-empty")).not.toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);
    } finally {
      mounted.unmount();
    }
  });
});

describe("article list — per-file load failures (one bad file never hides the rest)", () => {
  it("a failed file read is an honest warning naming the file, and the other rows render", async () => {
    const { client } = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      failFile: "octo/blog/alpha.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      // alpha.md's read failed -> it is named in a warning; the other three
      // rows still render (a single bad file never hides the list).
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Gamma: No Date",
        "no-title",
      ]);
      const warnings = mounted.host.querySelector(".article-warnings");
      expect(warnings).not.toBeNull();
      expect(warnings?.textContent).toContain("alpha.md");
      expect(warnings?.textContent).toContain("unavailable");
      // Safe copy: the raw exception message ("GitHub is temporarily
      // unavailable.") is omitted from the warning — only the fixed, safe
      // copy (file name + reason) is shown.
      expect(warnings?.textContent).not.toContain("temporarily unavailable");
      expect(warnings?.textContent).not.toContain("GitHub");
      // A per-file read failure is not a repository-wide error envelope.
      expect(mounted.host.querySelector(".article-error")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("invalid front matter is an honest warning naming the file, and the other rows render", async () => {
    const broken = {
      ...BLOG_FILES,
      "octo/blog/broken.md": `---\ntitle: "Broken"\nunterminated: front matter\n`,
    };
    const { client } = makeContentClient({ repos: [BLOG], files: broken });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      // broken.md has invalid front matter -> it is named in a warning; the
      // other four rows still render (no whole-list error).
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
        "Gamma: No Date",
        "no-title",
      ]);
      const warnings = mounted.host.querySelector(".article-warnings");
      expect(warnings).not.toBeNull();
      expect(warnings?.textContent).toContain("broken.md");
      expect(warnings?.textContent).toContain("front matter");
      // Safe copy: the raw parser reason ("parseFrontMatter: unterminated
      // front-matter block") is omitted from the warning — only the fixed,
      // safe copy (file name + reason) is shown.
      expect(warnings?.textContent).not.toContain("unterminated front-matter block");
      expect(warnings?.textContent).not.toContain("parseFrontMatter");
      // Invalid front matter in one file is not a repository-wide error.
      expect(mounted.host.querySelector(".article-error")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a U+FEFF body file lists as a row with no warning", async () => {
    // SecondBrain articles saved through other tools carry embedded U+FEFF
    // in the body; they must load as rows, not fail the list.
    const withBom = {
      ...BLOG_FILES,
      "octo/blog/bom.md":
        `---\ntitle: "BOM Body"\ndate: 2026-02-20\n---\nBody\uFEFFwith\uFEFFembedded\uFEFF BOM.\n`,
    };
    const { client } = makeContentClient({ repos: [BLOG], files: withBom });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toContain("BOM Body");
      // No warning: the U+FEFF body is valid Markdown content.
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      expect(mounted.host.querySelector(".article-error")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a repository-wide failure (the content-root listing) stays an error, not a warning", async () => {
    // The content-root listing itself fails -> an honest repository-wide
    // error: no rows, no warnings, an error envelope.
    const { client, rejectDeferredListing } = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      deferListingFor: "octo/blog/<root>",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      rejectDeferredListing("octo/blog/<root>", {
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub is temporarily unavailable.",
        retryable: true,
        status: 502,
      });
      await flush();
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      expect(mounted.host.querySelector("[role='alert']")?.textContent).toContain(
        "unavailable",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("the warning is tied to the repository that failed: switching repositories recovers a healthy list", async () => {
    const { client } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      failFile: "octo/blog/beta.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      // beta.md's read failed -> a warning, and the other rows render.
      expect(mounted.host.querySelector(".article-warnings")).not.toBeNull();
      expect(rowTitles(mounted.host)).toContain("Alpha: First Post");
      // Switching repositories replaces the failure with a healthy list.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("a leading BOM before the YAML lists as a draft row, never Published", async () => {
    // A real-world file saved with a BOM before the front matter: the BOM is
    // stripped for parsing, so `draft: true` is honored — the row lists as a
    // draft, never silently shown as Published.
    const files: Record<string, string> = {
      "octo/blog/bom-draft.md":
        "\uFEFF---\ntitle: \"BOM Draft\"\ndraft: true\n---\nBody text.\n",
    };
    const { client } = makeContentClient({ repos: [BLOG], files });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const row = mounted.host.querySelector(".article-row");
      expect(row).not.toBeNull();
      expect(row?.textContent).toContain("BOM Draft");
      // draft: true is honored (the BOM did not hide the YAML): the badge is
      // a draft, never a silent Published.
      expect(row?.querySelector(".article-badge-draft")).not.toBeNull();
      expect(row?.querySelector(".article-badge-published")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a per-file 401 UNAUTHORIZED stays on the authentication error path, never a warning", async () => {
    // A 401 on a single file read is a session-gone (authentication) error,
    // not a per-file read failure: it is surfaced as a repository-wide error
    // (the safe session-lost message), never swallowed into a warning.
    const { client } = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      unauthorizedFile: "octo/blog/alpha.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      // No per-file warning: the 401 is an authentication error, not a
      // "file could not be read" warning.
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      // The 401 is surfaced as a repository-wide error carrying the safe
      // session-lost message (no rows are shown in a partial state).
      const error = mounted.host.querySelector(".article-error");
      expect(error).not.toBeNull();
      expect(error?.textContent).toContain("session is no longer valid");
      expect(rowTitles(mounted.host)).toEqual([]);
    } finally {
      mounted.unmount();
    }
  });
});

describe("article list — repository/session coupling", () => {
  it("makes no live content requests in sample preview or while disconnected", async () => {
    const calls: Array<{ owner: string; repo: string; path: string }> = [];
    const mounted = await renderApp({
      getSession: () => Promise.resolve(DISCONNECTED),
      listRepositories: () => Promise.resolve([]),
      connectGithub: () => undefined,
      disconnectGithub: () => Promise.resolve(undefined),
      readContent(owner: string, repo: string, path: string) {
        calls.push({ owner, repo, path });
        return Promise.reject(new Error("content reads must not happen in preview"));
      },
    } as unknown as ApiClient);
    try {
      await flush();
      // Signed-out state: no content requests at all.
      expect(calls).toEqual([]);
      // Sample preview: the connected sample layout carries no content area.
      const preview = Array.from(
        mounted.host.querySelectorAll<HTMLButtonElement>("button"),
      ).find((b) =>
        b.textContent?.includes("Preview the connected layout"),
      );
      expect(preview).not.toBeUndefined();
      await act(async () => {
        preview!.click();
      });
      await flush();
      expect(calls).toEqual([]);
      expect(mounted.host.querySelectorAll(".article-row")).toHaveLength(0);
      expect(mounted.host.querySelector(".preview-banner")).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("no stale rows after a repository switch during loading (out-of-order response)", async () => {
    const { client, resolveDeferredListing } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferListingFor: "octo/blog/<root>",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      // Blog's root listing is still pending -> loading skeleton, no rows.
      expect(
        mounted.host.querySelectorAll(".article-row:not(.article-row-skeleton)"),
      ).toHaveLength(0);
      expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();

      // Switch to the journal while blog is still loading.
      await selectRepo(mounted.host, "octo", "journal");
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // Blog's listing now resolves late; its rows must not appear.
      resolveDeferredListing("octo/blog/<root>");
      await flush();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      expect(rowTitles(mounted.host)).not.toContain("Beta: Second Post");
    } finally {
      mounted.unmount();
    }
  });

  it("switching from a loaded repository to one whose listing is pending never shows old rows under the new label", async () => {
    const { client, resolveDeferredListing } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferListingFor: "octo/journal/<root>",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      // The blog is already loaded: its rows are visible.
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toHaveLength(4);

      // Switch to the journal, whose root listing never settles yet.
      await selectRepo(mounted.host, "octo", "journal");
      // Before the journal's response settles: no blog rows may appear
      // under the journal label — the loading state holds instead.
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(
        mounted.host.querySelectorAll(".article-row:not(.article-row-skeleton)"),
      ).toHaveLength(0);
      expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();

      // The journal's own response settles: only journal rows appear.
      resolveDeferredListing("octo/journal/<root>");
      await flush();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      expect(
        mounted.host.querySelectorAll(".article-row:not(.article-row-skeleton)"),
      ).toHaveLength(1);
    } finally {
      mounted.unmount();
    }
  });

  it("switching from a failed repository to one whose listing is pending never shows the old warning under the new label", async () => {
    const { client, resolveDeferredListing } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferListingFor: "octo/journal/<root>",
      failFile: "octo/blog/beta.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      // The blog's beta.md read fails: an honest warning tied to the blog,
      // and the other rows render (a single bad file never hides the list).
      await selectRepo(mounted.host, "octo", "blog");
      expect(mounted.host.querySelector(".article-warnings")).not.toBeNull();
      expect(rowTitles(mounted.host)).toEqual([
        "Alpha: First Post",
        "Gamma: No Date",
        "no-title",
      ]);

      // Switch to the journal before its listing settles: the old blog
      // warning must not appear under the journal label.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();

      // The journal's own response settles: its rows, still no warning.
      resolveDeferredListing("octo/journal/<root>");
      await flush();
      expect(mounted.host.querySelector(".article-warnings")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("session loss clears the loaded article list", async () => {
    const connected = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(connected.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toHaveLength(4);

      // The session is lost (e.g. expired token): the app reconciles to the
      // disconnected state and the privileged screen leaves the DOM.
      await rerender(
        mounted,
        <ThemeProvider>
          <App client={makeDisconnectedClient()} />
        </ThemeProvider>,
      );
      await flush();
      expect(rowTitles(mounted.host)).toEqual([]);
      const headings = Array.from(
        mounted.host.querySelectorAll("h1"),
      ).map((h) => h.textContent);
      expect(headings).not.toContain("Articles");
      expect(mounted.host.querySelector(".preview-banner")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

describe("article list — layout", () => {
  it("keeps the rendered rows at 320/768/1024/1280 px (real overflow check lives in Playwright)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toHaveLength(4);
      // happy-dom does not apply CSS, so this is a render smoke at each
      // width; the real no-horizontal-overflow assertion runs in the
      // Playwright E2E against the real dev server and styles.
      for (const width of [320, 768, 1024, 1280]) {
        window.innerWidth = width;
        await flush();
        expect(rowTitles(mounted.host)).toHaveLength(4);
        expect(mounted.host.querySelectorAll(".article-row")).toHaveLength(4);
      }
    } finally {
      mounted.unmount();
    }
  });
});

/**
 * Client-side filter tabs + search (task 3.2, design §5.2).
 *
 * Fixture facts (BLOG_FILES): alpha is the only draft (dated 2026-01-05,
 * description "The very first article."); beta is published (dated
 * 2026-02-10, no description -> excerpt from the body); gamma and
 * no-title are published and undated.
 */
describe("article list — filter tabs and client-side search (task 3.2)", () => {
  function tabButtons(host: HTMLElement): HTMLButtonElement[] {
    return Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  }

  function tabButton(host: HTMLElement, label: string): HTMLButtonElement {
    const found = tabButtons(host).find((t) =>
      (t.textContent ?? "").includes(label),
    );
    if (found === undefined) throw new Error(`no tab labeled ${label}`);
    return found;
  }

  async function clickTab(host: HTMLElement, label: string): Promise<void> {
    await act(async () => {
      tabButton(host, label).click();
    });
    await flush();
  }

  async function setQuery(host: HTMLElement, value: string): Promise<void> {
    const el = host.querySelector<HTMLInputElement>("input[type='search']");
    if (el === null) throw new Error("no search input rendered");
    // React's controlled-input value tracker swallows a direct `el.value =`
    // assignment; the native prototype setter keeps the tracker stale so
    // the dispatched input event reaches onChange.
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) throw new Error("no native input value setter");
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  async function pressTabKey(
    host: HTMLElement,
    tab: HTMLButtonElement,
    key: string,
  ): Promise<void> {
    tab.focus();
    await act(async () => {
      tab.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await flush();
  }

  function noMatchText(host: HTMLElement): string | null {
    return (
      host.querySelector(".article-no-match p")?.textContent ?? null
    );
  }

  async function openLoadedBlog(
    mounted: Awaited<ReturnType<typeof renderApp>>,
  ): Promise<void> {
    await openArticles(mounted.host);
    await selectRepo(mounted.host, "octo", "blog");
  }

  it("renders a labeled tablist (All / Drafts / Published) with loaded-row counts and a labeled search field", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      const tablist = mounted.host.querySelector('[role="tablist"]');
      expect(tablist).not.toBeNull();
      expect(tablist?.getAttribute("aria-label")).toBe("Article status filters");
      const tabs = tabButtons(mounted.host);
      expect(tabs.map((t) => t.textContent?.replace(/\s+/g, " ").trim())).toEqual([
        "All 4",
        "Drafts 1",
        "Published 3",
      ]);
      // The selected tab is announced (aria-selected) and is the only
      // tab in the keyboard tab order (roving tabindex).
      expect(tabButton(mounted.host, "All").getAttribute("aria-selected")).toBe("true");
      expect(tabButton(mounted.host, "All").tabIndex).toBe(0);
      expect(tabButton(mounted.host, "Drafts").getAttribute("aria-selected")).toBe("false");
      expect(tabButton(mounted.host, "Drafts").tabIndex).toBe(-1);
      expect(tabButton(mounted.host, "Published").tabIndex).toBe(-1);
      // Each tab controls the same panel.
      const panel = mounted.host.querySelector('[role="tabpanel"]');
      expect(panel).not.toBeNull();
      for (const t of tabs) {
        expect(t.getAttribute("aria-controls")).toBe(panel!.id);
      }
      expect(panel!.getAttribute("aria-labelledby")).toBe(
        tabButton(mounted.host, "All").id,
      );
      // The search field is labeled and empty; the sort control is present
      // alongside the tabs.
      const search = mounted.host.querySelector<HTMLInputElement>(
        "input[type='search']",
      );
      expect(search).not.toBeNull();
      const searchLabel = document.querySelector(
        `label[for="${search!.id}"]`,
      );
      expect(searchLabel?.textContent).toBe("Search");
      expect(mounted.host.querySelector(".article-sort select")).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("each tab filters the already-loaded rows client-side", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
        "Gamma: No Date",
        "no-title",
      ]);

      await clickTab(mounted.host, "Drafts");
      expect(rowTitles(mounted.host)).toEqual(["Alpha: First Post"]);
      expect(tabButton(mounted.host, "Drafts").getAttribute("aria-selected")).toBe("true");
      expect(tabButton(mounted.host, "All").tabIndex).toBe(-1);
      expect(tabButton(mounted.host, "Drafts").tabIndex).toBe(0);

      await clickTab(mounted.host, "Published");
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Gamma: No Date",
        "no-title",
      ]);

      await clickTab(mounted.host, "All");
      expect(rowTitles(mounted.host)).toHaveLength(4);
    } finally {
      mounted.unmount();
    }
  });

  it("search matches title, description, and excerpt case-insensitively", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      // Title match, case-insensitive.
      await setQuery(mounted.host, "GAMMA");
      expect(rowTitles(mounted.host)).toEqual(["Gamma: No Date"]);

      // Description match.
      await setQuery(mounted.host, "the very first");
      expect(rowTitles(mounted.host)).toEqual(["Alpha: First Post"]);

      // Excerpt fallback (beta has no description).
      await setQuery(mounted.host, "bold");
      expect(rowTitles(mounted.host)).toEqual(["Beta: Second Post"]);

      // Whitespace-only query matches everything.
      await setQuery(mounted.host, "   ");
      expect(rowTitles(mounted.host)).toHaveLength(4);
    } finally {
      mounted.unmount();
    }
  });

  it("filter and search combine (the draft tab + a title only found in published rows shows no match)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      await clickTab(mounted.host, "Drafts");
      await setQuery(mounted.host, "first");
      expect(rowTitles(mounted.host)).toEqual(["Alpha: First Post"]);

      await setQuery(mounted.host, "beta");
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(noMatchText(mounted.host)).toBe("No articles match 'beta'.");

      // Back on All, the same query matches the published row.
      await clickTab(mounted.host, "All");
      expect(rowTitles(mounted.host)).toEqual(["Beta: Second Post"]);
    } finally {
      mounted.unmount();
    }
  });

  it("a no-match query shows the specified state and both Clear actions restore the list", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      await setQuery(mounted.host, "zzz");
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(noMatchText(mounted.host)).toBe("No articles match 'zzz'.");
      expect(mounted.host.querySelector(".article-empty")).toBeNull();
      const noMatchClear = Array.from(
        mounted.host.querySelectorAll<HTMLButtonElement>("button"),
      ).find((b) => b.textContent?.trim() === "Clear search");
      expect(noMatchClear).not.toBeUndefined();
      await act(async () => {
        noMatchClear!.click();
      });
      await flush();
      expect(rowTitles(mounted.host)).toHaveLength(4);
      expect(
        mounted.host.querySelector<HTMLInputElement>("input[type='search']").value,
      ).toBe("");
      // No Clear affordance remains once the query is empty.
      expect(mounted.host.querySelector(".article-search-clear")).toBeNull();
      expect(mounted.host.querySelector(".article-no-match")).toBeNull();

      // The header Clear button works too.
      await setQuery(mounted.host, "zzz");
      const headerClear = mounted.host.querySelector<HTMLButtonElement>(
        ".article-search-clear",
      );
      expect(headerClear).not.toBeNull();
      await act(async () => {
        headerClear!.click();
      });
      await flush();
      expect(rowTitles(mounted.host)).toHaveLength(4);
      expect(noMatchText(mounted.host)).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("distinguishes an empty repository, an empty filter, and a no-match query", async () => {
    // Empty repository (3.1 state, kept as-is).
    const emptyRepo = makeContentClient({ repos: [BLOG], files: {} });
    const m1 = await renderApp(emptyRepo.client);
    try {
      await openLoadedBlog(m1);
      expect(m1.host.querySelector(".article-empty p")?.textContent).toBe(
        "No articles yet",
      );
      // No write session in this fixture: no New Article CTA in the
      // empty state.
      expect(m1.host.querySelector(".article-empty .article-cta")).toBeNull();
      expect(m1.host.querySelector(".article-no-match")).toBeNull();
    } finally {
      m1.unmount();
    }

    // Empty filter: the repository has articles but no drafts.
    const publishedOnly = makeContentClient({
      repos: [BLOG],
      files: { "octo/blog/beta.md": BLOG_FILES["octo/blog/beta.md"] },
    });
    const m2 = await renderApp(publishedOnly.client);
    try {
      await openLoadedBlog(m2);
      await clickTab(m2.host, "Drafts");
      expect(m2.host.querySelector(".article-no-match")).toBeNull();
      expect(m2.host.querySelector(".article-empty")?.textContent).toBe(
        "No draft articles were found in octo/blog.",
      );
      // The All tab on the same repository still lists the rows.
      await clickTab(m2.host, "All");
      expect(rowTitles(m2.host)).toEqual(["Beta: Second Post"]);

      // A no-match query on the same repository is the third state.
      await setQuery(m2.host, "nothing");
      expect(m2.host.querySelector(".article-empty")).toBeNull();
      expect(noMatchText(m2.host)).toBe("No articles match 'nothing'.");
    } finally {
      m2.unmount();
    }
  });

  it("sort stays consistent with the filter and search", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      await clickTab(mounted.host, "All");
      const sort = mounted.host.querySelector<HTMLSelectElement>(
        ".article-sort select",
      );
      expect(sort).not.toBeNull();
      await act(async () => {
        sort!.value = "oldest";
        sort!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
      expect(rowTitles(mounted.host)).toEqual([
        "Alpha: First Post",
        "Beta: Second Post",
        "Gamma: No Date",
        "no-title",
      ]);

      // The sort applies to the filtered + searched subset too.
      await clickTab(mounted.host, "Published");
      await setQuery(mounted.host, "post");
      // "post" matches Beta's title and no-title's excerpt ("Body of a
      // post…"); Alpha's title also contains it but Alpha is a draft.
      expect(rowTitles(mounted.host)).toEqual(["Beta: Second Post", "no-title"]);
      // Undated rows sort last within the subset.
      await setQuery(mounted.host, "");
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Gamma: No Date",
        "no-title",
      ]);
    } finally {
      mounted.unmount();
    }
  });

  it("changing filters, search, and sort makes no additional content requests", async () => {
    const { client, calls } = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
    });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      // Baseline: one root listing + one read per file.
      expect(calls).toHaveLength(5);
      const baseline = calls.map((c) => `${c.owner}/${c.repo}/${c.path}`).sort();

      await clickTab(mounted.host, "Drafts");
      await setQuery(mounted.host, "first");
      await setQuery(mounted.host, "zzz");
      await setQuery(mounted.host, "");
      await clickTab(mounted.host, "Published");
      const sort = mounted.host.querySelector<HTMLSelectElement>(
        ".article-sort select",
      );
      await act(async () => {
        sort!.value = "oldest";
        sort!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();

      expect(calls.map((c) => `${c.owner}/${c.repo}/${c.path}`).sort()).toEqual(
        baseline,
      );
    } finally {
      mounted.unmount();
    }
  });

  it("renders the query as text only — no markup injection", async () => {
    const payload = "<img src=x onerror=alert(1)>";
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const imagesBefore = mounted.host.querySelectorAll("img").length;

      await setQuery(mounted.host, payload);
      expect(rowTitles(mounted.host)).toEqual([]);
      // The query appears verbatim as text in the no-match message.
      expect(noMatchText(mounted.host)).toBe(`No articles match '${payload}'.`);
      // ...and it did not create any element.
      expect(mounted.host.querySelectorAll("img").length).toBe(imagesBefore);
      expect(mounted.host.querySelector("script")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("tabs support roving-tabindex keyboard operation (Arrow, Home, End)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      // Focus the selected tab and move right: Drafts becomes focused+selected.
      await pressTabKey(mounted.host, tabButton(mounted.host, "All"), "ArrowRight");
      let focused = document.activeElement as HTMLButtonElement;
      expect(focused.textContent).toContain("Drafts");
      expect(focused.getAttribute("aria-selected")).toBe("true");
      expect(rowTitles(mounted.host)).toEqual(["Alpha: First Post"]);

      // From the last tab, ArrowRight wraps to the first.
      await pressTabKey(mounted.host, tabButton(mounted.host, "Published"), "ArrowRight");
      focused = document.activeElement as HTMLButtonElement;
      expect(focused.textContent).toContain("All");
      expect(focused.getAttribute("aria-selected")).toBe("true");
      expect(rowTitles(mounted.host)).toHaveLength(4);

      // ArrowLeft from the first tab wraps to the last.
      await pressTabKey(mounted.host, tabButton(mounted.host, "All"), "ArrowLeft");
      focused = document.activeElement as HTMLButtonElement;
      expect(focused.textContent).toContain("Published");

      // Home and End jump to the ends.
      await pressTabKey(mounted.host, focused, "Home");
      focused = document.activeElement as HTMLButtonElement;
      expect(focused.textContent).toContain("All");
      await pressTabKey(mounted.host, focused, "End");
      focused = document.activeElement as HTMLButtonElement;
      expect(focused.textContent).toContain("Published");
    } finally {
      mounted.unmount();
    }
  });

  it("switching repositories clears the query so stale results cannot leak", async () => {
    const { client } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
    });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      // A query that matches nothing in the blog.
      await setQuery(mounted.host, "zzz");
      expect(noMatchText(mounted.host)).toBe("No articles match 'zzz'.");

      // Switch to the journal: the old query must not carry over.
      await selectRepo(mounted.host, "octo", "journal");
      expect(
        mounted.host.querySelector<HTMLInputElement>("input[type='search']").value,
      ).toBe("");
      expect(mounted.host.querySelector(".article-no-match")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("session loss leaves no filter tabs or search field behind", async () => {
    const connected = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(connected.client);
    try {
      await openLoadedBlog(mounted);
      await setQuery(mounted.host, "beta");
      expect(rowTitles(mounted.host)).toEqual(["Beta: Second Post"]);

      await rerender(
        mounted,
        <ThemeProvider>
          <App client={makeDisconnectedClient()} />
        </ThemeProvider>,
      );
      await flush();
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector('[role="tablist"]')).toBeNull();
      expect(mounted.host.querySelector("input[type='search']")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

/**
 * New Article create flow (task 3.3, design §5.2, boundaries 1–3).
 *
 * The shared front-matter builder and the existing slug/path conventions
 * are the single serialization rules; the session's X-CSRF-Token travels
 * only in the request (never rendered), and at most one create request
 * is ever in flight.
 */
describe("article list — New Article (task 3.3)", () => {
  async function typeInto(el: HTMLInputElement, value: string): Promise<void> {
    // React's controlled-input value tracker swallows a direct
    // `el.value =` assignment; the native prototype setter keeps the
    // tracker stale so the dispatched input event reaches onChange
    // (same trick as setQuery in the 3.2 suite).
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) throw new Error("no native input value setter");
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  async function openNewForm(host: HTMLElement): Promise<void> {
    const toggle = host.querySelector(".article-new-toggle");
    if (toggle === null) throw new Error("no New Article toggle rendered");
    const button = toggle as HTMLButtonElement;
    if (button.disabled) throw new Error("New Article toggle is disabled");
    await act(async () => {
      button.click();
    });
    await flush();
  }

  function newFormTextInputs(host: HTMLElement): HTMLInputElement[] {
    return Array.from(
      host.querySelectorAll<HTMLInputElement>(
        ".article-new-form input[type='text']",
      ),
    );
  }

  it("creates a draft through the shared builder with the session's CSRF token", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const form = mounted.host.querySelector(".article-new-form");
      expect(form).not.toBeNull();
      const textInputs = newFormTextInputs(mounted.host);
      expect(textInputs.length).toBe(2);
      await typeInto(textInputs[0], "Fresh Ideas");
      await typeInto(textInputs[1], "A fresh take");
      const dateInput = mounted.host.querySelector<HTMLInputElement>(
        ".article-new-form input[type='date']",
      );
      expect(dateInput).not.toBeNull();
      const date = dateInput!.value;

      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      expect(submit).not.toBeNull();
      await act(async () => {
        submit!.click();
      });
      await flush();

      // Exactly one create request, with the shared builder's payload,
      // the derived path, and the session's CSRF token.
      expect(made.createCalls.length).toBe(1);
      const call = made.createCalls[0];
      expect(call.owner).toBe("octo");
      expect(call.repo).toBe("blog");
      expect(call.path).toBe(`${generateSlug("Fresh Ideas")}.md`);
      const expectedContent = `${buildFrontMatter({
        title: "Fresh Ideas",
        description: "A fresh take",
        date,
        status: "draft",
      })}\n# Fresh Ideas\n`;
      expect(call.content).toBe(expectedContent);
      expect(call.csrfToken).toBe(TEST_CSRF);
      // The token never appears in the rendered DOM.
      expect(mounted.host.innerHTML).not.toContain(TEST_CSRF);

      // A successful create opens the Task 4.1 editor on the new file:
      // the canvas shows the body, the title reflects the file, and the
      // save status is truthful — Task 4.3 makes the editor writable when
      // the session has write access and a CSRF token, so a freshly created
      // (unmodified) file reports clean, with Save/Publish enabled.
      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();
      expect(
        editor!.querySelector("textarea.article-editor-canvas")!.value,
      ).toBe("\n# Fresh Ideas\n");
      expect(
        editor!.querySelector(".article-editor-title-input")!.value,
      ).toBe("Fresh Ideas");
      expect(
        editor!.querySelector(".article-editor-status-pill")!.textContent,
      ).toBe("Draft");
      expect(
        editor!.querySelector(".article-editor-sha")!.textContent,
      ).toContain("sha-created");
      expect(
        editor!.querySelector(".article-editor-save-status")!.textContent,
      ).toBe("All changes saved.");
      expect(
        editor!.querySelector("button.article-editor-save")!.disabled,
      ).toBe(false);
      expect(
        editor!.querySelector("button.article-editor-publish-primary")!.disabled,
      ).toBe(false);
      // The form closes and is cleared after success, and the Task 4.1
      // layout makes the editor the whole content area: the dashboard
      // screen header (New Article control and search) is gone while the
      // editor is open.
      expect(mounted.host.querySelector(".article-new-form")).toBeNull();
      expect(mounted.host.querySelector(".article-new-toggle")).toBeNull();
      expect(mounted.host.querySelector(".article-search-input")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("shows a 409 FILE_EXISTS as a field error and retains the entered values", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      createReject: {
        code: "FILE_EXISTS",
        message: "An article already exists at this path.",
        retryable: false,
        status: 409,
      },
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const textInputs = newFormTextInputs(mounted.host);
      await typeInto(textInputs[0], "Fresh Ideas");
      await typeInto(textInputs[1], "A fresh take");

      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      await act(async () => {
        submit!.click();
      });
      await flush();

      expect(made.createCalls.length).toBe(1);
      // The 409 lands next to the title input as a field error (not a
      // form-level error) and the form stays open with its values.
      const fieldError = mounted.host.querySelector(
        ".article-new-form-field-error",
      );
      expect(fieldError?.textContent).toBe(
        'An article already exists at "fresh-ideas.md". Choose a different title.',
      );
      expect(fieldError?.getAttribute("role")).toBe("alert");
      expect(mounted.host.querySelector(".article-new-form-error")).toBeNull();
      const kept = newFormTextInputs(mounted.host);
      expect(kept[0].value).toBe("Fresh Ideas");
      expect(kept[1].value).toBe("A fresh take");
      const newToggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(newToggle.textContent).toBe("Close");
      // No editor was opened and no success was claimed.
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("denies creation without a usable CSRF token and issues no request", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      const reasonId = toggle.getAttribute("aria-describedby");
      expect(reasonId).not.toBeNull();
      expect(document.getElementById(reasonId!)?.textContent).toBe(
        "Creating articles requires a connected session with write access.",
      );
      // The disabled action cannot open the form, so no create can fire.
      await act(async () => {
        toggle.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-new-form")).toBeNull();
      expect(made.createCalls.length).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  it("denies creation on a read-only repository even with a token", async () => {
    const readOnly = { ...BLOG, canWrite: false };
    const made = makeContentClient({
      repos: [readOnly],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      const reasonId = toggle.getAttribute("aria-describedby");
      expect(reasonId).not.toBeNull();
      expect(document.getElementById(reasonId!)?.textContent).toBe(
        "This repository is read-only for you.",
      );
      expect(made.createCalls.length).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  it("never issues a duplicate create request while one is in flight", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferCreate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const textInputs = newFormTextInputs(mounted.host);
      await typeInto(textInputs[0], "Fresh Ideas");
      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      await act(async () => {
        submit!.click();
      });
      await flush();

      // One request is in flight; the form is busy and every submit path
      // is disabled, so a second submit cannot start another request.
      expect(made.createCalls.length).toBe(1);
      const busySubmit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      expect(busySubmit?.textContent).toBe("Creating…");
      expect(busySubmit?.disabled).toBe(true);
      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      await act(async () => {
        busySubmit!.click();
      });
      await flush();
      expect(made.createCalls.length).toBe(1);

      // Settling the request opens the editor exactly once.
      made.resolveCreate();
      await flush();
      expect(made.createCalls.length).toBe(1);
      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();
      expect(
        editor!
          .querySelector("textarea.article-editor-canvas")!
          .getAttribute("aria-label"),
      ).toContain("fresh-ideas.md");
    } finally {
      mounted.unmount();
    }
  });

  it("a late success for a repository the user has left never opens the editor, shows an error, or re-lists in the new view", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      sessionWithToken: true,
      deferCreate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const textInputs = newFormTextInputs(mounted.host);
      await typeInto(textInputs[0], "Fresh Ideas");
      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      await act(async () => {
        submit!.click();
      });
      await flush();
      expect(made.createCalls.length).toBe(1);
      expect(made.createCalls[0].repo).toBe("blog");

      // The user switches to the journal before the blog's create
      // response settles on the server.
      await selectRepo(mounted.host, "octo", "journal");
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // The late success lands for the repository the user left: its
      // effects must be dropped everywhere in the journal view.
      made.resolveCreate();
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(
        mounted.host.querySelector(".article-new-form-field-error"),
      ).toBeNull();
      expect(
        mounted.host.querySelector(".article-new-form-error"),
      ).toBeNull();
      // No extra list request for the blog — the journal's list stands.
      expect(
        made.calls.map((c) => `${c.owner}/${c.repo}/${c.path}`),
      ).toEqual([
        "octo/blog/",
        "octo/blog/alpha.md",
        "octo/blog/beta.md",
        "octo/blog/gamma.md",
        "octo/blog/no-title.md",
        "octo/journal/",
        "octo/journal/one.md",
      ]);
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      // The single flight is released: a new create can start.
      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(false);
      expect(toggle.textContent).toBe("New Article");
    } finally {
      mounted.unmount();
    }
  });

  it("a late FILE_EXISTS for a repository the user has left never shows the error in the new view", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      sessionWithToken: true,
      deferCreate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const textInputs = newFormTextInputs(mounted.host);
      await typeInto(textInputs[0], "Fresh Ideas");
      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      await act(async () => {
        submit!.click();
      });
      await flush();
      expect(made.createCalls.length).toBe(1);
      expect(made.createCalls[0].repo).toBe("blog");

      // The user switches to the journal before the blog's create
      // response settles on the server.
      await selectRepo(mounted.host, "octo", "journal");
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // The late 409 lands for the repository the user left: the field
      // error, the open form, and the retained values all belong to the
      // blog view and must not appear in the journal view.
      made.rejectCreate({
        code: "FILE_EXISTS",
        message: "An article already exists at this path.",
        retryable: false,
        status: 409,
      });
      await flush();
      expect(
        mounted.host.querySelector(".article-new-form-field-error"),
      ).toBeNull();
      expect(
        mounted.host.querySelector(".article-new-form-error"),
      ).toBeNull();
      expect(mounted.host.querySelector(".article-new-form")).toBeNull();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(
        made.calls.map((c) => `${c.owner}/${c.repo}/${c.path}`),
      ).toEqual([
        "octo/blog/",
        "octo/blog/alpha.md",
        "octo/blog/beta.md",
        "octo/blog/gamma.md",
        "octo/blog/no-title.md",
        "octo/journal/",
        "octo/journal/one.md",
      ]);
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      // The single flight is released: a new create can start.
      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("a late success after session loss never opens the editor or renders rows", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      sessionWithToken: true,
      deferCreate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openNewForm(mounted.host);

      const textInputs = newFormTextInputs(mounted.host);
      await typeInto(textInputs[0], "Fresh Ideas");
      const submit = mounted.host.querySelector<HTMLButtonElement>(
        ".article-new-form-submit",
      );
      await act(async () => {
        submit!.click();
      });
      await flush();
      expect(made.createCalls.length).toBe(1);

      // The session is lost while the create is in flight: the app
      // reconciles to the disconnected state and the privileged screen
      // leaves the DOM.
      await rerender(
        mounted,
        <ThemeProvider>
          <App client={makeDisconnectedClient()} />
        </ThemeProvider>,
      );
      await flush();
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-new-form")).toBeNull();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();

      // The late success for the old session settles: no editor, no
      // rows, no error — the disconnected view is untouched.
      made.resolveCreate();
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(
        mounted.host.querySelector(".article-new-form-field-error"),
      ).toBeNull();
      expect(
        mounted.host.querySelector(".article-new-form-error"),
      ).toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);
      const headings = Array.from(
        mounted.host.querySelectorAll("h1"),
      ).map((h) => h.textContent);
      expect(headings).not.toContain("Articles");
    } finally {
      mounted.unmount();
    }
  });
});

/**
 * Per-article ⋯ menu and Edit (task 3.3, design §5.2, boundaries 4–5).
 *
 * Edit is a read (no CSRF token required) and hands the real file content
 * plus the server-returned blob SHA to the editor. Stale
 * responses (a newer selection, a repository switch, or session loss) are
 * never displayed.
 */
describe("article list — per-article menu and Edit (task 3.3)", () => {
  async function openMenu(host: HTMLElement, title: string): Promise<void> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const toggle = row.querySelector<HTMLButtonElement>(".article-menu-toggle");
    if (toggle === null) throw new Error("no ⋯ toggle on the row");
    await act(async () => {
      toggle.click();
    });
    await flush();
  }

  async function clickEdit(host: HTMLElement): Promise<void> {
    const item = host.querySelector<HTMLButtonElement>(".article-menu-item");
    if (item === null) throw new Error("no Edit menu item open");
    await act(async () => {
      item.click();
    });
    await flush();
  }

  it("opens a keyboard-operable menu containing Edit only (no Delete)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      await openMenu(mounted.host, "Alpha: First Post");
      const menu = mounted.host.querySelector(".article-menu");
      expect(menu).not.toBeNull();
      expect(menu!.getAttribute("role")).toBe("menu");
      const items = Array.from(menu!.querySelectorAll(".article-menu-item"));
      expect(items.length).toBe(1);
      expect(items[0].textContent).toBe("Edit");
      expect(menu!.textContent).not.toContain("Delete");
      // Opening focuses the single item, so Enter/Space activates it.
      expect(document.activeElement).toBe(items[0]);
      const toggle = rowFor(mounted.host, "Alpha: First Post")!.querySelector(
        ".article-menu-toggle",
      )!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      // ArrowDown keeps focus on the single item...
      await act(async () => {
        items[0].dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        );
      });
      await flush();
      expect(document.activeElement).toBe(items[0]);

      // ...and Escape closes the menu, returning focus to the toggle.
      await act(async () => {
        items[0].dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
      await flush();
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
      expect(document.activeElement).toBe(toggle);
    } finally {
      mounted.unmount();
    }
  });

  it("Edit reads that row's file and hands content and blob SHA to the editor", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const readsBefore = made.calls.filter((c) => c.path === "alpha.md").length;
      await openMenu(mounted.host, "Alpha: First Post");
      await clickEdit(mounted.host);

      // Exactly one fresh read of the row's file, for the currently
      // selected repository.
      const readsAfter = made.calls.filter((c) => c.path === "alpha.md").length;
      expect(readsAfter).toBe(readsBefore + 1);
      const lastRead = made.calls[made.calls.length - 1];
      expect(lastRead).toEqual({ owner: "octo", repo: "blog", path: "alpha.md" });

      // The editor shows the real loaded content (the body with front
      // matter parsed away) and the server-returned blob SHA, retained
      // for phase 4. The header Preview control is the working
      // Write/Preview toggle (task 4.2); Publish and the toolbar remain
      // visibly disabled until their later tasks.
      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();
      expect(
        editor!.querySelector("textarea.article-editor-canvas")!.value,
      ).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(
        editor!.querySelector(".article-editor-title-input")!.value,
      ).toBe("Alpha: First Post");
      expect(
        editor!.querySelector(".article-editor-status-pill")!.textContent,
      ).toBe("Draft");
      expect(
        editor!.querySelector(".article-editor-sha")!.textContent,
      ).toContain("sha-x");
      // The header Preview control is now the working Write/Preview
      // segmented toggle (task 4.2): enabled, with Write the initial mode.
      expect(modeButton(editor!, "Preview").disabled).toBe(false);
      expect(modeButton(editor!, "Preview").getAttribute("aria-pressed")).toBe("false");
      expect(modeButton(editor!, "Write").getAttribute("aria-pressed")).toBe("true");
      expect(
        editor!.querySelector(".article-editor-publish-primary")!.disabled,
      ).toBe(true);
      expect(
        Array.from(editor!.querySelectorAll(".article-editor-tool")).every(
          (button) => (button as HTMLButtonElement).disabled,
        ),
      ).toBe(true);
      // Back returns to the list.
      const back = editor!.querySelector<HTMLButtonElement>(
        ".article-editor-back",
      );
      expect(back).not.toBeNull();
      await act(async () => {
        back!.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowTitles(mounted.host)).toHaveLength(4);
    } finally {
      mounted.unmount();
    }
  });

  it("a stale edit read is never displayed after a repository switch", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferReadFor: "octo/blog/alpha.md",
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toHaveLength(4);

      // Start an Edit whose file read is still in flight...
      await openMenu(mounted.host, "Alpha: First Post");
      await clickEdit(mounted.host);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();

      // ...and switch repositories before the read settles.
      await selectRepo(mounted.host, "octo", "journal");
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // Now settle the stale read: it must not surface anywhere.
      made.resolveDeferredRead("octo/blog/alpha.md");
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(mounted.host.querySelector(".article-notice")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("a folder read yields a safe notice instead of an editor", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      readAsDirectoryFor: "octo/blog/alpha.md",
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openMenu(mounted.host, "Alpha: First Post");
      await clickEdit(mounted.host);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(mounted.host.querySelector(".article-notice")?.textContent).toBe(
        '"alpha.md" is a folder, not a file — there is nothing to edit.',
      );
    } finally {
      mounted.unmount();
    }
  });

  it("a failed edit read shows a safe notice", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      readRejectFor: "octo/blog/alpha.md",
      readRejectDetail: {
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub is temporarily unavailable.",
        retryable: true,
        status: 502,
      },
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openMenu(mounted.host, "Alpha: First Post");
      await clickEdit(mounted.host);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(mounted.host.querySelector(".article-notice")?.textContent).toBe(
        "GitHub is temporarily unavailable.",
      );
    } finally {
      mounted.unmount();
    }
  });
});

describe("dashboard states and recovery (task 3.4)", () => {
  it("shows a bounded skeleton while the listing is in flight, then replaces it with rows", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      deferListingFor: "octo/blog/<root>",
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const skeletons = mounted.host.querySelectorAll(".article-row-skeleton");
      expect(skeletons.length).toBeGreaterThan(0);
      expect(skeletons.length).toBeLessThanOrEqual(8);
      for (const s of Array.from(skeletons)) {
        expect(s.textContent).toBe("");
      }
      expect(rowTitles(mounted.host)).toEqual([]);

      await act(async () => {
        made.resolveDeferredListing("octo/blog/<root>");
      });
      await flush();
      expect(
        mounted.host.querySelectorAll(".article-row-skeleton"),
      ).toHaveLength(0);
      expect(rowTitles(mounted.host)).toHaveLength(4);
    } finally {
      mounted.unmount();
    }
  });

  it("shows No articles yet with a working New Article CTA in an empty repository", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: {},
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      expect(mounted.host.querySelector(".article-empty p")?.textContent).toBe(
        "No articles yet",
      );
      const cta = Array.from(
        mounted.host.querySelectorAll<HTMLButtonElement>(".article-cta"),
      ).find((b) => b.textContent?.trim() === "New Article");
      expect(cta).not.toBeUndefined();
      await act(async () => {
        cta!.click();
      });
      await flush();
      // The existing create form opens with its fields.
      const form = mounted.host.querySelector(".article-new-form");
      expect(form).not.toBeNull();
      expect(form!.querySelectorAll("input").length).toBeGreaterThanOrEqual(3);
    } finally {
      mounted.unmount();
    }
  });

  it("keeps an empty read-only repository write-free with the clear reason", async () => {
    const readOnly = { ...BLOG, canWrite: false };
    const made = makeContentClient({
      repos: [readOnly],
      files: {},
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      expect(mounted.host.querySelector(".article-empty p")?.textContent).toBe(
        "No articles yet",
      );
      expect(mounted.host.querySelector(".article-empty .article-cta")).toBeNull();
      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      const reasonId = toggle.getAttribute("aria-describedby");
      expect(document.getElementById(reasonId!)?.textContent).toBe(
        "This repository is read-only for you.",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("shows one working onboarding CTA when no repositories exist", async () => {
    let connectCalls = 0;
    const client: ApiClient = {
      getSession: () =>
        Promise.resolve({
          state: {
            connected: true,
            user: { login: "octo-tester", name: "Octo Tester" },
          },
        }),
      listRepositories: () => Promise.resolve([]),
      connectGithub: () => {
        connectCalls += 1;
      },
      disconnectGithub: () => Promise.resolve(undefined),
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);

      const empty = mounted.host.querySelector(".article-no-repos");
      expect(empty).not.toBeNull();
      expect(empty!.querySelector("h2")?.textContent).toBe(
        "No repositories connected",
      );
      expect(empty!.querySelector("p")?.textContent).toBe(
        "Connect your GitHub account to see your repositories here.",
      );
      // One CTA across the dashboard, and it is the onboarding action.
      const ctas = mounted.host.querySelectorAll(".article-cta");
      expect(ctas.length).toBe(1);
      const cta = ctas[0] as HTMLButtonElement;
      expect(cta.textContent).toBe("Connect GitHub");
      await act(async () => {
        cta.click();
      });
      expect(connectCalls).toBe(1);
    } finally {
      mounted.unmount();
    }
  });

  it("shows the revoked-access banner with a working reconnect action and blocks create", async () => {
    const REVOKE: ErrorDetail = {
      code: "REPO_NOT_ALLOWED",
      message: "Repository access was revoked.",
      retryable: false,
      status: 403,
    };
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: JOURNAL_FILES,
      sessionWithToken: true,
    });
    let connectCalls = 0;
    const client: ApiClient = {
      ...made.client,
      connectGithub: () => {
        connectCalls += 1;
      },
      readContent(owner: string, repo: string, path: string) {
        if (owner === "octo" && repo === "blog" && path === "") {
          return Promise.reject(new ApiError(REVOKE));
        }
        return made.client.readContent(owner, repo, path);
      },
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      // Distinct banner (not the generic error banner), no stale rows.
      const revoked = mounted.host.querySelector(".article-revoked");
      expect(revoked).not.toBeNull();
      expect(revoked!.getAttribute("role")).toBe("alert");
      expect(revoked!.querySelector("h2")?.textContent).toBe(
        "Access to this repository was revoked",
      );
      expect(revoked!.querySelector("p")?.textContent).toBe(
        "Your connection no longer has access to octo/blog. Reconnect to restore access.",
      );
      expect(mounted.host.querySelector(".article-error")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);

      // Create is blocked while access is revoked, even though the
      // repository list still reports canWrite for octo/blog.
      const toggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      const reasonId = toggle.getAttribute("aria-describedby");
      expect(document.getElementById(reasonId!)?.textContent).toBe(
        "Repository access was revoked \u2014 reconnect to create articles.",
      );

      // Reconnect works through the existing connection flow.
      const reconnect = revoked!.querySelector<HTMLButtonElement>(".article-cta");
      expect(reconnect?.textContent).toBe("Reconnect");
      await act(async () => {
        reconnect!.click();
      });
      expect(connectCalls).toBe(1);
      expect(made.createCalls.length).toBe(0);

      // Selecting another repository recovers: the revoked state is
      // scoped to the repository that produced it.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-revoked")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      const journalToggle = mounted.host.querySelector(
        ".article-new-toggle",
      ) as HTMLButtonElement;
      expect(journalToggle.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("shows Retry on a retryable article read error and re-issues the request", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      failFile: "octo/blog/<root>",
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const error = mounted.host.querySelector(".article-error");
      expect(error).not.toBeNull();
      expect(error!.getAttribute("role")).toBe("alert");
      expect(error!.querySelector("h2")?.textContent).toBe(
        "Could not load articles",
      );
      expect(error!.querySelector("p")?.textContent).toBe(
        "GitHub is temporarily unavailable.",
      );
      expect(rowTitles(mounted.host)).toEqual([]);

      const retry = error!.querySelector<HTMLButtonElement>("button");
      expect(retry?.textContent).toBe("Try again");
      const callsBefore = made.calls.length;
      await act(async () => {
        retry!.click();
      });
      await flush();
      // The retry re-issued the article request; the fixture keeps
      // failing, so the banner stays (no partial rows, no fake success).
      expect(made.calls.length).toBe(callsBefore + 1);
      expect(mounted.host.querySelector(".article-error p")?.textContent).toBe(
        "GitHub is temporarily unavailable.",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("hides Retry when the article read error is not retryable", async () => {
    const NOT_RETRYABLE: ErrorDetail = {
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub is temporarily unavailable.",
      retryable: false,
      status: 503,
    };
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const client: ApiClient = {
      ...made.client,
      readContent(owner: string, repo: string, path: string) {
        if (owner === "octo" && repo === "blog" && path === "") {
          return Promise.reject(new ApiError(NOT_RETRYABLE));
        }
        return made.client.readContent(owner, repo, path);
      },
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      const error = mounted.host.querySelector(".article-error");
      expect(error).not.toBeNull();
      expect(error!.querySelector("button")).toBeNull();
      expect(error!.querySelector("p")?.textContent).toBe(
        "GitHub is temporarily unavailable.",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("shows Retry on a retryable repository-list error and recovers the list", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    let listCalls = 0;
    const client: ApiClient = {
      ...made.client,
      listRepositories() {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.reject(
            new ApiError({
              code: "GITHUB_UNAVAILABLE",
              message: "GitHub is temporarily unavailable.",
              retryable: true,
              status: 502,
            }),
          );
        }
        return made.client.listRepositories();
      },
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);

      const error = mounted.host.querySelector(".article-repo-error");
      expect(error).not.toBeNull();
      expect(error!.getAttribute("role")).toBe("alert");
      expect(error!.querySelector("h2")?.textContent).toBe(
        "Could not load repositories",
      );
      expect(error!.querySelector("p")?.textContent).toBe(
        "GitHub is temporarily unavailable.",
      );
      const retry = error!.querySelector<HTMLButtonElement>(".article-cta");
      expect(retry?.textContent).toBe("Try again");

      await act(async () => {
        retry!.click();
      });
      await flush();
      expect(listCalls).toBe(2);
      expect(mounted.host.querySelector(".article-repo-error")).toBeNull();
      expect(mounted.host.querySelector(".repo-area select")).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("hides Retry when the repository-list error is not retryable", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const client: ApiClient = {
      ...made.client,
      listRepositories: () =>
        Promise.reject(
          new ApiError({
            code: "GITHUB_UNAVAILABLE",
            message: "GitHub is temporarily unavailable.",
            retryable: false,
            status: 503,
          }),
        ),
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);

      const error = mounted.host.querySelector(".article-repo-error");
      expect(error).not.toBeNull();
      expect(error!.querySelector("button")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a deferred read that settles with an error after the repository switches never shows that error in the new view", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: JOURNAL_FILES,
      deferListingFor: "octo/blog/<root>",
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      // The blog read is genuinely in flight: the bounded skeleton
      // holds, no real rows have settled yet, and no error exists.
      expect(
        mounted.host.querySelectorAll(".article-row:not(.article-row-skeleton)"),
      ).toHaveLength(0);
      expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();
      expect(mounted.host.querySelector(".article-error")).toBeNull();

      // Switch to the journal while the blog read is still pending. The
      // journal settles immediately, so its rows appear under its label.
      await selectRepo(mounted.host, "octo", "journal");
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // The old blog read now settles with a retryable GitHub failure. It
      // must be dropped: no blog error or revoked banner, no stale retry
      // affordance, and the journal rows stand.
      await act(async () => {
        made.rejectDeferredListing("octo/blog/<root>");
      });
      await flush();

      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      expect(mounted.host.querySelector(".article-error")).toBeNull();
      expect(mounted.host.querySelector(".article-revoked")).toBeNull();
      expect(mounted.host.querySelector(".article-error button")).toBeNull();
      expect(mounted.host.querySelector(".article-revoked button")).toBeNull();
      expect(mounted.host.querySelector(".article-list-skeleton")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("switching away from an already displayed error never shows it under the new repository label", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: JOURNAL_FILES,
    });
    const client: ApiClient = {
      ...made.client,
      readContent(owner: string, repo: string, path: string) {
        if (owner === "octo" && repo === "blog" && path === "") {
          return Promise.reject(
            new ApiError({
              code: "GITHUB_UNAVAILABLE",
              message: "GitHub is temporarily unavailable.",
              retryable: true,
              status: 502,
            }),
          );
        }
        return made.client.readContent(owner, repo, path);
      },
    };
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();

      // Switch away while the blog error is displayed: it must not
      // appear under the journal label.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-error")).toBeNull();
      expect(mounted.host.querySelector(".article-revoked")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("reports the Articles region busy while the skeleton is visible, including when an old state is masked as stale, and clears it once the current repository settles", async () => {
    const made = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferListingFor: "octo/journal/<root>",
    });
    const mounted = await renderApp(made.client);
    try {
      const region = () =>
        mounted.host.querySelector(
          'section[aria-labelledby="screen-articles-heading"]',
        );
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");

      // The blog settles immediately: rows are shown and the region is
      // not busy.
      expect(rowTitles(mounted.host)).toHaveLength(4);
      expect(region()?.getAttribute("aria-busy")).toBe("false");

      // Switch to the journal whose listing is still pending. The
      // selection commit is synchronous while the passive load effect
      // has not run yet, so the old ready blog state is masked as stale
      // behind the skeleton and the region reports busy.
      const select = mounted.host.querySelector<HTMLSelectElement>(
        ".repo-area select",
      );
      if (select === null) throw new Error("no repository select rendered");
      await act(async () => {
        select.value = "octo/journal";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();
        expect(region()?.getAttribute("aria-busy")).toBe("true");
      });

      // Let the journal load start (its listing is still pending), then
      // settle the listing: only journal rows, the skeleton is gone, and
      // the region's busy flag is cleared.
      await flush();
      await act(async () => {
        made.resolveDeferredListing("octo/journal/<root>");
      });
      await flush();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
      expect(mounted.host.querySelector(".article-list-skeleton")).toBeNull();
      expect(region()?.getAttribute("aria-busy")).toBe("false");
    } finally {
      mounted.unmount();
    }
  });
});

describe("article rows — primary action and keyboard contract (task 3.5)", () => {
  const READONLY: Repository = {
    owner: "octo",
    name: "readonly",
    contentRoot: "",
    canRead: true,
    canWrite: false,
    private: false,
  };

  const READONLY_FILES: Record<string, string> = {
    "octo/readonly/alpha.md": BLOG_FILES["octo/blog/alpha.md"] ?? "",
  };

  function rowActions(host: HTMLElement): HTMLButtonElement[] {
    return Array.from(
      host.querySelectorAll<HTMLButtonElement>(".article-row-action"),
    );
  }

  function rowMenuToggle(action: HTMLElement): HTMLButtonElement {
    const toggle = action
      .closest(".article-row")
      ?.querySelector<HTMLButtonElement>(".article-menu-toggle");
    if (toggle === null) throw new Error("no ⋯ menu toggle in row");
    return toggle;
  }

  async function focusElement(element: HTMLElement): Promise<void> {
    await act(async () => {
      element.focus();
    });
  }

  async function pressKey(element: HTMLElement, key: string): Promise<void> {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await flush();
  }

  function countCalls(
    calls: Array<{ owner: string; repo: string; path: string }>,
    path: string,
  ): number {
    return calls.filter((call) => call.path === path).length;
  }

  // DOMPosition.FOLLOWING — happy-dom does not expose the Node constants.
  const FOLLOWING = 0x04;
  function precedes(a: HTMLElement, b: HTMLElement): boolean {
    return (a.compareDocumentPosition(b) & FOLLOWING) !== 0;
  }

  async function openLoadedBlog(
    mounted: Awaited<ReturnType<typeof renderApp>>,
  ): Promise<void> {
    await openArticles(mounted.host);
    await selectRepo(mounted.host, "octo", "blog");
  }

  function tabButton(host: HTMLElement, label: string): HTMLButtonElement {
    const found = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((tab) => (tab.textContent ?? "").includes(label));
    if (found === undefined) throw new Error(`no tab labeled ${label}`);
    return found;
  }

  async function pressTabKey(
    host: HTMLElement,
    tab: HTMLButtonElement,
    key: string,
  ): Promise<void> {
    tab.focus();
    await act(async () => {
      tab.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await flush();
  }

  async function setQuery(host: HTMLElement, value: string): Promise<void> {
    const el = host.querySelector<HTMLInputElement>("input[type='search']");
    if (el === null) throw new Error("no search input rendered");
    // React's controlled-input value tracker swallows a direct `el.value =`
    // assignment; the native prototype setter keeps the tracker stale so
    // the dispatched input event reaches onChange.
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) throw new Error("no native input value setter");
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  function makeBackClient(
    listings: string[][],
    files: Record<string, string>,
  ): ApiClient {
    let listingIndex = 0;
    return {
      getSession: () => Promise.resolve(CONNECTED),
      listRepositories: () => Promise.resolve([BLOG]),
      readContent(owner: string, repo: string, path: string): Promise<ContentResult> {
        if (path === "") {
          const names = listings[listingIndex++];
          return Promise.resolve({
            type: "directory",
            path: "",
            children: names.map((name) => ({
              type: "file" as const,
              name,
              sha: "sha-s",
              size: 1,
            })),
          });
        }
        const content = files[`${owner}/${repo}/${path}`] ?? "";
        return Promise.resolve({
          type: "file",
          path,
          content,
          sha: "sha-x",
          size: content.length,
        });
      },
    } as unknown as ApiClient;
  }

  it("every row's primary action is a real focusable button, with the ⋯ menu as a separate sibling (no nested interactive elements, no roving tabindex)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      const actions = rowActions(mounted.host);
      expect(actions.length).toBe(4);
      for (const action of actions) {
        // A real, natively focusable button: Enter/Space activate it
        // natively (verified by the real-browser keyboard walkthrough).
        expect(action instanceof HTMLButtonElement).toBe(true);
        expect(action.type).toBe("button");
        expect(action.disabled).toBe(false);
        // Normal tab order — no roving tabindex on the action.
        expect(action.getAttribute("tabindex")).toBeNull();
        // Accessible name names the row's article.
        expect(action.getAttribute("aria-label")).toBe(
          `Open ${action.textContent} in the editor`,
        );
        // No interactive element is nested inside the action.
        expect(
          action.querySelectorAll("button, a, input, select, textarea, [tabindex]"),
        ).toHaveLength(0);
      }

      // No tabindex anywhere inside the rows.
      expect(mounted.host.querySelectorAll(".article-row [tabindex]")).toHaveLength(0);

      // Per row: the action precedes its ⋯ menu sibling, and row i's menu
      // toggle precedes row i+1's action — i.e. Tab reaches each row's
      // action and menu in displayed order.
      for (let i = 0; i < actions.length; i += 1) {
        const toggle = rowMenuToggle(actions[i]);
        // The menu is a separate sibling control, not nested in the action.
        expect(toggle instanceof HTMLButtonElement).toBe(true);
        expect(actions[i].contains(toggle)).toBe(false);
        expect(precedes(actions[i], toggle)).toBe(true);
        // The only interactive element in the closed menu region is the toggle.
        const menuRegion = toggle.closest(".article-row-menu")!;
        expect(
          menuRegion.querySelectorAll("button, a, input, select, textarea"),
        ).toHaveLength(1);
        if (i + 1 < actions.length) {
          expect(precedes(toggle, actions[i + 1])).toBe(true);
        }
      }
    } finally {
      mounted.unmount();
    }
  });

  it("ArrowDown/ArrowUp move focus between displayed rows and hold at the boundaries (no wrap, no scroll, no menu interaction)", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
        "Gamma: No Date",
        "no-title",
      ]);

      const actions = rowActions(mounted.host);
      expect(actions.length).toBe(4);
      await focusElement(actions[0]);
      expect(document.activeElement).toBe(actions[0]);
      const scrollBefore = window.scrollY;

      await pressKey(actions[0], "ArrowDown");
      expect(document.activeElement).toBe(actions[1]);
      await pressKey(actions[1], "ArrowDown");
      expect(document.activeElement).toBe(actions[2]);
      await pressKey(actions[2], "ArrowDown");
      expect(document.activeElement).toBe(actions[3]);
      // Last visible row: the boundary holds — no wrap to the first row.
      await pressKey(actions[3], "ArrowDown");
      expect(document.activeElement).toBe(actions[3]);

      await pressKey(actions[3], "ArrowUp");
      expect(document.activeElement).toBe(actions[2]);
      await pressKey(actions[2], "ArrowUp");
      expect(document.activeElement).toBe(actions[1]);
      await pressKey(actions[1], "ArrowUp");
      expect(document.activeElement).toBe(actions[0]);
      // First visible row: the boundary holds — no wrap to the last row.
      await pressKey(actions[0], "ArrowUp");
      expect(document.activeElement).toBe(actions[0]);

      expect(window.scrollY).toBe(scrollBefore);
      // Row arrow keys never open or close a menu.
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("arrow movement follows the currently filtered and sorted visible rows", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      // Filter to the three rows whose visible text contains "post" —
      // Gamma is hidden, so it must not be reachable by arrow keys.
      await setQuery(mounted.host, "post");
      expect(rowTitles(mounted.host)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
        "no-title",
      ]);

      const actions = rowActions(mounted.host);
      expect(actions.length).toBe(3);
      await focusElement(actions[0]);
      await pressKey(actions[0], "ArrowDown");
      expect(document.activeElement).toBe(actions[1]);
      expect(actions[1].textContent).toBe("Alpha: First Post");
      await pressKey(actions[1], "ArrowDown");
      expect(document.activeElement).toBe(actions[2]);
      expect(actions[2].textContent).toBe("no-title");
      // Boundary at the last visible row — the hidden Gamma is never
      // skipped over, and the position does not wrap.
      await pressKey(actions[2], "ArrowDown");
      expect(document.activeElement).toBe(actions[2]);
      // Back up to the first visible row, then hold there.
      await pressKey(actions[2], "ArrowUp");
      expect(document.activeElement).toBe(actions[1]);
      await pressKey(actions[1], "ArrowUp");
      expect(document.activeElement).toBe(actions[0]);
      await pressKey(actions[0], "ArrowUp");
      expect(document.activeElement).toBe(actions[0]);
    } finally {
      mounted.unmount();
    }
  });

  it("the primary action opens its article through the Task 3.3 read and SHA handoff (native Enter/Space on a real button)", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted);

      const actions = rowActions(mounted.host);
      // A real <button> with a click handler: Enter/Space activate it
      // natively (verified by the real-browser keyboard walkthrough).
      expect(actions[1] instanceof HTMLButtonElement).toBe(true);

      const alphaReadsBefore = countCalls(made.calls, "alpha.md");
      await act(async () => {
        actions[1].click();
      });
      await flush();

      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();
      expect(
        editor!.querySelector("textarea.article-editor-canvas")!.value,
      ).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(editor!.querySelector(".article-editor-sha")?.textContent).toContain("sha-x");
      expect(countCalls(made.calls, "alpha.md")).toBe(alphaReadsBefore + 1);
      // Opening the editor places focus sensibly: on the Back control.
      const back = editor!.querySelector<HTMLButtonElement>(".article-editor-back");
      expect(back).not.toBeNull();
      expect(document.activeElement).toBe(back);

      // Back, then open a second row the same way.
      await act(async () => {
        back!.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();

      const betaReadsBefore = countCalls(made.calls, "beta.md");
      await act(async () => {
        rowActions(mounted.host)[0].click();
      });
      await flush();
      const editor2 = mounted.host.querySelector(".article-editor");
      expect(editor2).not.toBeNull();
      expect(
        editor2!.querySelector("textarea.article-editor-canvas")!.value,
      ).toBe(
        "Beta body with **bold** and a [link](https://example.com/a) plus ![image](https://example.com/i.png) text.\n",
      );
      expect(countCalls(made.calls, "beta.md")).toBe(betaReadsBefore + 1);
    } finally {
      mounted.unmount();
    }
  });

  it("row arrows never touch the ⋯ menu, and menu keys never move row focus", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const actions = rowActions(mounted.host);

      // Arrows on the ⋯ toggle (menu closed) do nothing: no menu opens and
      // focus does not move.
      const toggle = rowMenuToggle(actions[0]);
      await focusElement(toggle);
      await pressKey(toggle, "ArrowDown");
      expect(document.activeElement).toBe(toggle);
      expect(mounted.host.querySelector(".article-menu")).toBeNull();

      // Open the menu: focus lands on the single Edit item.
      await act(async () => {
        toggle.click();
      });
      await flush();
      const item = mounted.host.querySelector(".article-menu-item")!;
      expect(document.activeElement).toBe(item);

      // Arrow keys inside the menu are the menu's own business: the item
      // keeps focus, and no row action gains it.
      await pressKey(item, "ArrowDown");
      expect(document.activeElement).toBe(item);

      // A row action's arrow moves to the next row even while a menu is
      // open — and leaves that menu open.
      await focusElement(actions[1]);
      await pressKey(actions[1], "ArrowDown");
      expect(document.activeElement).toBe(actions[2]);
      expect(
        mounted.host.querySelector(".article-menu")?.querySelector(".article-menu-item"),
      ).not.toBeNull();

      // Escape (from inside the menu) closes it and returns focus to the
      // toggle; row focus is left where the user put it.
      await pressKey(item, "Escape");
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
      expect(document.activeElement).toBe(toggle);
    } finally {
      mounted.unmount();
    }
  });

  it("Back to articles re-lists and restores focus to the originating row", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted);
      const actions = rowActions(mounted.host);
      await act(async () => {
        actions[1].click(); // Alpha
      });
      await flush();
      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();

      const listingsBefore = countCalls(made.calls, "");
      await act(async () => {
        editor!.querySelector(".article-editor-back")!.click();
      });
      await flush();

      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      // The list was re-fetched on the way back...
      expect(countCalls(made.calls, "")).toBe(listingsBefore + 1);
      // ...and focus returned to the originating row's action.
      const alphaRow = rowFor(mounted.host, "Alpha: First Post");
      expect(alphaRow).not.toBeNull();
      expect(document.activeElement).toBe(
        alphaRow!.querySelector(".article-row-action"),
      );
    } finally {
      mounted.unmount();
    }
  });

  it("Back falls back to the first visible row when the originating row no longer exists", async () => {
    // The listing changes while the editor is open: alpha.md disappears,
    // so focus goes to the first remaining row (beta's action).
    const client = makeBackClient(
      [["alpha.md", "beta.md"], ["beta.md"]],
      BLOG_FILES,
    );
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const actions = rowActions(mounted.host);
      expect(actions.map((action) => action.textContent)).toEqual([
        "Beta: Second Post",
        "Alpha: First Post",
      ]);
      await act(async () => {
        actions[1].click(); // Alpha
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();

      await act(async () => {
        mounted.host.querySelector(".article-editor-back")!.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      const after = rowActions(mounted.host);
      expect(after.length).toBe(1);
      expect(document.activeElement).toBe(after[0]);
    } finally {
      mounted.unmount();
    }
  });

  it("Back falls back to the search field when no row is visible", async () => {
    const client = makeBackClient([["alpha.md"], []], BLOG_FILES);
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const actions = rowActions(mounted.host);
      expect(actions.length).toBe(1);
      await act(async () => {
        actions[0].click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();

      await act(async () => {
        mounted.host.querySelector(".article-editor-back")!.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowActions(mounted.host)).toHaveLength(0);
      const search = mounted.host.querySelector(".article-search-input");
      expect(document.activeElement).toBe(search);
    } finally {
      mounted.unmount();
    }
  });

  it("read-only repositories still permit opening articles (action enabled and functional)", async () => {
    const made = makeContentClient({ repos: [READONLY], files: READONLY_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "readonly");
      const actions = rowActions(mounted.host);
      expect(actions.length).toBe(1);
      // Opening is a read: enabled even though the session cannot write.
      expect(actions[0].disabled).toBe(false);
      await act(async () => {
        actions[0].click();
      });
      await flush();
      const editor = mounted.host.querySelector(".article-editor");
      expect(editor).not.toBeNull();
      expect(
        editor!.querySelector("textarea.article-editor-canvas")!.value,
      ).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(editor!.querySelector(".article-editor-sha")?.textContent).toContain("sha-x");
    } finally {
      mounted.unmount();
    }
  });

  it("arrow keys on the search field and filter tabs do not move row focus", async () => {
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);

      const search = mounted.host.querySelector<HTMLInputElement>(".article-search-input");
      expect(search).not.toBeNull();
      await focusElement(search!);
      await pressKey(search!, "ArrowDown");
      expect(document.activeElement).toBe(search);

      const firstTab = tabButton(mounted.host, "All");
      await pressTabKey(mounted.host, firstTab, "ArrowDown");
      expect(document.activeElement).toBe(firstTab);

      // No row gained focus, and no menu opened.
      expect(
        document.activeElement?.classList.contains("article-row-action"),
      ).toBe(false);
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

/**
 * Article editor — Task 4.1 layout (design §5.4).
 *
 * The editor is the main content experience inside the shell: real file
 * content and blob SHA handed off by the dashboard, front matter parsed by
 * the shared module, an honest header (the Preview control is the working
 * Write/Preview toggle from task 4.2; Publish is visibly disabled until its
 * task lands), the approved initial toolbar, and a collapsible
 * Details/SEO/Options inspector — inline column on desktop, focus-trapped
 * overlay below 1024px. Layout overflow and theme contrast are asserted in
 * Playwright against the real styles; these tests pin the DOM contract.
 */
describe("article editor — Task 4.1 layout, inspector, and honest controls", () => {
  // This happy-dom environment exposes no window.localStorage; the component
  // degrades to viewport defaults without it, so persistence could never be
  // exercised. Install an in-memory stand-in that the component's
  // window.localStorage lookups resolve against for the duration of a test.
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    };
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  async function focusElement(element: HTMLElement): Promise<void> {
    await act(async () => {
      element.focus();
    });
  }

  async function pressKey(
    element: HTMLElement,
    key: string,
    shiftKey = false,
  ): Promise<void> {
    await act(async () => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }),
      );
    });
    await flush();
  }

  async function openLoadedBlog(mounted: { host: HTMLElement }): Promise<void> {
    await openArticles(mounted.host);
    await selectRepo(mounted.host, "octo", "blog");
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
    if (primary === null) throw new Error("row has no primary action");
    await act(async () => {
      primary.click();
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    if (editor === null) throw new Error("editor did not render");
    return editor;
  }

  function inspectorOf(editor: HTMLElement): HTMLElement {
    const inspector = editor.querySelector<HTMLElement>(".article-editor-inspector");
    if (inspector === null) throw new Error("no inspector rendered");
    return inspector;
  }

  function inspectorToggle(editor: HTMLElement): HTMLButtonElement {
    const toggle = editor.querySelector<HTMLButtonElement>(".article-editor-inspector-toggle");
    if (toggle === null) throw new Error("no inspector toggle rendered");
    return toggle;
  }

  function tabOf(editor: HTMLElement, label: string): HTMLButtonElement {
    const tab = Array.from(editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (t) => t.textContent?.trim() === label,
    );
    if (tab === undefined) throw new Error(`no ${label} tab`);
    return tab;
  }

  function panelOf(editor: HTMLElement, label: string): HTMLElement {
    const panel = Array.from(editor.querySelectorAll<HTMLElement>('[role="tabpanel"]')).find(
      (p) => p.getAttribute("aria-label") === label,
    );
    if (panel === undefined) throw new Error(`no ${label} panel`);
    return panel;
  }

  function editorGrid(editor: HTMLElement): HTMLElement {
    const grid = editor.querySelector<HTMLElement>(".article-editor-grid");
    if (grid === null) throw new Error("no editor grid rendered");
    return grid;
  }

  it("renders a published file with real data and the honest header (desktop)", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");

      // Task 3.5 focus contract: focus lands on Back when the editor opens.
      const back = editor.querySelector<HTMLButtonElement>(".article-editor-back");
      expect(back).not.toBeNull();
      expect(document.activeElement).toBe(back);

      // Breadcrumb: Articles / title.
      const crumbs = Array.from(
        editor.querySelectorAll<HTMLElement>(
          ".article-editor-crumb, .article-editor-crumb-title",
        ),
      ).map((c) => c.textContent ?? "");
      expect(crumbs).toEqual(["Articles", "Beta: Second Post"]);

      // Truthful status pill from the front matter.
      const pill = editor.querySelector<HTMLElement>(".article-editor-status-pill");
      expect(pill).not.toBeNull();
      expect(pill!.textContent).toBe("Published");
      expect(pill!.className).toContain("article-editor-status-pill--published");

      // Save-status area is honest: read-only until the save tasks land.
      const saveStatus = editor.querySelector<HTMLElement>(".article-editor-save-status");
      expect(saveStatus).not.toBeNull();
      expect(saveStatus!.getAttribute("role")).toBe("status");
      expect(saveStatus!.textContent).toContain("Read-only");

      // Title input: labeled, prominent, real value, read-only at this stage.
      const title = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
      expect(title).not.toBeNull();
      expect(title!.value).toBe("Beta: Second Post");
      expect(title!.readOnly).toBe(true);
      const label = editor.querySelector<HTMLLabelElement>(`.article-editor-title-label`);
      expect(label).not.toBeNull();
      expect(label!.getAttribute("for")).toBe(title!.id);

      // Canvas: the actual file body (front matter stripped), read-only.
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas).not.toBeNull();
      expect(canvas!.value).toBe(
        "Beta body with **bold** and a [link](https://example.com/a) plus ![image](https://example.com/i.png) text.\n",
      );
      expect(canvas!.readOnly).toBe(true);
      expect(canvas!.getAttribute("aria-label")).toContain("beta.md");

      // The blob SHA is retained and displayed for the later save work.
      const sha = editor.querySelector<HTMLElement>(".article-editor-sha");
      expect(sha).not.toBeNull();
      expect(sha!.textContent).toContain("sha-x");
      expect(sha!.textContent).toContain("retained");

      // Dashboard chrome is gone: the editor is the main content experience.
      expect(mounted.host.querySelector(".article-search-input")).toBeNull();
      expect(mounted.host.querySelector(".article-menu-toggle")).toBeNull();
      expect(mounted.host.querySelector(".article-row")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a draft file shows the Draft pill, and the canvas holds the body from the shared front-matter parse", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      const pill = editor.querySelector<HTMLElement>(".article-editor-status-pill");
      expect(pill).not.toBeNull();
      expect(pill!.textContent).toBe("Draft");
      expect(pill!.className).toContain("article-editor-status-pill--draft");

      const title = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
      expect(title!.value).toBe("Alpha: First Post");

      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas!.value).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
    } finally {
      mounted.unmount();
    }
  });

  it("a file without a title shows an empty title field (with the Untitled placeholder) and the file name in the breadcrumb", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "no-title");

      const crumbTitle = editor.querySelector<HTMLElement>(".article-editor-crumb-title");
      expect(crumbTitle).not.toBeNull();
      expect(crumbTitle!.textContent).toBe("no-title");

      // Task 4.3: the input holds the editable title — empty when the file
      // has none — with the "Untitled" placeholder, never a silent fallback
      // that would be saved as a title.
      const title = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
      expect(title!.value).toBe("");
      expect(title!.getAttribute("placeholder")).toBe("Untitled");

      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas!.value).toBe("Body of a post with no front-matter title.\n");
    } finally {
      mounted.unmount();
    }
  });

  it("Publish/Save stay disabled with the session's honest denial reason when no CSRF token is available; the caret split and toolbar stay placeholders; Preview is the working Write/Preview toggle", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");

      // Preview (task 4.2) is the working Write/Preview segmented toggle:
      // an enabled button, not a disabled placeholder.
      expect(modeButton(editor, "Preview").disabled).toBe(false);
      expect(modeButton(editor, "Write").disabled).toBe(false);
      expect(modeButton(editor, "Write").getAttribute("aria-pressed")).toBe("true");

      // Task 4.3: without a usable CSRF token, Save and Publish are
      // disabled with the honest session denial reason (no token means no
      // protected write request may be issued); the advanced-options
      // caret remains the later-task placeholder.
      const save = editor.querySelector<HTMLButtonElement>(".article-editor-save");
      const publish = editor.querySelector<HTMLButtonElement>(".article-editor-publish-primary");
      const caret = editor.querySelector<HTMLButtonElement>(".article-editor-publish-caret");
      expect(save).not.toBeNull();
      expect(publish).not.toBeNull();
      expect(caret).not.toBeNull();
      expect(save!.disabled).toBe(true);
      expect(publish!.disabled).toBe(true);
      expect(caret!.disabled).toBe(true);
      expect(save!.getAttribute("title")).toBe(
        "Saving requires a connected session with write access.",
      );
      expect(publish!.getAttribute("title")).toBe(
        "Saving requires a connected session with write access.",
      );
      expect(caret!.getAttribute("title")).toContain("later update");
      expect(caret!.getAttribute("aria-label")).not.toBeNull();

      // Exactly the approved initial toolbar: Bold, Italic, Insert Link,
      // Insert Image — all held disabled by the editability guards in this
      // scenario (no deferred full toolbar).
      const toolbar = editor.querySelector<HTMLElement>(".article-editor-toolbar");
      expect(toolbar).not.toBeNull();
      expect(toolbar!.getAttribute("role")).toBe("toolbar");
      const tools = Array.from(toolbar!.querySelectorAll<HTMLButtonElement>("button"));
      expect(tools.map((t) => t.textContent?.trim())).toEqual([
        "Bold",
        "Italic",
        "Insert Link",
        "Insert Image",
      ]);
      for (const tool of tools) {
        expect(tool.disabled).toBe(true);
        expect(tool.getAttribute("title")).not.toBeNull();
      }
      // Task 6.1: Insert Image is no longer a permanently-disabled
      // placeholder — it opens the Insert Image dialog — but it keeps the
      // same editability guards as the rest of the toolbar, so in this
      // tokenless scenario it stays disabled with the same honest
      // session-denial reason as Save/Publish.
      expect(tools[3].getAttribute("title")).toBe(
        "Saving requires a connected session with write access.",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("inspector tabs switch Details/SEO/Options, and only the active panel is visible", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const inspector = inspectorOf(editor);

      // The inspector is a labeled region on desktop.
      expect(inspector.getAttribute("role")).toBe("complementary");
      expect(inspector.getAttribute("aria-label")).toBe("Article inspector");
      expect(inspector.hasAttribute("hidden")).toBe(false);

      // Details is selected by default; SEO/Options panels are hidden.
      expect(tabOf(editor, "Details").getAttribute("aria-selected")).toBe("true");
      expect(tabOf(editor, "SEO").getAttribute("aria-selected")).toBe("false");
      expect(tabOf(editor, "Options").getAttribute("aria-selected")).toBe("false");
      expect(panelOf(editor, "Details").hasAttribute("hidden")).toBe(false);
      expect(panelOf(editor, "SEO").hasAttribute("hidden")).toBe(true);
      expect(panelOf(editor, "Options").hasAttribute("hidden")).toBe(true);

      // Details hosts the live task 4.5 fields; SEO/Options remain
      // clearly labeled structural placeholders.
      expect(panelOf(editor, "Details").textContent).toContain("Description");
      expect(panelOf(editor, "Details").textContent).toContain("Slug");
      expect(panelOf(editor, "Details").textContent).toContain("Tags");
      expect(panelOf(editor, "SEO").textContent).toContain("later update");
      expect(panelOf(editor, "Options").textContent).toContain("later update");

      // Tabs are wired to their panels and switching is truthful.
      expect(tabOf(editor, "SEO").getAttribute("aria-controls")).toBe(
        panelOf(editor, "SEO").id,
      );
      await act(async () => {
        tabOf(editor, "SEO").click();
      });
      await flush();
      expect(tabOf(editor, "SEO").getAttribute("aria-selected")).toBe("true");
      expect(tabOf(editor, "Details").getAttribute("aria-selected")).toBe("false");
      expect(panelOf(editor, "SEO").hasAttribute("hidden")).toBe(false);
      expect(panelOf(editor, "Details").hasAttribute("hidden")).toBe(true);

      await act(async () => {
        tabOf(editor, "Options").click();
      });
      await flush();
      expect(panelOf(editor, "Options").hasAttribute("hidden")).toBe(false);
      expect(panelOf(editor, "SEO").hasAttribute("hidden")).toBe(true);

      await act(async () => {
        tabOf(editor, "Details").click();
      });
      await flush();
      expect(panelOf(editor, "Details").hasAttribute("hidden")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("on desktop, collapsing the inspector expands the writing area and the choice is remembered", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const inspector = inspectorOf(editor);
      const toggle = inspectorToggle(editor);
      const grid = editorGrid(editor);

      // Desktop starts open; the writing grid is the uncollapsed variant.
      expect(inspector.hasAttribute("hidden")).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(toggle.textContent).toBe("Hide inspector");
      expect(toggle.getAttribute("aria-controls")).toBe(inspector.id);
      expect(grid.className).toBe("article-editor-grid");

      // Collapse: the grid collapses and the inspector leaves the tab order.
      await act(async () => {
        toggle.click();
      });
      await flush();
      expect(grid.className).toBe("article-editor-grid article-editor-grid--collapsed");
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(toggle.textContent).toBe("Show inspector");
      expect(window.localStorage.getItem("gitdatnote.editor.inspector.v1")).toBe("closed");

      // The remembered closed state wins on the next editor open (desktop).
    } finally {
      mounted.unmount();
    }

    const fresh = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted2 = await renderApp(fresh.client);
    try {
      await openLoadedBlog(mounted2);
      const editor = await openEditor(mounted2.host, "Alpha: First Post");
      const inspector = inspectorOf(editor);
      const toggle = inspectorToggle(editor);
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(toggle.textContent).toBe("Show inspector");
      expect(editorGrid(editor).className).toBe(
        "article-editor-grid article-editor-grid--collapsed",
      );
    } finally {
      mounted2.unmount();
    }
  });

  it("below 1024px the inspector is a focus-trapped overlay with Escape/Close dismissal and focus return", async () => {
    // Select the repository at desktop width (the repository select lives in
    // the drawer below 1024px), open the editor, then cross the breakpoint:
    // the open inspector must re-render as a modal overlay with focus inside.
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const inspector = inspectorOf(editor);
      const toggle = inspectorToggle(editor);
      const close = inspector.querySelector<HTMLButtonElement>(
        ".article-editor-inspector-close",
      );
      // Read-only fixture: the Details fields are disabled, so the last
      // focusable in the dialog is the Options tab (last placeholder).
      const optionsTab = tabOf(editor, "Options");
      if (close === null || optionsTab === null) {
        throw new Error("inspector controls missing");
      }

      // Desktop: inline inspector, open.
      expect(inspector.hasAttribute("hidden")).toBe(false);
      expect(inspector.getAttribute("role")).toBe("complementary");

      // Cross the breakpoint: the inspector becomes a modal overlay and
      // focus moves inside it (first focusable: Close).
      await act(async () => {
        window.innerWidth = 768;
        window.dispatchEvent(new Event("resize"));
      });
      await flush();
      expect(inspector.hasAttribute("hidden")).toBe(false);
      expect(inspector.getAttribute("role")).toBe("dialog");
      expect(inspector.getAttribute("aria-modal")).toBe("true");
      expect(document.activeElement).toBe(close);

      // Tab containment: Tab on the last focusable wraps to the first.
      await focusElement(optionsTab);
      await pressKey(optionsTab, "Tab");
      expect(document.activeElement).toBe(close);

      // Shift+Tab on the first focusable wraps to the last.
      await pressKey(close, "Tab", true);
      expect(document.activeElement).toBe(optionsTab);

      // Escape dismisses and returns focus to the trigger.
      await pressKey(close, "Escape");
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(document.activeElement).toBe(toggle);
      expect(window.localStorage.getItem("gitdatnote.editor.inspector.v1")).toBe("closed");

      // The Close control dismisses and returns focus the same way.
      await act(async () => {
        toggle.click();
      });
      await flush();
      expect(inspector.hasAttribute("hidden")).toBe(false);
      await act(async () => {
        close.click();
      });
      await flush();
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(document.activeElement).toBe(toggle);
    } finally {
      mounted.unmount();
    }
  });

  it("below 1024px the open inspector is a true modal: backdrop, inert background, and full restore after dismissal", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const inspector = inspectorOf(editor);
      const toggle = inspectorToggle(editor);
      const close = inspector.querySelector<HTMLButtonElement>(
        ".article-editor-inspector-close",
      );
      const back = editor.querySelector<HTMLButtonElement>(".article-editor-back");
      const header = editor.querySelector<HTMLElement>(".article-editor-header");
      const main = editor.querySelector<HTMLElement>(".article-editor-main");
      if (close === null || back === null || header === null || main === null) {
        throw new Error("editor controls missing");
      }

      await act(async () => {
        window.innerWidth = 768;
        window.dispatchEvent(new Event("resize"));
      });
      await flush();

      // Modal overlay: dialog semantics, focus inside, and a full-viewport
      // backdrop rendered between the shell and the panel.
      expect(inspector.getAttribute("role")).toBe("dialog");
      expect(inspector.getAttribute("aria-modal")).toBe("true");
      expect(inspector.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(close);
      const backdrop = mounted.host.querySelector<HTMLElement>(
        ".article-editor-inspector-backdrop",
      );
      expect(backdrop).not.toBeNull();
      expect(backdrop!.getAttribute("aria-hidden")).toBe("true");

      // The background is inert: the editor header and writing column, and
      // the tablet shell rail, leave the tab order and accessibility tree
      // while the dialog is open.
      expect(header.hasAttribute("inert")).toBe(true);
      expect(main.hasAttribute("inert")).toBe(true);
      const rail = mounted.host.querySelector<HTMLElement>(".shell-rail");
      expect(rail).not.toBeNull();
      expect(rail!.hasAttribute("inert")).toBe(true);

      // Escape dismisses; focus returns to the trigger.
      await pressKey(close, "Escape");
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(document.activeElement).toBe(toggle);

      // Inertness is lifted: background controls are available again.
      expect(header.hasAttribute("inert")).toBe(false);
      expect(main.hasAttribute("inert")).toBe(false);
      expect(rail!.hasAttribute("inert")).toBe(false);
      expect(
        mounted.host.querySelector(".article-editor-inspector-backdrop"),
      ).toBeNull();

      // Normal interaction after dismissal: Back reaches the dashboard.
      await act(async () => {
        back.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowTitles(mounted.host)).toHaveLength(4);
    } finally {
      mounted.unmount();
    }
  });

  it("a closed inspector keeps its controls out of the tab order at every width", async () => {
    // Close the inspector at desktop, then verify the closed state holds on
    // mobile (where the repository select would otherwise be drawer-only):
    // the hidden region removes every inspector control from the tab order.
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const inspector = inspectorOf(editor);
      const toggle = inspectorToggle(editor);

      await act(async () => {
        toggle.click();
      });
      await flush();
      expect(inspector.hasAttribute("hidden")).toBe(true);

      await act(async () => {
        window.innerWidth = 320;
        window.dispatchEvent(new Event("resize"));
      });
      await flush();
      // Mobile: still closed, grid collapsed, focus outside the inspector.
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(inspector.contains(document.activeElement)).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(editorGrid(editor).className).toBe(
        "article-editor-grid article-editor-grid--collapsed",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("switching repositories while the editor is open drops the old content and shows the new repository", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG, JOURNAL], files: { ...BLOG_FILES, ...JOURNAL_FILES } });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      await openEditor(mounted.host, "Beta: Second Post");

      // Switching repositories must never keep showing the old file: the
      // handoff article no longer matches the selected repository, so the
      // dashboard returns (loading, then the new repository's rows).
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      for (let i = 0; i < 20; i += 1) {
        if (mounted.host.querySelectorAll(".article-row").length > 0) break;
        await flush();
      }
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);

      // Opening the new repository's file hands off its own content and SHA.
      const editor = await openEditor(mounted.host, "Journal One");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas!.value).toBe("Journal one body.\n");
      const crumbs = Array.from(
        editor.querySelectorAll<HTMLElement>(
          ".article-editor-crumb, .article-editor-crumb-title",
        ),
      ).map((c) => c.textContent ?? "");
      expect(crumbs).toEqual(["Articles", "Journal One"]);
    } finally {
      mounted.unmount();
    }
  });

  it("Back from the Task 4.1 editor restores the list and the originating row focus", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      const back = editor.querySelector<HTMLButtonElement>(".article-editor-back");
      expect(back).not.toBeNull();

      await act(async () => {
        back!.click();
      });
      await flush();

      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowTitles(mounted.host)).toHaveLength(4);
      const row = rowFor(mounted.host, "Beta: Second Post");
      if (row === null) throw new Error("beta row missing after Back");
      const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
      expect(document.activeElement).toBe(primary);
    } finally {
      mounted.unmount();
    }
  });

  it("keeps the Articles region labelled by a heading that exists: dashboard, editor open, and after Back", async () => {
    window.innerWidth = 1024;
    const { client } = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(client);
    try {
      const region = () => mounted.host.querySelector(".screen");
      await openLoadedBlog(mounted);

      // Dashboard: the region is labelled by the visible Articles h1.
      expect(region()?.getAttribute("aria-labelledby")).toBe(
        "screen-articles-heading",
      );
      const dashboardHeading = document.getElementById(
        "screen-articles-heading",
      );
      expect(dashboardHeading).not.toBeNull();
      expect(dashboardHeading!.tagName).toBe("H1");
      expect(dashboardHeading!.textContent).toBe("Articles");

      // Editor open: the dashboard header (and its Articles h1) is no
      // longer rendered, so the region must point at the editor's visible
      // h1 — a heading that exists in the rendered editor.
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      expect(region()?.getAttribute("aria-labelledby")).toBe(
        "article-editor-heading",
      );
      expect(document.getElementById("screen-articles-heading")).toBeNull();
      const editorHeading = document.getElementById("article-editor-heading");
      expect(editorHeading).not.toBeNull();
      expect(editorHeading!.tagName).toBe("H1");
      expect(editorHeading!.textContent).toBe("Beta: Second Post");
      expect(editor.contains(editorHeading!)).toBe(true);

      // Back: the region returns to the dashboard Articles h1.
      const back = editor.querySelector<HTMLButtonElement>(
        ".article-editor-back",
      );
      expect(back).not.toBeNull();
      await act(async () => {
        back!.click();
      });
      await flush();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(region()?.getAttribute("aria-labelledby")).toBe(
        "screen-articles-heading",
      );
      expect(document.getElementById("screen-articles-heading")).not.toBeNull();
      expect(document.getElementById("article-editor-heading")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});

/**
 * Article editor — Task 4.2 Write/Preview toggle.
 *
 * The header's Preview control is a working Write/Preview segmented
 * toggle. Write shows the read-only source canvas; Preview renders the
 * same body into a dedicated scoped `.markdown-preview` element via the
 * `src/web/markdown.ts` pipeline. Toggling never mutates the loaded
 * content, parsed metadata, or blob SHA. These DOM-contract tests pin the
 * toggle, the scoped preview element, and the external-link attributes.
 * The real-browser safe-rendering assertions and the full foundation 2.7
 * XSS vector set (execution sentinel) run against the actual editor
 * preview in `tests/e2e/article-editor-preview.spec.ts`, because DOMPurify
 * only sanitizes in a real browser (not happy-dom).
 */
describe("article editor — Task 4.2 Write/Preview toggle and sanitized preview", () => {
  // Same in-memory localStorage stand-in the 4.1 block installs: this
  // happy-dom environment exposes no window.localStorage.
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    };
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  async function openLoadedBlog(mounted: { host: HTMLElement }): Promise<void> {
    await openArticles(mounted.host);
    await selectRepo(mounted.host, "octo", "blog");
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
    if (primary === null) throw new Error("row has no primary action");
    await act(async () => {
      primary.click();
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    if (editor === null) throw new Error("editor did not render");
    return editor;
  }

  function previewPane(editor: HTMLElement): HTMLElement {
    const pane = editor.querySelector<HTMLElement>(".article-editor-preview");
    if (pane === null) throw new Error("no preview pane rendered");
    return pane;
  }

  async function switchMode(editor: HTMLElement, label: string): Promise<void> {
    await act(async () => {
      modeButton(editor, label).click();
    });
    await flush();
  }

  const BETA_BODY =
    "Beta body with **bold** and a [link](https://example.com/a) plus ![image](https://example.com/i.png) text.\n";

  it("Write shows the read-only canvas; Preview renders the sanitized body into a scoped pane; source, title, and SHA are unchanged", async () => {
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Beta: Second Post");

      // Initial mode is Write: the read-only source canvas, no preview pane.
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas).not.toBeNull();
      expect(canvas!.readOnly).toBe(true);
      expect(canvas!.value).toBe(BETA_BODY);
      expect(editor.querySelector(".article-editor-preview")).toBeNull();
      expect(modeButton(editor, "Write").getAttribute("aria-pressed")).toBe("true");
      expect(modeButton(editor, "Preview").getAttribute("aria-pressed")).toBe("false");

      const titleBefore =
        editor.querySelector<HTMLInputElement>(".article-editor-title-input")!.value;
      const shaBefore = editor.querySelector(".article-editor-sha")!.textContent;

      // Switch to Preview: the same body rendered through the real
      // sanitized pipeline into a dedicated scoped element.
      await switchMode(editor, "Preview");
      const rendered = previewPane(editor).querySelector(".markdown-preview")!;
      expect(rendered).not.toBeNull();
      expect(editor.querySelector(".article-editor-canvas")).toBeNull();
      expect(modeButton(editor, "Write").getAttribute("aria-pressed")).toBe("false");
      expect(modeButton(editor, "Preview").getAttribute("aria-pressed")).toBe("true");

      // The scoped preview element carries the .markdown-preview pipeline
      // output. (Safe-content and XSS-vector behavior of the real
      // sanitizer is asserted in the real browser at
      // tests/e2e/article-editor-preview.spec.ts.)

      // Toggling never mutates the loaded content, metadata, or blob SHA.
      expect(
        editor.querySelector<HTMLInputElement>(".article-editor-title-input")!.value,
      ).toBe(titleBefore);
      expect(editor.querySelector(".article-editor-sha")!.textContent).toBe(shaBefore);

      // Back to Write: the canvas returns unchanged.
      await switchMode(editor, "Write");
      const backCanvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(backCanvas).not.toBeNull();
      expect(backCanvas!.value).toBe(BETA_BODY);
      expect(editor.querySelector(".article-editor-preview")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("relative links stay SPA-routable (no new-tab attributes) while external http(s) links get them", async () => {
    const files: Record<string, string> = {
      "octo/blog/links.md": `---
title: "Links Post"
date: 2026-04-02
draft: true
---
Internal [home](/home) and [another post](../journal/one) plus [external](https://example.com/ext).
`,
    };
    const made = makeContentClient({ repos: [BLOG], files });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted);
      const editor = await openEditor(mounted.host, "Links Post");
      await switchMode(editor, "Preview");
      const rendered = previewPane(editor).querySelector(".markdown-preview")!;

      const external = rendered.querySelector("a[href='https://example.com/ext']")!;
      expect(external.getAttribute("target")).toBe("_blank");
      expect(external.getAttribute("rel")).toBe("noopener noreferrer");

      const internalHome = rendered.querySelector("a[href='/home']")!;
      expect(internalHome.getAttribute("target")).toBeNull();
      expect(internalHome.getAttribute("rel")).toBeNull();

      const internalRelative = rendered.querySelector("a[href='../journal/one']")!;
      expect(internalRelative.getAttribute("target")).toBeNull();
      expect(internalRelative.getAttribute("rel")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

});

describe("article editor — Task 4.3 save and publish", () => {
  // Same in-memory localStorage stand-in the 4.1/4.2 blocks install: this
  // happy-dom environment exposes no window.localStorage.
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    };
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  // A file carrying front matter the shared parser refuses (unterminated
  // block). The list level turns this into an honest error, so the
  // editor-level guard is exercised through the test-only mount hook.
  const BROKEN_CONTENT =
    "---\ntitle: Broken\nBody text with no closing front-matter delimiter.\n";

  const ODD_FILES: Record<string, string> = {
    ...BLOG_FILES,
    "octo/blog/odd.md": `---
title: "Odd Fields"
description: "Extra fields survive."
layout: post
comments: false
eleventy: false
date: 2024-12-31
tags: [linux, misc]
---
Original body.
`,
  };

  async function openLoadedBlog(host: HTMLElement): Promise<void> {
    await openArticles(host);
    await selectRepo(host, "octo", "blog");
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
    if (primary === null) throw new Error("row has no primary action");
    await act(async () => {
      primary.click();
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    if (editor === null) throw new Error("editor did not render");
    return editor;
  }

  function statusLine(editor: HTMLElement): string {
    const line = editor.querySelector(".article-editor-save-status");
    if (line === null) throw new Error("no status line rendered");
    return line.textContent ?? "";
  }

  function statusPill(editor: HTMLElement): string | null {
    const draft = editor.querySelector(".article-editor-status-pill--draft");
    if (draft !== null) return draft.textContent;
    const published = editor.querySelector(".article-editor-status-pill--published");
    return published !== null ? published.textContent : null;
  }

  function shaLabel(editor: HTMLElement): string {
    const sha = editor.querySelector(".article-editor-sha");
    if (sha === null) throw new Error("no SHA span rendered");
    return sha.textContent ?? "";
  }

  function titleInput(editor: HTMLElement): HTMLInputElement {
    const el = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
    if (el === null) throw new Error("no title input rendered");
    return el;
  }

  function canvas(editor: HTMLElement): HTMLTextAreaElement {
    const el = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
    if (el === null) throw new Error("no canvas rendered");
    return el;
  }

  function saveButton(editor: HTMLElement): HTMLButtonElement {
    const el = editor.querySelector<HTMLButtonElement>(".article-editor-save");
    if (el === null) throw new Error("no save button rendered");
    return el;
  }

  function publishButton(editor: HTMLElement): HTMLButtonElement {
    const el = editor.querySelector<HTMLButtonElement>(".article-editor-publish-primary");
    if (el === null) throw new Error("no publish button rendered");
    return el;
  }

  function saveErrorBanner(editor: HTMLElement): HTMLElement | null {
    return editor.querySelector(".article-editor-save-error");
  }

  function retryButton(editor: HTMLElement): HTMLButtonElement {
    const el = editor.querySelector<HTMLButtonElement>(".article-editor-save-retry");
    if (el === null) throw new Error("no retry button rendered");
    return el;
  }

  function backButton(editor: HTMLElement): HTMLButtonElement {
    const el = editor.querySelector<HTMLButtonElement>(".article-editor-back");
    if (el === null) throw new Error("no back button rendered");
    return el;
  }

  async function setField(
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ): Promise<void> {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function clickButton(el: HTMLButtonElement): Promise<void> {
    await act(async () => {
      el.click();
    });
    await flush();
  }

  it("draft Save keeps the draft field, sends stored SHA as expectedSha plus the session CSRF token, and advances the displayed SHA", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateResult: { path: "alpha.md", sha: "sha-after-save" },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      expect(statusLine(editor)).toBe("All changes saved.");
      expect(shaLabel(editor)).toBe(
        "Blob SHA sha-x — retained for the follow-up save work.",
      );
      expect(statusPill(editor)).toBe("Draft");

      await setField(canvas(editor), "# Alpha\n\nEdited draft body.\n");
      expect(statusLine(editor)).toBe("Unsaved changes");
      expect(saveButton(editor).disabled).toBe(false);

      await clickButton(saveButton(editor));

      expect(made.updateCalls.length).toBe(1);
      const call = made.updateCalls[0]!;
      expect(call.owner).toBe("octo");
      expect(call.repo).toBe("blog");
      expect(call.path).toBe("alpha.md");
      expect(call.expectedSha).toBe("sha-x");
      expect(call.csrfToken).toBe(TEST_CSRF);
      expect(call.message).toBe(`Update "Alpha: First Post"`);
      expect(call.content).toBe(`---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Edited draft body.
`);

      // The success response drives the displayed status, the SHA, and the
      // dirty baseline — a later edit must flag unsaved changes again.
      expect(statusLine(editor)).toBe("Saved ✓");
      expect(statusPill(editor)).toBe("Draft");
      expect(shaLabel(editor)).toBe("Blob SHA sha-after-save");

      await setField(canvas(editor), "# Alpha\n\nEdited again.\n");
      expect(statusLine(editor)).toBe("Unsaved changes");
    } finally {
      mounted.unmount();
    }
  });

  it("Publish from a draft removes the draft field, shows the published pill, and uses the Publish commit message", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateResult: { path: "alpha.md", sha: "sha-after-save" },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      expect(statusPill(editor)).toBe("Draft");

      await setField(canvas(editor), "# Alpha\n\nEdited draft body.\n");
      await clickButton(publishButton(editor));

      expect(made.updateCalls.length).toBe(1);
      const call = made.updateCalls[0]!;
      expect(call.expectedSha).toBe("sha-x");
      expect(call.csrfToken).toBe(TEST_CSRF);
      expect(call.message).toBe(`Publish "Alpha: First Post"`);
      expect(call.content).toBe(`---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
---
# Alpha

Edited draft body.
`);

      expect(statusPill(editor)).toBe("Published");
      expect(statusLine(editor)).toBe("Saved ✓");
      expect(shaLabel(editor)).toBe("Blob SHA sha-after-save");
    } finally {
      mounted.unmount();
    }
  });

  it("published Save keeps the post published and never inserts a draft field", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateResult: { path: "beta.md", sha: "sha-after-save" },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      expect(statusPill(editor)).toBe("Published");

      await setField(canvas(editor), "Beta edited body.\n");
      await clickButton(saveButton(editor));

      expect(made.updateCalls.length).toBe(1);
      const call = made.updateCalls[0]!;
      expect(call.message).toBe(`Update "Beta: Second Post"`);
      expect(call.content).toBe(`---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta edited body.
`);
      expect(call.content).not.toContain("draft");
      expect(statusPill(editor)).toBe("Published");
      expect(statusLine(editor)).toBe("Saved ✓");
    } finally {
      mounted.unmount();
    }
  });

  it("a later save uses the newly returned SHA as its expectedSha (and the CSRF token on every call)", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateResult: { path: "alpha.md", sha: "sha-after-save" },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      await setField(canvas(editor), "# Alpha\n\nFirst save body.\n");
      await clickButton(saveButton(editor));
      expect(shaLabel(editor)).toBe("Blob SHA sha-after-save");

      await setField(canvas(editor), "# Alpha\n\nSecond save body.\n");
      await clickButton(saveButton(editor));

      expect(made.updateCalls.length).toBe(2);
      expect(made.updateCalls[0]!.expectedSha).toBe("sha-x");
      expect(made.updateCalls[0]!.csrfToken).toBe(TEST_CSRF);
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-after-save");
      expect(made.updateCalls[1]!.csrfToken).toBe(TEST_CSRF);
      expect(made.updateCalls[1]!.content).toBe(`---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Second save body.
`);
      expect(statusLine(editor)).toBe("Saved ✓");
    } finally {
      mounted.unmount();
    }
  });

  it("preserves unrelated front matter fields exactly when only title and body change", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: ODD_FILES,
      sessionWithToken: true,
      updateResult: { path: "odd.md", sha: "sha-after-save" },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Odd Fields");

      await setField(titleInput(editor), "Odd Fields v2");
      await setField(canvas(editor), "New body.\n");
      await clickButton(saveButton(editor));

      expect(made.updateCalls.length).toBe(1);
      const call = made.updateCalls[0]!;
      expect(call.path).toBe("odd.md");
      expect(call.message).toBe(`Update "Odd Fields v2"`);
      expect(call.content).toBe(`---
title: "Odd Fields v2"
description: "Extra fields survive."
layout: post
comments: false
eleventy: false
date: 2024-12-31
tags: [linux, misc]
---
New body.
`);
    } finally {
      mounted.unmount();
    }
  });

  it("in-flight Save disables Save/Publish/title/canvas, blocks duplicates, and recovers with edits intact", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await setField(canvas(editor), "# Alpha\n\nIn-flight body.\n");

      await clickButton(saveButton(editor));

      expect(statusLine(editor)).toBe("Saving…");
      expect(saveButton(editor).disabled).toBe(true);
      expect(publishButton(editor).disabled).toBe(true);
      expect(titleInput(editor).disabled).toBe(true);
      expect(canvas(editor).disabled).toBe(true);
      expect(made.updateCalls.length).toBe(1);

      // The disabled Save cannot start a second in-flight update.
      await clickButton(saveButton(editor));
      expect(made.updateCalls.length).toBe(1);

      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();

      expect(statusLine(editor)).toBe("Saved ✓");
      expect(saveButton(editor).disabled).toBe(false);
      expect(publishButton(editor).disabled).toBe(false);
      expect(titleInput(editor).disabled).toBe(false);
      expect(canvas(editor).disabled).toBe(false);
      expect(canvas(editor).value).toBe("# Alpha\n\nIn-flight body.\n");
      expect(made.updateCalls.length).toBe(1);
      expect(shaLabel(editor)).toBe("Blob SHA sha-after-save");

      // A later Publish works against the new baseline SHA.
      await clickButton(publishButton(editor));
      expect(made.updateCalls.length).toBe(2);
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-after-save");
      expect(made.updateCalls[1]!.message).toBe(`Publish "Alpha: First Post"`);
      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusPill(editor)).toBe("Published");
      expect(statusLine(editor)).toBe("Saved ✓");
    } finally {
      mounted.unmount();
    }
  });

  it("a connected session without a usable CSRF token renders the editor read-only with the session reason", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: false,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      expect(statusLine(editor)).toBe(
        "Read-only — Saving requires a connected session with write access.",
      );
      expect(saveButton(editor).disabled).toBe(true);
      expect(publishButton(editor).disabled).toBe(true);
      expect(titleInput(editor).readOnly).toBe(true);
      expect(canvas(editor).readOnly).toBe(true);
      expect(made.updateCalls.length).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  it("a read-only repository renders the editor read-only with the repository reason", async () => {
    const readOnlyBlog = { ...BLOG, canWrite: false };
    const made = makeContentClient({
      repos: [readOnlyBlog],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      expect(statusLine(editor)).toBe(
        "Read-only — This repository is read-only for you.",
      );
      expect(saveButton(editor).disabled).toBe(true);
      expect(publishButton(editor).disabled).toBe(true);
      expect(titleInput(editor).readOnly).toBe(true);
      expect(canvas(editor).readOnly).toBe(true);
      expect(made.updateCalls.length).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  it("a failed save shows the server message with a Retry action and loses no edits", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await setField(canvas(editor), "# Alpha\n\nEdited draft body.\n");

      await clickButton(saveButton(editor));
      made.rejectUpdate({
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub is unreachable right now.",
        retryable: true,
        status: 502,
      });
      await flush();

      expect(statusLine(editor)).toBe("Save failed.");
      const banner = saveErrorBanner(editor);
      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain("GitHub is unreachable right now.");
      // Edits survive the failure.
      expect(titleInput(editor).value).toBe("Alpha: First Post");
      expect(canvas(editor).value).toBe("# Alpha\n\nEdited draft body.\n");
      // Controls are live again so the user can retry.
      expect(saveButton(editor).disabled).toBe(false);
      expect(publishButton(editor).disabled).toBe(false);

      await clickButton(retryButton(editor));

      expect(made.updateCalls.length).toBe(2);
      const retry = made.updateCalls[1]!;
      expect(retry.expectedSha).toBe("sha-x");
      expect(retry.csrfToken).toBe(TEST_CSRF);
      expect(retry.content).toBe(`---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Edited draft body.
`);

      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusLine(editor)).toBe("Saved ✓");
      expect(saveErrorBanner(editor)).toBeNull();
      expect(shaLabel(editor)).toBe("Blob SHA sha-after-save");
    } finally {
      mounted.unmount();
    }
  });

  it("unparseable front matter renders the editor read-only with the parse note and stored content intact", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await mount(
      <ArticleEditorForTest
        path="broken.md"
        content={BROKEN_CONTENT}
        sha="sha-x"
        repoName="blog"
        repoOwner="octo"
        repoContentRoot=""
        client={made.client}
        canWrite={true}
        writeDeniedReason={null}
        csrfToken={TEST_CSRF}
        fallbackTitle="broken"
        onBack={() => {}}
      />,
    );
    try {
      const editor = mounted.host.querySelector<HTMLElement>(".article-editor");
      if (editor === null) throw new Error("editor did not render");

      expect(statusLine(editor)).toBe(
        "Read-only — The front matter could not be read, so saving is unavailable.",
      );
      expect(saveButton(editor).disabled).toBe(true);
      expect(publishButton(editor).disabled).toBe(true);
      expect(titleInput(editor).readOnly).toBe(true);
      const c = canvas(editor);
      expect(c.readOnly).toBe(true);
      expect(c.value).toBe(BROKEN_CONTENT);
      const note = editor.querySelector(".article-editor-parse-note");
      expect(note).not.toBeNull();
      expect(note!.textContent).toContain("Its front matter could not be read");
      expect(statusPill(editor)).toBeNull();
      expect(made.updateCalls.length).toBe(0);
    } finally {
      mounted.unmount();
    }
  });

  it("unsaved edits block Back behind confirm: cancel keeps the editor, confirm returns to the list", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    const originalConfirm = window.confirm;
    let confirmCalls = 0;
    let confirmAnswer = false;
    window.confirm = () => {
      confirmCalls += 1;
      return confirmAnswer;
    };
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await setField(canvas(editor), "# Alpha\n\nDirty body.\n");
      expect(statusLine(editor)).toBe("Unsaved changes");

      // The beforeunload guard fires while dirty.
      const guard = new Event("beforeunload", { bubbles: true, cancelable: true });
      window.dispatchEvent(guard);
      expect(guard.defaultPrevented).toBe(true);

      // Cancel the confirm: the editor stays with edits intact.
      await clickButton(backButton(editor));
      expect(confirmCalls).toBe(1);
      const stillEditor = mounted.host.querySelector<HTMLElement>(".article-editor");
      expect(stillEditor).not.toBeNull();
      expect(canvas(stillEditor!).value).toBe("# Alpha\n\nDirty body.\n");

      // Confirm: back to the list view.
      confirmAnswer = true;
      await clickButton(backButton(editor));
      expect(confirmCalls).toBe(2);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Alpha: First Post")).not.toBeNull();
    } finally {
      window.confirm = originalConfirm;
      mounted.unmount();
    }
  });

  it("a clean editor leaves without a confirm prompt and without the beforeunload guard", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    const originalConfirm = window.confirm;
    let confirmCalls = 0;
    window.confirm = () => {
      confirmCalls += 1;
      return true;
    };
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      const guard = new Event("beforeunload", { bubbles: true, cancelable: true });
      window.dispatchEvent(guard);
      expect(guard.defaultPrevented).toBe(false);

      await clickButton(backButton(editor));
      expect(confirmCalls).toBe(0);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Alpha: First Post")).not.toBeNull();
    } finally {
      window.confirm = originalConfirm;
      mounted.unmount();
    }
  });

  it("a held save that resolves after the draft changed keeps the newer draft (no baseline advance)", async () => {
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      // Append to the existing body (do not replace it): the held save's
      // draft and the newer draft both keep the original body text, so the
      // second save's serialized content must still contain it.
      const bodyCanvas = canvas(editor);
      await setField(bodyCanvas, `${bodyCanvas.value}Extra\n`);
      await act(async () => { saveButton(editor).click(); });
      expect(statusLine(editor)).toBe("Saving…");

      // While the save is held, the draft changes: the Details description
      // is edited, so the draft generation advances past the save's
      // snapshot.
      const description = editor.querySelector<HTMLInputElement>("#article-editor-description");
      if (description === null) throw new Error("no description input rendered");
      await setField(description, "A newer description.");
      await flush();
      expect(description.value).toBe("A newer description.");

      // The held save resolves.
      made.resolveUpdate({ path: "alpha.md", sha: "new-sha-2" });
      await flush();

      // The newer draft is preserved: the description edit is still in the
      // form and the line shows it as unsaved (the save's values did not
      // reset it or advance the baseline), while the confirmed write still
      // advanced the SHA and settled the save state — no wedged
      // "Saving…" line, and the save button is usable again.
      expect(description.value).toBe("A newer description.");
      expect(statusLine(editor)).toBe("Unsaved changes");
      expect(shaLabel(editor)).toBe("Blob SHA new-sha-2");
      expect(saveButton(editor).disabled).toBe(false);

      // The next save serializes the NEWER draft, not the held save's
      // values.
      await act(async () => { saveButton(editor).click(); });
      await flush();
      const second = made.updateCalls[1];
      if (second === undefined) throw new Error("second save was not issued");
      expect(second.content).toContain('description: "A newer description."');
      expect(second.content).toContain("Extra");
      expect(second.content).toContain("Alpha body text for excerpt.");
      expect(second.expectedSha).toBe("new-sha-2");
    } finally {
      mounted.unmount();
    }
  });

  it("an in-flight save cannot be abandoned by switching repositories; the held save settles in the original repository", async () => {
    const wiki: Repository = {
      owner: "octo",
      name: "wiki",
      contentRoot: "",
      canRead: true,
      canWrite: true,
      private: false,
    };
    const wikiFiles: Record<string, string> = {
      "octo/wiki/alpha.md": `---
title: "Alpha: First Post"
description: "Wiki copy."
date: 2026-01-05
draft: true
---
# Alpha

Wiki alpha body.
`,
    };
    const made = makeContentClient({
      repos: [BLOG, wiki],
      files: { ...BLOG_FILES, ...wikiFiles },
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    const originalConfirm = window.confirm;
    let confirmCalls = 0;
    window.confirm = () => {
      confirmCalls += 1;
      return true;
    };
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await setField(canvas(editor), "Extra\n");
      await act(async () => { saveButton(editor).click(); });
      expect(statusLine(editor)).toBe("Saving…");

      // The save is in flight. Switching to the identical-title repository
      // consults the shared exit guard: even a confirm does not proceed, so
      // the in-flight save can never be abandoned and its result can never
      // be adopted by another repository's editor.
      await selectRepo(mounted.host, "octo", "wiki");
      await flush();
      expect(confirmCalls).toBe(1);
      const stillEditor = mounted.host.querySelector<HTMLElement>(".article-editor");
      expect(stillEditor).not.toBeNull();
      expect(statusLine(stillEditor!)).toBe("Saving…");
      expect(made.updateCalls).toHaveLength(1);

      // The held save settles in the ORIGINAL repository.
      made.resolveUpdate({ path: "alpha.md", sha: "new-sha-2" });
      await flush();
      const adopted = mounted.host.querySelector<HTMLElement>(".article-editor")!;
      expect(statusLine(adopted)).toBe("Saved ✓");
      expect(shaLabel(adopted)).toBe("Blob SHA new-sha-2");

      // Now clean: the switch proceeds without a second prompt.
      await selectRepo(mounted.host, "octo", "wiki");
      await flush();
      expect(confirmCalls).toBe(1);
    } finally {
      window.confirm = originalConfirm;
      mounted.unmount();
    }
  });
});

describe("article editor — Task 4.4 error states", () => {
  // Same in-memory localStorage stand-in the 4.1/4.2/4.3 blocks install:
  // this happy-dom environment exposes no window.localStorage.
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    };
    Object.defineProperty(window, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  // The real 409 update contract: HTTP 409, error.code "SHA_CONFLICT",
  // error.currentSha = the file's current blob SHA. The mock client
  // rejects with exactly this ErrorDetail shape, so the envelope is traced
  // through ApiClient into the editor.
  const SHA_CONFLICT_DETAIL = {
    code: "SHA_CONFLICT",
    message: "The file changed after it was loaded. Please reload and try again.",
    retryable: false,
    status: 409,
    currentSha: "sha-remote-new",
  } as ErrorDetail & { currentSha: string };

  const GITHUB_UNAVAILABLE_DETAIL: ErrorDetail = {
    code: "GITHUB_UNAVAILABLE",
    message: "GitHub is temporarily unavailable.",
    retryable: true,
    status: 502,
  };

  const REPO_NOT_ALLOWED_DETAIL: ErrorDetail = {
    code: "REPO_NOT_ALLOWED",
    message: "This repository is read-only for you.",
    retryable: false,
    status: 403,
  };

  // The real 409 stale-write contract: HTTP 409, error.code
  // "CONTENT_ROOT_CHANGED", error.currentRevision = the repository's current
  // content-root revision, error.retryable = false. Built by the shared
  // contentRootChangedDetail builder so the server's exact envelope is traced
  // through ApiClient into the editor. The editor observed revision 0 (BLOG
  // carries no saved override); the repository's root has since changed to
  // revision 1, so the editor's in-flight write is stale.
  const CONTENT_ROOT_CHANGED_DETAIL = contentRootChangedDetail(1);

  // The remote version of alpha.md: the ONLY difference from the opened
  // version is a front-matter change (description). That is what lets the
  // test prove the editor adopts the complete remote file as its
  // serialization baseline — a save after Reload must retain the
  // remote-only metadata byte-for-byte.
  const ALPHA_REMOTE = `---
title: "Alpha: First Post"
description: "Remotely updated description."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text for excerpt.
`;

  function titleInputOf(editor: HTMLElement): HTMLInputElement {
    const el = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
    if (el === null) throw new Error("no title input rendered");
    return el;
  }

  function canvasOf(editor: HTMLElement): HTMLTextAreaElement {
    const el = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
    if (el === null) throw new Error("no canvas rendered");
    return el;
  }

  function saveButtonOf(editor: HTMLElement): HTMLButtonElement {
    const btn = editor.querySelector<HTMLButtonElement>(".article-editor-save");
    if (btn === null) throw new Error("Save button missing");
    return btn;
  }

  function publishButtonOf(editor: HTMLElement): HTMLButtonElement {
    const btn = editor.querySelector<HTMLButtonElement>(".article-editor-publish-primary");
    if (btn === null) throw new Error("Publish button missing");
    return btn;
  }

  function statusLineOf(editor: HTMLElement): string {
    const line = editor.querySelector(".article-editor-save-status");
    if (line === null) throw new Error("no save-status line rendered");
    return line.textContent ?? "";
  }

  function statusPillTextOf(editor: HTMLElement): string {
    const pill = editor.querySelector<HTMLElement>(".article-editor-status-pill");
    if (pill === null) throw new Error("no status pill rendered");
    return pill.textContent ?? "";
  }

  function shaLabelTextOf(editor: HTMLElement): string {
    const label = editor.querySelector(".article-editor-sha");
    if (label === null) throw new Error("no blob SHA label rendered");
    return label.textContent ?? "";
  }

  function saveErrorBannerOf(editor: HTMLElement): HTMLElement | null {
    return editor.querySelector<HTMLElement>(".article-editor-save-error");
  }

  function conflictDialogOf(editor: HTMLElement): HTMLElement {
    const dialog = editor.querySelector<HTMLElement>(".article-editor-conflict");
    if (dialog === null) throw new Error("conflict dialog not rendered");
    return dialog;
  }

  function keepButtonOf(dialog: HTMLElement): HTMLButtonElement {
    const btn = dialog.querySelector<HTMLButtonElement>(".article-editor-conflict-keep");
    if (btn === null) throw new Error("Keep editing button missing");
    return btn;
  }

  function reloadButtonOf(dialog: HTMLElement): HTMLButtonElement {
    const btn = dialog.querySelector<HTMLButtonElement>(".article-editor-conflict-reload");
    if (btn === null) throw new Error("Reload button missing");
    return btn;
  }

  async function openLoadedBlog(host: HTMLElement): Promise<void> {
    await openArticles(host);
    await selectRepo(host, "octo", "blog");
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
    if (primary === null) throw new Error("row has no primary action");
    await act(async () => {
      primary.click();
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    if (editor === null) throw new Error("editor did not render");
    return editor;
  }

  async function clickButton(el: HTMLButtonElement): Promise<void> {
    await act(async () => {
      el.click();
    });
    await flush();
  }

  // React controlled inputs: set the value through the native prototype
  // setter so the change tracker sees a real change, then fire `input`.
  async function setField(
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ): Promise<void> {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("a 409 SHA_CONFLICT opens the conflict dialog; Keep editing retains the exact draft, the warning, and the original expectedSha on the next write", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: SHA_CONFLICT_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nLocal edit that must survive.\n");

      await clickButton(saveButtonOf(editor));

      const dialog = conflictDialogOf(editor);
      expect(dialog.getAttribute("role")).toBe("alertdialog");
      // The dialog opens with keyboard focus on Keep editing — the action
      // that preserves the local draft.
      expect(document.activeElement).toBe(keepButtonOf(dialog));
      expect(dialog.textContent).toContain("This file changed since you opened it");
      expect(dialog.textContent).toContain("Repository version: sha-remote-new");
      // The server envelope marks the conflict non-retryable: no banner retry.
      expect(saveErrorBannerOf(editor)).not.toBeNull();
      expect(saveErrorBannerOf(editor)!.querySelector(".article-editor-save-retry")).toBeNull();
      expect(statusLineOf(editor)).toBe("This file changed since you opened it.");
      // Save and Publish are unavailable while the choice is open.
      expect(saveButtonOf(editor).disabled).toBe(true);
      expect(publishButtonOf(editor).disabled).toBe(true);

      await clickButton(keepButtonOf(dialog));

      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      // Dismissal returns keyboard focus to a usable editor control.
      expect(document.activeElement).toBe(titleInputOf(editor));
      // The exact local draft survives.
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nLocal edit that must survive.\n");
      // The conflict warning stays visible...
      expect(statusLineOf(editor)).toBe("This file changed since you opened it.");
      // ...and the baseline SHA is still the original one — currentSha was
      // never adopted as the draft's expectedSha.
      expect(shaLabelTextOf(editor)).toBe(
        "Blob SHA sha-x — retained for the follow-up save work.",
      );

      // The next write carries the original expectedSha, not the 409's currentSha.
      await clickButton(saveButtonOf(editor));
      expect(made.updateCalls.length).toBe(2);
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-x");
      expect(made.updateCalls.every((c) => c.expectedSha !== "sha-remote-new")).toBe(true);
      // The server answers 409 again — the dialog reopens.
      expect(conflictDialogOf(editor)).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a 409 CONTENT_ROOT_CHANGED shows the recovery message, preserves the draft, and does not retry the write under the new root", async () => {
    window.innerWidth = 1024;
    // The editor observed contentRootRevision 0 (BLOG has no saved override,
    // so its content-root revision is 0). The repository's content root has
    // since changed to revision 1, so this editor's in-flight write is stale:
    // the mock client answers 409 CONTENT_ROOT_CHANGED for any update.
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: CONTENT_ROOT_CHANGED_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      // Local draft edits that must survive the failed write.
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nLocal edit that must survive.\n");

      await clickButton(saveButtonOf(editor));

      // (3) Exactly one write was issued — the editor did NOT re-issue the
      //     write under the new root (no automatic retry on a stale write,
      //     and the server marks it non-retryable).
      expect(made.updateCalls.length).toBe(1);

      // (1) The recovery message is the server's CONTENT_ROOT_CHANGED copy,
      //     surfaced in the error banner (role=alert) — not a generic
      //     failure, and not a SHA-conflict choice dialog.
      const banner = saveErrorBannerOf(editor);
      expect(banner).not.toBeNull();
      expect(banner!.getAttribute("role")).toBe("alert");
      expect(banner!.querySelector("span")!.textContent).toBe(
        "The content root for this repository changed while you were editing. The write was not applied. Review the article list and try saving again.",
      );
      // The status line reports the failed write (not "Saving…" / "Saved ✓").
      expect(statusLineOf(editor)).toBe("Save failed.");
      // The server marks the failure non-retryable: no banner retry is
      // offered (the write must not be silently re-attempted under the new
      // root).
      expect(banner!.querySelector(".article-editor-save-retry")).toBeNull();
      // A content-root conflict is not a SHA conflict: no conflict dialog
      // opens and no expectedSha is adopted from the response.
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();

      // (2) The exact local draft survives the failed write.
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nLocal edit that must survive.\n");

      // The write flight is released: Save is available again for a manual
      // retry, yet the editor never auto-issued a second write.
      expect(saveButtonOf(editor).disabled).toBe(false);
      expect(made.updateCalls.length).toBe(1);
    } finally {
      mounted.unmount();
    }
  });

  it("Reload adopts the complete remote file as the serialization baseline and the SHA its read returned; the next PUT keeps remote-only front-matter and carries that SHA", async () => {
    window.innerWidth = 1024;
    const files = { ...BLOG_FILES, "octo/blog/alpha.md": ALPHA_REMOTE };
    // The conflict's currentSha differs from every read SHA in play, and
    // the reload's read — the file's third read (staggered list read,
    // open read, reload read) — returns a SHA that differs from both the
    // original baseline and the 409's currentSha.
    const conflictDetail = {
      ...SHA_CONFLICT_DETAIL,
      currentSha: "sha-409-current",
    } as typeof SHA_CONFLICT_DETAIL;
    const made = makeContentClient({
      repos: [BLOG],
      files,
      sessionWithToken: true,
      deferUpdate: true,
      readShasFor: {
        "octo/blog/alpha.md": ["sha-x", "sha-x", "sha-remote-v2"],
      },
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      expect(title.value).toBe("Alpha: First Post");
      expect(shaLabelTextOf(editor)).toBe(
        "Blob SHA sha-x — retained for the follow-up save work.",
      );

      await setField(canvas, "# Alpha\n\nLocal edit that must lose the reload.\n");

      await clickButton(saveButtonOf(editor));
      made.rejectUpdate(conflictDetail);
      await flush();

      const dialog = conflictDialogOf(editor);
      expect(dialog.textContent).toContain("Repository version: sha-409-current");
      await clickButton(reloadButtonOf(dialog));

      // The complete remote file is adopted as the new serialization
      // baseline, together with the SHA its read returned.
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      expect(title.value).toBe("Alpha: First Post");
      expect(canvas.value).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(statusLineOf(editor)).toBe("Saved ✓");
      expect(statusPillTextOf(editor)).toBe("Draft");
      expect(shaLabelTextOf(editor)).toBe("Blob SHA sha-remote-v2");

      // Edit only the body and save: the next PUT must carry the SHA the
      // reload's read returned — not the original baseline (sha-x) and
      // not the 409's currentSha (sha-409-current) — and it must keep the
      // remote-only front-matter change.
      await setField(canvas, "# Alpha\n\nPost-reload edit.\n");
      await clickButton(saveButtonOf(editor));
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-remote-v2");
      expect(made.updateCalls[1]!.content).toContain(
        'description: "Remotely updated description."',
      );
      expect(made.updateCalls[1]!.content).toContain("Post-reload edit.");
      expect(made.updateCalls[1]!.content).not.toContain(
        "Local edit that must lose the reload.",
      );
      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusLineOf(editor)).toBe("Saved ✓");
      expect(shaLabelTextOf(editor)).toBe("Blob SHA sha-after-save");
    } finally {
      mounted.unmount();
    }
  });

  it("a pending Reload holds the editor: title and body are disabled until the read settles", async () => {
    window.innerWidth = 1024;
    const files = { ...BLOG_FILES, "octo/blog/alpha.md": ALPHA_REMOTE };
    const opts = {
      repos: [BLOG],
      files,
      sessionWithToken: true,
      updateReject: SHA_CONFLICT_DETAIL,
    } as Parameters<typeof makeContentClient>[0];
    const made = makeContentClient(opts);
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(canvas, "# Alpha\n\nLocal edit that must not be lost.\n");

      await clickButton(saveButtonOf(editor));
      const dialog = conflictDialogOf(editor);

      // Hold the Reload's GET: second-and-later reads of the key hang.
      opts.deferReadFor = "octo/blog/alpha.md";
      const readsBefore = made.calls.filter(
        (call) => call.path === "alpha.md",
      ).length;
      await clickButton(reloadButtonOf(dialog));

      // The GET is in flight...
      expect(
        made.calls.filter((call) => call.path === "alpha.md").length,
      ).toBe(readsBefore + 1);
      // ...and while it settles the editor is locked: the Reload control
      // is in its pending state, and the title and body are disabled so
      // the draft cannot be edited mid-reload.
      const pending = reloadButtonOf(conflictDialogOf(editor));
      expect(pending.textContent).toBe("Reloading…");
      expect(pending.disabled).toBe(true);
      expect(title.disabled).toBe(true);
      expect(canvas.disabled).toBe(true);
      // The draft text is untouched while the read is pending.
      expect(title.value).toBe("Alpha: First Post");
      expect(canvas.value).toBe("# Alpha\n\nLocal edit that must not be lost.\n");

      // The held GET settles: the remote file is adopted (the local body
      // edit is discarded), the dialog closes, and the editor unlocks.
      made.resolveDeferredRead("octo/blog/alpha.md");
      await flush();
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      expect(title.disabled).toBe(false);
      expect(canvas.disabled).toBe(false);
      expect(canvas.value).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(saveButtonOf(editor).disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("a retryable Reload failure shows the read error, keeps the draft and the conflict warning, and offers another Reload", async () => {
    window.innerWidth = 1024;
    // The mock rejects second-and-later reads of the key, so the rejection
    // is armed *after* the editor opens: the openEdit read must settle, and
    // only the Reload's re-read fails (retryable per its envelope).
    const opts = {
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: SHA_CONFLICT_DETAIL,
      readRejectDetail: GITHUB_UNAVAILABLE_DETAIL,
    } as Parameters<typeof makeContentClient>[0];
    const made = makeContentClient(opts);
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nReload-failure edit that must survive.\n");

      await clickButton(saveButtonOf(editor));

      const dialog = conflictDialogOf(editor);
      opts.readRejectFor = "octo/blog/alpha.md";
      await clickButton(reloadButtonOf(dialog));

      // The read failed: the dialog closes; the draft and the conflict
      // warning are intact...
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nReload-failure edit that must survive.\n");
      expect(statusLineOf(editor)).toBe("This file changed since you opened it.");
      expect(shaLabelTextOf(editor)).toBe(
        "Blob SHA sha-x — retained for the follow-up save work.",
      );
      // ...and the banner announces the read's own error. Its envelope is
      // retryable, so the banner offers another Reload — a GET, never a
      // PUT.
      const banner = saveErrorBannerOf(editor)!;
      expect(banner.textContent).toContain("GitHub is temporarily unavailable.");
      const retry = banner.querySelector<HTMLButtonElement>(".article-editor-save-retry");
      expect(retry).not.toBeNull();
      expect(retry!.textContent).toBe("Reload");

      // The retry re-issues the GET — and nothing else: no write.
      const readsBeforeRetry = made.calls.filter(
        (call) => call.path === "alpha.md",
      ).length;
      await clickButton(retry!);

      const readsAfterRetry = made.calls.filter(
        (call) => call.path === "alpha.md",
      ).length;
      expect(readsAfterRetry).toBe(readsBeforeRetry + 1);
      expect(made.updateCalls.length).toBe(1);
      // The second read fails the same way: announced again, the draft and
      // the conflict warning still intact, another Reload offered.
      expect(statusLineOf(editor)).toBe("This file changed since you opened it.");
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nReload-failure edit that must survive.\n");
      expect(saveErrorBannerOf(editor)!.textContent).toContain(
        "GitHub is temporarily unavailable.",
      );
      expect(
        saveErrorBannerOf(editor)!.querySelector(".article-editor-save-retry"),
      ).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a Reload started from the failure banner holds Save, Publish, and a duplicate Reload for the full lifetime of its GET", async () => {
    window.innerWidth = 1024;
    const opts = {
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    } as Parameters<typeof makeContentClient>[0];
    const made = makeContentClient(opts);
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nBanner-retry edit that the reload replaces.\n");

      // The save conflicts, and the first Reload fails its re-read.
      await clickButton(saveButtonOf(editor));
      made.rejectUpdate(SHA_CONFLICT_DETAIL);
      await flush();
      const dialog = conflictDialogOf(editor);
      opts.readRejectFor = "octo/blog/alpha.md";
      opts.readRejectDetail = GITHUB_UNAVAILABLE_DETAIL;
      await clickButton(reloadButtonOf(dialog));
      await flush();
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      const banner = saveErrorBannerOf(editor)!;
      expect(banner.textContent).toContain(
        "GitHub is temporarily unavailable.",
      );
      const retry = banner.querySelector<HTMLButtonElement>(
        ".article-editor-save-retry",
      )!;
      expect(retry.textContent).toBe("Reload");

      // Disarm the rejection and hold the banner retry's GET open: it is
      // the file's fourth read (staggered list read, open read, the
      // failed first-reload read, then this retry).
      opts.readRejectFor = undefined;
      opts.readRejectDetail = undefined;
      opts.deferReadFor = "octo/blog/alpha.md";
      await clickButton(retry);
      await flush();

      const alphaReads = () =>
        made.calls.filter((call) => call.path === "alpha.md").length;
      const readsWhilePending = alphaReads();
      expect(readsWhilePending).toBe(4);
      expect(made.updateCalls.length).toBe(1);

      // For the full lifetime of the GET: the fields and all three
      // actions (Save, Publish, the banner's Reload) are locked...
      expect(title.disabled).toBe(true);
      expect(canvas.disabled).toBe(true);
      expect(saveButtonOf(editor).disabled).toBe(true);
      expect(publishButtonOf(editor).disabled).toBe(true);
      expect(retry.disabled).toBe(true);
      // ...and attempted activation — even one that bypasses the disabled
      // attribute — causes no extra GET or PUT: the handler guards hold.
      saveButtonOf(editor).dispatchEvent(new Event("click", { bubbles: true }));
      publishButtonOf(editor).dispatchEvent(
        new Event("click", { bubbles: true }),
      );
      retry.dispatchEvent(new Event("click", { bubbles: true }));
      await flush();
      expect(alphaReads()).toBe(readsWhilePending);
      expect(made.updateCalls.length).toBe(1);

      // Release the held read: normal editing resumes with the returned
      // content and SHA.
      opts.files["octo/blog/alpha.md"] = ALPHA_REMOTE;
      made.resolveDeferredRead("octo/blog/alpha.md");
      await flush();

      expect(saveErrorBannerOf(editor)).toBeNull();
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      expect(title.disabled).toBe(false);
      expect(canvas.disabled).toBe(false);
      expect(saveButtonOf(editor).disabled).toBe(false);
      expect(publishButtonOf(editor).disabled).toBe(false);
      expect(title.value).toBe("Alpha: First Post");
      expect(canvas.value).toBe("# Alpha\n\nAlpha body text for excerpt.\n");
      expect(statusLineOf(editor)).toBe("Saved ✓");
      expect(shaLabelTextOf(editor)).toBe("Blob SHA sha-x");

      // And the resumed editing serializes against the adopted SHA.
      await setField(canvas, "# Alpha\n\nPost-reload edit.\n");
      await clickButton(saveButtonOf(editor));
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-x");
      expect(made.updateCalls[1]!.content).toContain("Post-reload edit.");
      expect(made.updateCalls[1]!.content).toContain(
        'description: "Remotely updated description."',
      );
      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusLineOf(editor)).toBe("Saved ✓");
    } finally {
      mounted.unmount();
    }
  });

  it("a retryable network failure keeps the draft, offers Retry, and the retry repeats the exact original request", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: GITHUB_UNAVAILABLE_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nNetwork edit that must survive.\n");

      await clickButton(saveButtonOf(editor));

      expect(statusLineOf(editor)).toBe("Save failed.");
      const banner = saveErrorBannerOf(editor)!;
      expect(banner.textContent).toContain("GitHub is temporarily unavailable.");
      const retry = banner.querySelector<HTMLButtonElement>(".article-editor-save-retry");
      expect(retry).not.toBeNull();

      await clickButton(retry!);

      // The retry repeats the original Save: the same request, no
      // duplicate writes.
      expect(made.updateCalls.length).toBe(2);
      expect(made.updateCalls[1]!.content).toBe(made.updateCalls[0]!.content);
      expect(made.updateCalls[1]!.expectedSha).toBe(made.updateCalls[0]!.expectedSha);
      expect(made.updateCalls[1]!.message).toBe(made.updateCalls[0]!.message);
      expect(made.updateCalls[1]!.csrfToken).toBe(made.updateCalls[0]!.csrfToken);

      // The second attempt fails again: announced, draft intact, still retryable.
      expect(statusLineOf(editor)).toBe("Save failed.");
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nNetwork edit that must survive.\n");
      expect(saveErrorBannerOf(editor)!.querySelector(".article-editor-save-retry")).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a failed Publish leaves the publication status unchanged and Retry repeats the original publish", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: GITHUB_UNAVAILABLE_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = canvasOf(editor);
      await setField(canvas, "# Alpha\n\nPublish edit.\n");

      await clickButton(publishButtonOf(editor));

      // The failed publish did not advance the publication status.
      expect(statusPillTextOf(editor)).toBe("Draft");
      expect(statusLineOf(editor)).toBe("Save failed.");
      const banner = saveErrorBannerOf(editor)!;
      expect(banner.textContent).toContain("GitHub is temporarily unavailable.");
      expect(canvas.value).toBe("# Alpha\n\nPublish edit.\n");
      // A publish request writes the content without the draft status...
      expect(made.updateCalls[0]!.content).not.toContain("draft:");

      await clickButton(banner.querySelector(".article-editor-save-retry")!);

      // ...and the retry repeats the original publish, not a save.
      expect(made.updateCalls.length).toBe(2);
      expect(made.updateCalls[1]!.message).toBe(`Publish "Alpha: First Post"`);
      expect(made.updateCalls[1]!.expectedSha).toBe("sha-x");
      expect(made.updateCalls[1]!.content).toBe(made.updateCalls[0]!.content);
      expect(statusPillTextOf(editor)).toBe("Draft");
    } finally {
      mounted.unmount();
    }
  });

  it("a REPO_NOT_ALLOWED write keeps the article visible with a read-only explanation and no write actions", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: REPO_NOT_ALLOWED_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = titleInputOf(editor);
      const canvas = canvasOf(editor);
      await setField(title, "Alpha: First Post (local)");
      await setField(canvas, "# Alpha\n\nRevocation edit that must stay visible.\n");

      await clickButton(saveButtonOf(editor));

      expect(statusLineOf(editor)).toBe(
        "Read-only — Write access to this repository was revoked while you were editing. This article is now read-only.",
      );
      expect(saveButtonOf(editor).disabled).toBe(true);
      expect(publishButtonOf(editor).disabled).toBe(true);
      expect(title.readOnly).toBe(true);
      expect(canvas.readOnly).toBe(true);
      // The article and the unsaved text remain visible.
      expect(title.value).toBe("Alpha: First Post (local)");
      expect(canvas.value).toBe("# Alpha\n\nRevocation edit that must stay visible.\n");
      // The failure banner has no Retry — a retry would issue another write.
      const banner = saveErrorBannerOf(editor)!;
      expect(banner.textContent).toContain("This repository is read-only for you.");
      expect(banner.querySelector(".article-editor-save-retry")).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("a late Reload response never overwrites a different article or repository", async () => {
    window.innerWidth = 1024;
    // The mock reads `options` live, so deferReadFor is armed *after* the
    // editor opens: the staggered list reads and the openEdit read must
    // settle, and only the Reload's re-read (the file's third read) hangs.
    const opts = {
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      sessionWithToken: true,
      deferUpdate: true,
    } as Parameters<typeof makeContentClient>[0];
    const made = makeContentClient(opts);
    const mounted = await renderApp(made.client);
    try {
      await openLoadedBlog(mounted.host);
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      await clickButton(saveButtonOf(editor));
      made.rejectUpdate(SHA_CONFLICT_DETAIL);
      await flush();
      expect(conflictDialogOf(editor)).not.toBeNull();

      // Reload starts, and its read is the one that now hangs.
      opts.deferReadFor = "octo/blog/alpha.md";
      await clickButton(reloadButtonOf(conflictDialogOf(editor)));
      // Root listing, the staggered list reads, the openEdit read, and the
      // still-pending Reload read.
      expect(made.calls.length).toBe(7);
      expect(made.calls[6]!.path).toBe("alpha.md");

      // The draft is untouched (no edits were made), so leaving the editor
      // for another repository needs no confirmation.
      await selectRepo(mounted.host, "octo", "journal");

      // Now the stale read resolves — it must be dropped, never applied.
      made.resolveDeferredRead("octo/blog/alpha.md");
      await flush();

      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Journal One")).not.toBeNull();
      expect(mounted.host.textContent).not.toContain("Alpha body text for excerpt.");
      expect(made.updateCalls.length).toBe(1);
    } finally {
      mounted.unmount();
    }
  });
});


// Task 4.5: behavioral coverage for the metadata dirty-tracking,
// failure/reload preservation, shortcut input scope, status truthfulness,
// focus-mode chrome/state restoration, and the read-only existing-article
// slug. Each test drives the real App through the list's Edit flow against a
// mocked content client (no fake assertions about the App's wiring).
describe("article editor - Task 4.5 metadata, focus, and shortcut contract", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() { return store.size; },
    };
    Object.defineProperty(window, "localStorage", { value: storage, configurable: true, writable: true });
  });
  const GITHUB_UNAVAILABLE_DETAIL: ErrorDetail = {
    code: "GITHUB_UNAVAILABLE",
    message: "GitHub is temporarily unavailable.",
    retryable: true,
    status: 502,
  };


  async function focusElement(element: HTMLElement): Promise<void> {
    await act(async () => { element.focus(); });
  }

  function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    const proto =
      input instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter !== undefined) setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function pressKey(element: HTMLElement, key: string, opts: { metaKey?: boolean; shiftKey?: boolean } = {}): Promise<void> {
    await act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: opts.metaKey ?? false, shiftKey: opts.shiftKey ?? false, bubbles: true }));
    });
    await flush();
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = rowFor(host, title);
    if (row === null) throw new Error(`no row titled ${title}`);
    const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
    if (primary === null) throw new Error("row has no primary action");
    await act(async () => { primary.click(); });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    if (editor === null) throw new Error("editor did not render");
    return editor;
  }

  function statusPill(editor: HTMLElement): HTMLElement | null {
    return editor.querySelector<HTMLElement>(".article-editor-status-pill");
  }

  function editorInput(editor: HTMLElement, id: string): HTMLInputElement {
    const input = editor.querySelector<HTMLInputElement>(`#${id}`);
    if (input === null) throw new Error(`no #${id} rendered`);
    return input;
  }

  function statusSelect(editor: HTMLElement): HTMLSelectElement {
    const select = editor.querySelector<HTMLSelectElement>("#article-editor-status");
    if (select === null) throw new Error("no #article-editor-status rendered");
    return select;
  }

  function focusToggleButton(editor: HTMLElement): HTMLButtonElement {
    const button = Array.from(editor.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === "Focus");
    if (button === undefined) throw new Error("no Focus button rendered");
    return button;
  }

  function saveButton(editor: HTMLElement): HTMLButtonElement {
    const button = editor.querySelector<HTMLButtonElement>(".article-editor-save");
    if (button === null) throw new Error("no save button rendered");
    return button;
  }

  /** Task 4.7: the editor's slug Rename button. */
  function renameButton(editor: HTMLElement): HTMLButtonElement {
    const button = editor.querySelector<HTMLButtonElement>(".article-editor-slug-rename");
    if (button === null) throw new Error("no rename button rendered");
    return button;
  }

  function slugInput(editor: HTMLElement): HTMLInputElement {
    return editorInput(editor, "article-editor-slug");
  }

  async function clickButton(el: HTMLButtonElement): Promise<void> {
    await act(async () => {
      el.click();
    });
  }

  it("the status pill tracks the confirmed status while the select tracks the intended status", async () => {
    window.innerWidth = 1024; // desktop: the inspector opens by default
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      // Alpha's front matter is draft: the confirmed pill says Draft.
      expect(statusPill(editor)?.textContent).toBe("Draft");
      // Move the intended status to published: the select reflects it, but
      // the confirmed pill stays Draft until the write is confirmed.
      const select = statusSelect(editor);
      await act(async () => {
        select.value = "published";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
      expect(select.value).toBe("published");
      expect(statusPill(editor)?.textContent).toBe("Draft");
    } finally {
      mounted.unmount();
    }
  });

  it("focus-free hides the inspector and restores its prior state and tab", async () => {
    window.innerWidth = 1024; // desktop: the inspector is a side panel, open by default
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Beta: Second Post");
      // The inspector is open by default on desktop (Details tab active).
      const inspector = editor.querySelector<HTMLElement>(".article-editor-inspector");
      if (inspector === null) throw new Error("inspector did not render");
      expect(inspector.hasAttribute("hidden")).toBe(false);
      // Move to the Options tab so restoration is observable.
      const optionsTab = Array.from(editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) => t.textContent?.trim() === "Options");
      if (optionsTab === null) throw new Error("no Options tab rendered");
      await act(async () => { optionsTab.click(); });
      await flush();
      // Enter focus-free: the editor gains the focus-free class and the
      // inspector is hidden (its open/closed state and tab are preserved).
      const focusBtn = focusToggleButton(editor);
      await act(async () => { focusBtn.click(); });
      await flush();
      expect(editor.classList.contains("article-editor--focus-free")).toBe(true);
      expect(editor.querySelector(".article-editor-inspector")?.hasAttribute("hidden")).toBe(true);
      // Exit focus-free: the inspector returns on the prior tab.
      await act(async () => { focusBtn.click(); });
      await flush();
      expect(editor.classList.contains("article-editor--focus-free")).toBe(false);
      const restored = editor.querySelector<HTMLElement>(".article-editor-inspector");
      if (restored === null) throw new Error("inspector was not restored");
      expect(restored.hasAttribute("hidden")).toBe(false);
      const selected = Array.from(restored.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) => t.getAttribute("aria-selected") === "true");
      expect(selected?.textContent?.trim()).toBe("Options");
    } finally {
      mounted.unmount();
    }
  });

  it("the existing-article slug is editable when write access permits renaming", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const slug = editorInput(editor, "article-editor-slug");
      // Task 4.7: the slug is a live edit (no readOnly attribute) and is
      // enabled because the repo is writable and the editor has a rename
      // adopter (onRename) wired in.
      expect(slug.readOnly).toBe(false);
      expect(slug.disabled).toBe(false);
      expect(slug.value).toBe("alpha");
    } finally {
      mounted.unmount();
    }
  });

  it("renaming adopts the returned path and blob SHA, remounts the editor, and the next save PUT is bound to them", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      // Change the slug to a new valid slug, then press Rename.
      setValue(slugInput(editor), "alpha-v2");
      await flush();
      await clickButton(renameButton(editor));
      await flush();
      // The rename request carries from/to path, the base blob SHA, and the
      // session CSRF token.
      expect(made.renameCalls).toHaveLength(1);
      expect(made.renameCalls[0]).toMatchObject({
        owner: "octo",
        repo: "blog",
        fromPath: "alpha.md",
        toPath: "alpha-v2.md",
        csrfToken: TEST_CSRF,
      });
      // Success remounts the editor keyed by the new path — re-query it.
      const remounted = mounted.host.querySelector<HTMLElement>(".article-editor");
      expect(remounted).not.toBeNull();
      const r = remounted!;
      // The editor now sits on the adopted path; the body is preserved
      // byte-for-byte (only the slug changed).
      expect(slugInput(r).value).toBe("alpha-v2");
      const canvas = r.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      expect(canvas?.value ?? "").toContain("Alpha body text for excerpt.");
      // The next save PUT is bound to the new path AND the adopted blob SHA.
      const before = canvas!.value;
      setValue(canvas!, before + "\n\nA small edit.");
      await flush();
      await clickButton(saveButton(r));
      await flush();
      expect(made.updateCalls).toHaveLength(1);
      expect(made.updateCalls[0].path).toBe("alpha-v2.md");
      expect(made.updateCalls[0].expectedSha).toBe("sha-renamed");
    } finally {
      mounted.unmount();
    }
  });

  it("a held rename disables every editing control and blocks competing save/rename until it settles", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true, deferRename: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const bodyBefore =
        editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!.value;
      setValue(slugInput(editor), "alpha-v2");
      await flush();
      await clickButton(renameButton(editor));
      await flush();
      expect(made.renameCalls).toHaveLength(1);
      // While the rename holds, every editing control is disabled.
      expect(renameButton(editor).disabled).toBe(true);
      expect(renameButton(editor).textContent).toContain("Renaming");
      expect(slugInput(editor).disabled).toBe(true);
      expect(
        editor.querySelector<HTMLInputElement>(".article-editor-title-input")!.disabled,
      ).toBe(true);
      expect(
        editor.querySelector<HTMLInputElement>("#article-editor-description").disabled,
      ).toBe(true);
      expect(
        editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!.disabled,
      ).toBe(true);
      expect(saveButton(editor).disabled).toBe(true);
      // A duplicate rename and a save are both rejected: no second request is
      // issued while the rename is in flight.
      await clickButton(renameButton(editor));
      await clickButton(saveButton(editor));
      await flush();
      expect(made.renameCalls).toHaveLength(1);
      expect(made.updateCalls).toHaveLength(0);
      // On success the content is preserved exactly and the editor remounts
      // on the new path.
      made.resolveRename({ path: "alpha-v2.md", sha: "sha-renamed" });
      await flush();
      const remounted = mounted.host.querySelector<HTMLElement>(".article-editor")!;
      expect(slugInput(remounted).value).toBe("alpha-v2");
      expect(
        remounted.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!.value,
      ).toBe(bodyBefore);
    } finally {
      mounted.unmount();
    }
  });

  it("an in-flight rename cannot be abandoned by switching repositories; after it settles, reopening the same path in another repository yields a fresh editor bound to that repository", async () => {
    const wiki: Repository = {
      owner: "octo",
      name: "wiki",
      contentRoot: "",
      canRead: true,
      canWrite: true,
      private: false,
    };
    const wikiFiles: Record<string, string> = {
      "octo/wiki/alpha.md": `---
title: "Alpha: First Post"
description: "Wiki copy."
date: 2026-01-05
draft: true
---
# Alpha

Wiki alpha body.
`,
    };
    const made = makeContentClient({
      repos: [BLOG, wiki],
      files: { ...BLOG_FILES, ...wikiFiles },
      sessionWithToken: true,
      deferRename: true,
    });
    const mounted = await renderApp(made.client);
    const originalConfirm = window.confirm;
    let confirmCalls = 0;
    window.confirm = () => {
      confirmCalls += 1;
      return true;
    };
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      setValue(slugInput(editor), "alpha-v2");
      await flush();
      await clickButton(renameButton(editor));
      await flush();
      expect(made.renameCalls).toHaveLength(1);
      // The rename is in flight. Switching to the identical-path repository
      // consults the shared exit guard: even a confirm does not proceed, so
      // the in-flight rename can never be abandoned and a stale result for
      // another repository can never be adopted.
      await selectRepo(mounted.host, "octo", "wiki");
      await flush();
      expect(confirmCalls).toBe(1);
      // Still on the original repository; the editor is still open and the
      // rename is still pending (not adopted).
      const stillEditor = mounted.host.querySelector<HTMLElement>(".article-editor");
      expect(stillEditor).not.toBeNull();
      expect(slugInput(stillEditor!).value).toBe("alpha-v2");
      expect(made.renameCalls).toHaveLength(1);
      expect(made.updateCalls).toHaveLength(0);
      // Settle the rename: it adopts in the ORIGINAL repository.
      made.resolveRename({ path: "alpha-v2.md", sha: "sha-renamed" });
      await flush();
      const adopted = mounted.host.querySelector<HTMLElement>(".article-editor")!;
      expect(slugInput(adopted).value).toBe("alpha-v2");
      // Now clean: switching to the identical-path repository proceeds without
      // a second prompt, and reopening the same article yields a fresh
      // editor bound to that repository (slug "alpha", the wiki copy).
      await selectRepo(mounted.host, "octo", "wiki");
      await flush();
      expect(confirmCalls).toBe(1);
      const reopened = await openEditor(mounted.host, "Alpha: First Post");
      expect(slugInput(reopened).value).toBe("alpha");
      // A rename here is bound to the WIKI repository, not the original.
      setValue(slugInput(reopened), "alpha-v2");
      await flush();
      await clickButton(renameButton(reopened));
      await flush();
      expect(made.renameCalls).toHaveLength(2);
      expect(made.renameCalls[1]).toMatchObject({
        owner: "octo",
        repo: "wiki",
        fromPath: "alpha.md",
        toPath: "alpha-v2.md",
      });
    } finally {
      window.confirm = originalConfirm;
      mounted.unmount();
    }
  });

  it("only changed Details fields are sent on save; unchanged fields keep their bytes", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      // Change only the description (baseline "The very first article.").
      const desc = editorInput(editor, "article-editor-description");
      await act(async () => {
        setValue(desc, "A revised description.");
      });
      await flush();
      await act(async () => { saveButton(editor).click(); });
      await flush();
      expect(made.updateCalls.length).toBe(1);
      const sent = made.updateCalls[0].content;
      // The changed field is sent...
      expect(sent).toContain("A revised description.");
      // ...and the untouched fields keep their original bytes.
      expect(sent).toContain("2026-01-05");
      expect(sent).toContain("Alpha: First Post");
    } finally {
      mounted.unmount();
    }
  });

  it("a failed save preserves the in-memory edit instead of resetting it", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: GITHUB_UNAVAILABLE_DETAIL,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const title = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
      if (title === null) throw new Error("no title input rendered");
      await act(async () => {
        setValue(title, "Alpha: Revised Title");
      });
      await flush();
      await act(async () => { saveButton(editor).click(); });
      await flush();
      // The write failed...
      expect(made.updateCalls.length).toBe(1);
      // ...and the entered title survives in the form (not reset to the file).
      expect(title.value).toBe("Alpha: Revised Title");
    } finally {
      mounted.unmount();
    }
  });

  it("shortcut guards: formatting keys are scoped to the body canvas, not the title input", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const title = editor.querySelector<HTMLInputElement>(".article-editor-title-input");
      if (title === null) throw new Error("no title input rendered");
      const bodyBefore = canvas.value;
      // Cmd+B fired from the title input must not touch the body canvas.
      await focusElement(title);
      await pressKey(title, "b", { metaKey: true });
      expect(canvas.value).toBe(bodyBefore);
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+Shift+D toggles focus-free from the body canvas, preserving the draft and the inspector tab", async () => {
    window.innerWidth = 1024; // desktop: the inspector is a side panel, open by default
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const inspector = editor.querySelector<HTMLElement>(".article-editor-inspector");
      if (inspector === null) throw new Error("inspector did not render");
      expect(inspector.hasAttribute("hidden")).toBe(false);
      // Move to the Options tab so restoration is observable.
      const optionsTab = Array.from(editor.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) => t.textContent?.trim() === "Options");
      if (optionsTab === null) throw new Error("no Options tab rendered");
      await act(async () => { optionsTab.click(); });
      await flush();
      // A local draft edit to prove the toggle preserves unsaved text.
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nAlpha body, locally edited.\n");
      const editedBody = canvas.value;
      // Enter focus-free from the focused canvas.
      await focusElement(canvas);
      await pressKey(canvas, "d", { metaKey: true, shiftKey: true });
      expect(editor.classList.contains("article-editor--focus-free")).toBe(true);
      expect(inspector.hasAttribute("hidden")).toBe(true);
      expect(canvas.value).toBe(editedBody);
      // Exit focus-free from the canvas: the inspector returns on the prior tab.
      await focusElement(canvas);
      await pressKey(canvas, "d", { metaKey: true, shiftKey: true });
      expect(editor.classList.contains("article-editor--focus-free")).toBe(false);
      const restored = editor.querySelector<HTMLElement>(".article-editor-inspector");
      if (restored === null) throw new Error("inspector was not restored");
      expect(restored.hasAttribute("hidden")).toBe(false);
      const selected = Array.from(restored.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) => t.getAttribute("aria-selected") === "true");
      expect(selected?.textContent?.trim()).toBe("Options");
      expect(canvas.value).toBe(editedBody);
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+S from the focused canvas issues exactly one PUT and confirms the save", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nSaved via the keyboard shortcut.\n");
      // The shortcut issues exactly one update.
      await pressKey(canvas, "s", { metaKey: true });
      expect(made.updateCalls.length).toBe(1);
      expect(made.updateCalls[0]!.content).toContain("Saved via the keyboard shortcut.");
      await flush();
      expect(editor.querySelector(".article-editor-save-status")?.textContent).toContain("Saved");
    } finally {
      mounted.unmount();
    }
  });

  it("during an active conflict, Ctrl/Cmd+S issues no additional PUT", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true, deferUpdate: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nConflicting local edit.\n");
      // The first save (via the button) hits a 409 conflict.
      await act(async () => { saveButton(editor).click(); });
      made.rejectUpdate({
        code: "SHA_CONFLICT",
        message: "The file changed after it was loaded. Please reload and try again.",
        retryable: false,
        status: 409,
        currentSha: "sha-remote-new",
      } as ErrorDetail & { currentSha: string });
      await flush();
      expect(editor.querySelector(".article-editor-conflict")).not.toBeNull();
      // The shortcut must not issue a second PUT while the conflict is open.
      await focusElement(canvas);
      await pressKey(canvas, "s", { metaKey: true });
      expect(made.updateCalls.length).toBe(1);
    } finally {
      mounted.unmount();
    }
  });

  it("after write access is revoked, Ctrl/Cmd+S issues no additional PUT", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true, deferUpdate: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nEdit made while writing was allowed.\n");
      // The first save (via the button) is refused: access revoked.
      await act(async () => { saveButton(editor).click(); });
      made.rejectUpdate({
        code: "REPO_NOT_ALLOWED",
        message: "This repository is read-only for you.",
        retryable: false,
        status: 403,
      } as ErrorDetail);
      await flush();
      expect(saveButton(editor).disabled).toBe(true);
      // The shortcut must not issue a second PUT once access is gone.
      await focusElement(canvas);
      await pressKey(canvas, "s", { metaKey: true });
      expect(made.updateCalls.length).toBe(1);
    } finally {
      mounted.unmount();
    }
  });

  it("with a save in flight, Ctrl/Cmd+S issues no additional PUT", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(
        ".article-editor-canvas",
      );
      if (canvas === null) throw new Error("no canvas rendered");
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nSave-in-flight edit.\n");
      // The first save starts; its PUT is held open (deferUpdate) so
      // saveState stays "saving".
      await act(async () => {
        saveButton(editor).click();
      });
      expect(made.updateCalls.length).toBe(1);
      // The shortcut must not issue a second PUT while a save is in flight.
      await focusElement(canvas);
      await pressKey(canvas, "s", { metaKey: true });
      expect(made.updateCalls.length).toBe(1);
      // Settle the held save so unmount is clean.
      made.resolveUpdate({ path: "octo/blog/alpha.md", sha: "sha-after-save" });
      await flush();
    } finally {
      mounted.unmount();
    }
  });

  it("with a Reload GET in flight, Ctrl/Cmd+S issues no additional PUT", async () => {
    window.innerWidth = 1024;
    const opts = {
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    };
    const made = makeContentClient(opts);
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(
        ".article-editor-canvas",
      );
      if (canvas === null) throw new Error("no canvas rendered");
      await focusElement(canvas);
      await setValue(canvas, "# Alpha\n\nReload-in-flight edit.\n");
      // The first save conflicts; the conflict dialog's Reload GET is the
      // file's second read, so arm the deferred read before clicking it.
      await act(async () => {
        saveButton(editor).click();
      });
      made.rejectUpdate({
        code: "SHA_CONFLICT",
        message:
          "The file changed after it was loaded. Please reload and try again.",
        retryable: false,
        status: 409,
        currentSha: "sha-remote-new",
      } as ErrorDetail & { currentSha: string });
      await flush();
      const dialog = editor.querySelector(".article-editor-conflict");
      if (dialog === null) throw new Error("no conflict dialog rendered");
      opts.deferReadFor = "octo/blog/alpha.md";
      const reload = dialog.querySelector<HTMLButtonElement>(
        ".article-editor-conflict-reload",
      );
      if (reload === null) throw new Error("no Reload button in the dialog");
      // The Reload issues exactly one GET (the file's second read). Capture
      // the read count so we assert the delta; the staggered list reads and
      // the openEdit read also push to `calls`, so an absolute count is
      // unreliable here.
      const readsBeforeReload = made.calls.length;
      await act(async () => {
        reload.click();
      });
      expect(made.calls.length - readsBeforeReload).toBe(1);
      // The shortcut must not issue a second PUT while the reload is in
      // flight. The canvas is disabled during a reload, but the guard reads
      // event.target, so dispatch directly on the canvas.
      await pressKey(canvas, "s", { metaKey: true });
      expect(made.updateCalls.length).toBe(1);
      // Settle the held GET (the reload adopts the remote bytes) so unmount
      // is clean.
      made.resolveDeferredRead("octo/blog/alpha.md");
      await flush();
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+B from the canvas bolds the selection and reselects the wrapped text", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const body = canvas.value;
      const start = body.indexOf("body text");
      if (start < 0) throw new Error("selection target not found");
      await focusElement(canvas);
      await act(async () => { canvas.setSelectionRange(start, start + "body text".length); });
      await pressKey(canvas, "b", { metaKey: true });
      // applyFormat reselects the wrapped text via a 0ms timer; let it run.
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      await flush();
      expect(canvas.value).toBe(body.slice(0, start) + "**body text**" + body.slice(start + "body text".length));
      expect(canvas.selectionStart).toBe(start + 2);
      expect(canvas.selectionEnd).toBe(start + 2 + "body text".length);
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+I from the canvas italicizes the selection and reselects the wrapped text", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const body = canvas.value;
      const start = body.indexOf("body text");
      if (start < 0) throw new Error("selection target not found");
      await focusElement(canvas);
      await act(async () => { canvas.setSelectionRange(start, start + "body text".length); });
      await pressKey(canvas, "i", { metaKey: true });
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      await flush();
      expect(canvas.value).toBe(body.slice(0, start) + "*body text*" + body.slice(start + "body text".length));
      expect(canvas.selectionStart).toBe(start + 1);
      expect(canvas.selectionEnd).toBe(start + 1 + "body text".length);
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+K from the canvas wraps the selection in a link and selects the URL", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const body = canvas.value;
      const start = body.indexOf("body text");
      if (start < 0) throw new Error("selection target not found");
      await focusElement(canvas);
      await act(async () => { canvas.setSelectionRange(start, start + "body text".length); });
      await pressKey(canvas, "k", { metaKey: true });
      await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); });
      await flush();
      expect(canvas.value).toBe(body.slice(0, start) + "[body text](https://)" + body.slice(start + "body text".length));
      expect(canvas.selectionStart).toBe(start + 1 + "body text".length + 2);
      expect(canvas.selectionEnd).toBe(start + 1 + "body text".length + 2 + 8);
    } finally {
      mounted.unmount();
    }
  });

  it("Ctrl/Cmd+B from an inspector input does not edit the canvas", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas");
      if (canvas === null) throw new Error("no canvas rendered");
      const before = canvas.value;
      const description = editorInput(editor, "article-editor-description");
      await focusElement(description);
      await pressKey(description, "b", { metaKey: true });
      expect(canvas.value).toBe(before);
    } finally {
      mounted.unmount();
    }
  });

  it("a failed save keeps the intended status while the pill keeps the confirmed state, and a retry makes both agree", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true, deferUpdate: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const select = statusSelect(editor);
      const pill = statusPill(editor);
      if (pill === null) throw new Error("no status pill rendered");
      // Alpha is a draft: the confirmed pill says Draft and the select mirrors it.
      expect(pill.textContent).toBe("Draft");
      expect(select.value).toBe("draft");
      // Intend to publish.
      await act(async () => {
        select.value = "published";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
      expect(select.value).toBe("published");
      expect(pill.textContent).toBe("Draft");
      // The first save fails (transient).
      await act(async () => { saveButton(editor).click(); });
      made.rejectUpdate({
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub is temporarily unavailable.",
        retryable: true,
        status: 502,
      } as ErrorDetail);
      await flush();
      // The intended status is retained in the select; the pill keeps the confirmed draft.
      expect(select.value).toBe("published");
      expect(pill.textContent).toBe("Draft");
      // The retry succeeds: both the select and the confirmed pill agree.
      const retry = editor.querySelector<HTMLButtonElement>(".article-editor-save-retry");
      if (retry === null) throw new Error("no retry button rendered");
      await act(async () => { retry.click(); });
      made.resolveUpdate({ path: "octo/blog/alpha.md", sha: "sha-retry" });
      await flush();
      expect(select.value).toBe("published");
      expect(pill.textContent).toBe("Published");
    } finally {
      mounted.unmount();
    }
  });

  it("changing description, date, and tags marks the article dirty and sends the outgoing metadata, which survives a failed save", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES, sessionWithToken: true, deferUpdate: true });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const saveStatus = () => editor.querySelector(".article-editor-save-status");
      if (saveStatus() === null) throw new Error("no save-status line rendered");
      // The freshly loaded article is clean (not dirty).
      expect(saveStatus()!.classList.contains("article-editor-save-status--dirty")).toBe(false);
      const description = editorInput(editor, "article-editor-description");
      const date = editorInput(editor, "article-editor-date");
      const tagAdd = editor.querySelector<HTMLInputElement>('input[aria-label="Add a tag"]');
      if (tagAdd === null) throw new Error("no tag-add input rendered");
      // Change description, date, and the tags (add a new tag).
      await setValue(description, "A revised description.");
      await setValue(date, "2026-02-01");
      await setValue(tagAdd, "journal");
      await pressKey(tagAdd, "Enter");
      // The metadata change marks the article dirty.
      expect(saveStatus()!.classList.contains("article-editor-save-status--dirty")).toBe(true);
      // The save sends the outgoing metadata; it then fails.
      await act(async () => { saveButton(editor).click(); });
      made.rejectUpdate({
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub is temporarily unavailable.",
        retryable: true,
        status: 502,
      } as ErrorDetail);
      await flush();
      const call = made.updateCalls[0]!;
      expect(call.content).toContain('description: "A revised description."');
      expect(call.content).toContain("date: 2026-02-01");
      expect(call.content).toContain('tags: ["journal"]');
      // The failed save leaves the edited metadata in the form.
      expect(description.value).toBe("A revised description.");
      expect(date.value).toBe("2026-02-01");
      expect(tagAdd.value).toBe(""); // the added tag was committed, not left as a draft
      const pillTexts = Array.from(editor.querySelectorAll(".article-editor-tag-pill")).map((p) => p.textContent ?? "");
      expect(pillTexts.some((t) => t.startsWith("journal"))).toBe(true);
    } finally {
      mounted.unmount();
    }
  });
});

describe("article editor — task 6.1 insert image dialog", () => {
  // Local helpers mirroring the 4.5 block (they are block-scoped there).
  function focusElement(el: Element): void {
    (el as HTMLElement).focus();
  }

  async function setValue(el: Element, value: string): Promise<void> {
    await act(async () => {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  async function pressKey(el: Element, key: string, init?: { metaKey?: boolean; shiftKey?: boolean }): Promise<void> {
    await act(async () => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          metaKey: init?.metaKey ?? false,
          shiftKey: init?.shiftKey ?? false,
        }),
      );
    });
    await flush();
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = Array.from(host.querySelectorAll(".article-row")).find((r) =>
      r.textContent?.includes(title),
    );
    expect(row).toBeDefined();
    const action = row?.querySelector(".article-row-action");
    await act(async () => {
      action?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    expect(editor).not.toBeNull();
    return editor!;
  }

  function imageDialog(host: HTMLElement): HTMLElement | null {
    return host.querySelector<HTMLElement>(".insert-image-dialog");
  }

  function insertImageButton(editor: HTMLElement): HTMLButtonElement {
    const buttons = Array.from(
      editor.querySelectorAll<HTMLButtonElement>(".article-editor-tool"),
    );
    const button = buttons.find((b) => b.textContent?.trim() === "Insert Image");
    expect(button).toBeDefined();
    return button!;
  }

  function urlInput(dialog: HTMLElement): HTMLInputElement {
    const input = dialog.querySelector<HTMLInputElement>(
      '.insert-image-input[inputmode="url"]',
    );
    expect(input).not.toBeNull();
    return input!;
  }

  function altInput(dialog: HTMLElement): HTMLInputElement {
    const inputs = Array.from(
      dialog.querySelectorAll<HTMLInputElement>(".insert-image-input"),
    );
    // The URL input carries inputmode="url"; the alt input is the other one.
    const input = inputs.find((i) => i.getAttribute("inputmode") !== "url");
    expect(input).toBeDefined();
    return input!;
  }

  function insertButton(dialog: HTMLElement): HTMLButtonElement {
    const button = dialog.querySelector<HTMLButtonElement>(".insert-image-insert");
    expect(button).not.toBeNull();
    return button!;
  }

  function cancelButton(dialog: HTMLElement): HTMLButtonElement {
    const button = dialog.querySelector<HTMLButtonElement>(".insert-image-cancel");
    expect(button).not.toBeNull();
    return button!;
  }

  function errorText(dialog: HTMLElement): string | null {
    const error = dialog.querySelector(".insert-image-error");
    return error ? (error.textContent ?? "") : null;
  }

  function statusLine(editor: HTMLElement): string {
    return editor.querySelector(".article-editor-save-status")?.textContent ?? "";
  }

  async function clickButton(el: HTMLButtonElement): Promise<void> {
    await act(async () => {
      el.click();
    });
    await flush();
  }

  it("opens an accessible dialog on the From URL tab with focus in the URL field", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      // Closed state: no dialog in the DOM.
      expect(imageDialog(mounted.host)).toBeNull();

      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host);
      expect(dialog).not.toBeNull();
      expect(dialog!.getAttribute("role")).toBe("dialog");
      expect(dialog!.getAttribute("aria-modal")).toBe("true");

      // The accessible name comes from the visible "Insert Image" title.
      const labelId = dialog!.getAttribute("aria-labelledby");
      const title = document.getElementById(labelId ?? "");
      expect(title?.textContent).toBe("Insert Image");

      // Three source tabs; opens on From URL.
      const tabs = Array.from(dialog!.querySelectorAll<HTMLButtonElement>(".insert-image-tab"));
      expect(tabs.map((t) => t.textContent?.trim())).toEqual([
        "Upload Unavailable",
        "From repository Unavailable",
        "From URL",
      ]);
      const tablist = dialog!.querySelector(".insert-image-tabs");
      expect(tablist?.getAttribute("role")).toBe("tablist");
      expect(tablist?.getAttribute("aria-label")).toBe("Image source");
      for (const tab of tabs) {
        expect(tab.getAttribute("role")).toBe("tab");
      }
      expect(tabs[2].getAttribute("aria-selected")).toBe("true");
      expect(tabs[0].getAttribute("aria-selected")).toBe("false");
      expect(tabs[1].getAttribute("aria-selected")).toBe("false");

      // The panel is labelled by the selected tab.
      const panel = dialog!.querySelector(".insert-image-panel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(tabs[2].id);

      // Focus opens in the URL field.
      expect(document.activeElement).toBe(urlInput(dialog!));
    } finally {
      mounted.unmount();
    }
  });

  it("announces the unavailable tabs to assistive technology and keeps them inert", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      const tabs = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".insert-image-tab"));

      // Upload and From repository are aria-disabled (focusable, so the
      // state is discoverable) AND carry a textual "Unavailable" note —
      // the state is not conveyed by color or cursor alone.
      expect(tabs[0].getAttribute("aria-disabled")).toBe("true");
      expect(tabs[1].getAttribute("aria-disabled")).toBe("true");
      expect(tabs[0].textContent).toContain("Unavailable");
      expect(tabs[1].textContent).toContain("Unavailable");
      expect(tabs[2].getAttribute("aria-disabled")).toBeNull();

      // Clicking an unavailable tab neither selects it nor makes any API
      // request and never implies an image was uploaded.
      await clickButton(tabs[0]);
      await clickButton(tabs[1]);
      expect(tabs[0].getAttribute("aria-selected")).toBe("false");
      expect(tabs[1].getAttribute("aria-selected")).toBe("false");
      expect(tabs[2].getAttribute("aria-selected")).toBe("true");
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("inserts ![alt](url) at the saved caret, marks the draft dirty, and writes nothing", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;
      const at = original.indexOf("body text");
      expect(at).toBeGreaterThan(0);

      // Put the caret mid-body, then open the dialog — the selection is
      // captured here and the insertion must land exactly there.
      focusElement(canvas);
      canvas.setSelectionRange(at, at);
      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");
      await setValue(altInput(dialog), "My alt");
      await clickButton(insertButton(dialog));

      const markdown = "![My alt](https://example.com/i.png)";
      expect(canvas.value).toBe(
        original.slice(0, at) + markdown + original.slice(at),
      );
      // The caret sits just past the inserted Markdown.
      expect(canvas.selectionStart).toBe(at + markdown.length);
      expect(canvas.selectionEnd).toBe(at + markdown.length);
      // Focus returned to the editor body.
      expect(document.activeElement).toBe(canvas);

      // Draft-only: the status line flips to unsaved, but no content write
      // of any kind was made (no save, publish, or repository write).
      expect(statusLine(editor)).toBe("Unsaved changes");
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("replaces the current selection with the image Markdown", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;
      const start = original.indexOf("body");
      const end = start + "body".length;

      focusElement(canvas);
      canvas.setSelectionRange(start, end);
      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");
      await setValue(altInput(dialog), "Alt");
      await clickButton(insertButton(dialog));

      const markdown = "![Alt](https://example.com/i.png)";
      expect(canvas.value).toBe(
        original.slice(0, start) + markdown + original.slice(end),
      );
      expect(made.updateCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("keeps balanced-parenthesis URLs and punctuation in alt text structurally valid", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;
      const at = original.indexOf("body text");

      focusElement(canvas);
      canvas.setSelectionRange(at, at);
      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(
        urlInput(dialog),
        "https://en.wikipedia.org/wiki/Foo_(bar).png",
      );
      await setValue(altInput(dialog), 'Cat "x" & [y]');
      await clickButton(insertButton(dialog));

      // Alt punctuation is encoded as HTML character references; the
      // URL survives verbatim.
      const markdown = '![Cat "x" &amp; &#91;y&#93;](https://en.wikipedia.org/wiki/Foo_(bar).png)';
      expect(canvas.value).toContain(markdown);
      expect(canvas.value).toBe(
        original.slice(0, at) + markdown + original.slice(at),
      );
      expect(made.updateCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("validates the URL field with specific, announced feedback and never inserts", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;

      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;

      // Empty URL: specific prompt, announced, aria-invalid, dialog stays open.
      await clickButton(insertButton(dialog));
      expect(errorText(dialog)).toBe("Enter an image URL.");
      expect(dialog.querySelector(".insert-image-error")?.getAttribute("role")).toBe("alert");
      expect(urlInput(dialog).getAttribute("aria-invalid")).toBe("true");
      const errorId = urlInput(dialog).getAttribute("aria-describedby");
      expect(errorId).not.toBeNull();
      expect(document.getElementById(errorId ?? "")?.textContent).toContain(
        "Enter an image URL.",
      );
      expect(imageDialog(mounted.host)).not.toBeNull();
      expect(canvas.value).toBe(original);

      // Non-http(s) scheme.
      await setValue(urlInput(dialog), "ftp://example.com/i.png");
      await clickButton(insertButton(dialog));
      expect(errorText(dialog)).toBe(
        "The image URL must start with http:// or https://.",
      );
      expect(canvas.value).toBe(original);

      // Internal whitespace.
      await setValue(urlInput(dialog), "https://example.com/a b.png");
      await clickButton(insertButton(dialog));
      expect(errorText(dialog)).toContain("Percent-encode spaces as %20");

      // Unbalanced parentheses.
      await setValue(urlInput(dialog), "https://example.com/a)b.png)");
      await clickButton(insertButton(dialog));
      expect(errorText(dialog)).toBe("The image URL contains unbalanced parentheses.");

      // Host-less URL (empty authority): the platform parser refuses it.
      await setValue(urlInput(dialog), "http://:8080/i.png");
      await clickButton(insertButton(dialog));
      expect(errorText(dialog)).toBe(
        "The image URL is not a valid absolute URL. Enter a complete address, e.g. https://example.com/i.png.",
      );

      // Nothing was inserted and nothing was written.
      expect(canvas.value).toBe(original);
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("Cancel closes with the draft unchanged and focus back on the toolbar button", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;

      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");
      await setValue(altInput(dialog), "typed but not inserted");

      await clickButton(cancelButton(dialog));
      expect(imageDialog(mounted.host)).toBeNull();
      expect(canvas.value).toBe(original);
      expect(statusLine(editor)).not.toBe("Unsaved changes");
      expect(document.activeElement).toBe(insertImageButton(editor));
      expect(made.updateCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("Escape closes like Cancel", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;

      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");

      await pressKey(dialog, "Escape");
      expect(imageDialog(mounted.host)).toBeNull();
      expect(canvas.value).toBe(original);
      expect(document.activeElement).toBe(insertImageButton(editor));
      expect(made.updateCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("traps Tab focus inside the dialog", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;

      // Focusable order inside the panel: Upload tab, From repository tab,
      // From URL tab, URL input, alt input, Cancel, Insert.
      const tabs = Array.from(dialog.querySelectorAll<HTMLButtonElement>(".insert-image-tab"));
      const first = tabs[0];
      const last = insertButton(dialog);

      // Tab from the last control wraps to the first.
      focusElement(last);
      await pressKey(dialog, "Tab");
      expect(document.activeElement).toBe(first);

      // Shift+Tab from the first wraps to the last.
      focusElement(first);
      await pressKey(dialog, "Tab", { shiftKey: true });
      expect(document.activeElement).toBe(last);
    } finally {
      mounted.unmount();
    }
  });

  it("does not let editor shortcuts fire from inside the dialog", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;

      await clickButton(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;

      // Ctrl/Cmd+S inside the modal must not trigger a save.
      await pressKey(dialog, "s", { metaKey: true });
      expect(made.updateCalls).toHaveLength(0);
      expect(canvas.value).toBe(original);
      expect(imageDialog(mounted.host)).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("stays disabled in a read-only editor with the honest session reason", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({ repos: [BLOG], files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      const button = insertImageButton(editor);
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("title")).toBe(
        "Saving requires a connected session with write access.",
      );
      await clickButton(button);
      expect(imageDialog(mounted.host)).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("disables the toolbar button while a save is in flight", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      deferUpdate: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      await setValue(canvas, `${canvas.value}\nEdited during the in-flight check.`);

      const button = insertImageButton(editor);
      expect(button.disabled).toBe(false);

      const save = editor.querySelector<HTMLButtonElement>(".article-editor-save")!;
      await clickButton(save);
      expect(button.disabled).toBe(true);

      made.resolveUpdate();
      await flush();
      expect(button.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("disables the toolbar button while a save conflict is open and re-enables it after Keep editing", async () => {
    window.innerWidth = 1024;
    // The real 409 update contract (mirrors the Task 4.4 fixture —
    // block-scoped there): HTTP 409, code "SHA_CONFLICT", currentSha.
    const shaConflictDetail = {
      code: "SHA_CONFLICT",
      message: "The file changed after it was loaded. Please reload and try again.",
      retryable: false,
      status: 409,
      currentSha: "sha-remote-new",
    } as ErrorDetail & { currentSha: string };
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
      updateReject: shaConflictDetail,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      await setValue(canvas, `${canvas.value}\nEdited before the conflict.`);
      const edited = canvas.value;

      const button = insertImageButton(editor);
      // Enabled with a clean draft before any conflict exists.
      expect(button.disabled).toBe(false);

      // The save is rejected with the real 409 SHA_CONFLICT envelope,
      // which opens the block-local conflict choice.
      const save = editor.querySelector<HTMLButtonElement>(".article-editor-save")!;
      await clickButton(save);
      expect(editor.querySelector(".article-editor-conflict")).not.toBeNull();

      // While the conflict choice is open, the toolbar button is disabled
      // (mirroring the openImageDialog/insertImageFromDialog guards) and
      // a click cannot open the dialog or write anything.
      expect(button.disabled).toBe(true);
      await clickButton(button);
      expect(imageDialog(mounted.host)).toBeNull();
      expect(made.updateCalls).toHaveLength(1);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);

      // "Keep editing" resolves the conflict (the warning banner remains);
      // the button is usable again with the draft intact.
      const keep = editor.querySelector<HTMLButtonElement>(".article-editor-conflict-keep")!;
      await clickButton(keep);
      expect(editor.querySelector(".article-editor-conflict")).toBeNull();
      expect(button.disabled).toBe(false);
      expect(canvas.value).toBe(edited);
    } finally {
      mounted.unmount();
    }
  });
});

describe("article editor — task 6.2 image metadata controls", () => {
  // Local helpers mirroring the 6.1 block (they are block-scoped there).
  function focusElement(el: Element): void {
    (el as HTMLElement).focus();
  }

  async function setValue(el: Element, value: string): Promise<void> {
    await act(async () => {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  async function clickElement(el: Element): Promise<void> {
    await act(async () => {
      (el as HTMLElement).click();
    });
    await flush();
  }

  async function openEditor(host: HTMLElement, title: string): Promise<HTMLElement> {
    const row = Array.from(host.querySelectorAll(".article-row")).find((r) =>
      r.textContent?.includes(title),
    );
    expect(row).toBeDefined();
    const action = row?.querySelector(".article-row-action");
    await act(async () => {
      action?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    await flush();
    const editor = host.querySelector<HTMLElement>(".article-editor");
    expect(editor).not.toBeNull();
    return editor!;
  }

  function imageDialog(host: HTMLElement): HTMLElement | null {
    return host.querySelector<HTMLElement>(".insert-image-dialog");
  }

  function insertImageButton(editor: HTMLElement): HTMLButtonElement {
    const buttons = Array.from(
      editor.querySelectorAll<HTMLButtonElement>(".article-editor-tool"),
    );
    const button = buttons.find((b) => b.textContent?.trim() === "Insert Image");
    expect(button).toBeDefined();
    return button!;
  }

  function urlInput(dialog: HTMLElement): HTMLInputElement {
    const input = dialog.querySelector<HTMLInputElement>(
      '.insert-image-input[inputmode="url"]',
    );
    expect(input).not.toBeNull();
    return input!;
  }

  function altInput(dialog: HTMLElement): HTMLInputElement {
    const inputs = Array.from(
      dialog.querySelectorAll<HTMLInputElement>(".insert-image-input"),
    );
    // The URL input carries inputmode="url"; the alt input is the other one.
    const input = inputs.find((i) => i.getAttribute("inputmode") !== "url");
    expect(input).toBeDefined();
    return input!;
  }

  function insertButton(dialog: HTMLElement): HTMLButtonElement {
    const button = dialog.querySelector<HTMLButtonElement>(".insert-image-insert");
    expect(button).not.toBeNull();
    return button!;
  }

  function decorativeCheckbox(dialog: HTMLElement): HTMLInputElement {
    const input = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(input).not.toBeNull();
    return input!;
  }

  function errorText(dialog: HTMLElement): string | null {
    const error = dialog.querySelector(".insert-image-error");
    return error ? (error.textContent ?? "") : null;
  }

  function statusLine(editor: HTMLElement): string {
    return editor.querySelector(".article-editor-save-status")?.textContent ?? "";
  }

  it("renders the Decorative option and inert, visibly unavailable metadata controls", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");

      await clickElement(insertImageButton(editor));
      const dialog = imageDialog(mounted.host);
      expect(dialog).not.toBeNull();

      // The decorative option is a real checkbox — unchecked by default,
      // keyboard-reachable (inside the focus trap), and distinct from the
      // informative alt input, which starts enabled. The checkbox state,
      // not a blank text field, is what marks an image as explicitly
      // decorative (design §8).
      const checkbox = decorativeCheckbox(dialog!);
      expect(checkbox.checked).toBe(false);
      expect(checkbox.disabled).toBe(false);
      expect(checkbox.closest("label")?.textContent?.trim()).toContain("Decorative image");
      const focusables = Array.from(
        dialog!.querySelectorAll<HTMLElement>(
          'button, input, textarea, select, [tabindex]',
        ),
      ).filter(
        (el) =>
          !el.hasAttribute("disabled") && el.getAttribute("tabindex") !== "-1",
      );
      expect(focusables).toContain(checkbox);
      expect(altInput(dialog!).disabled).toBe(false);

      // The hint explains the two choices: alt text is required, or the
      // checkbox marks the image explicitly decorative (empty alt).
      const hint = dialog!.querySelector(".insert-image-hint");
      expect(hint?.textContent).toContain("required");
      expect(hint?.textContent).toContain("Decorative image");
      expect(altInput(dialog!).getAttribute("aria-describedby")).toBeTruthy();
      expect(checkbox.getAttribute("aria-describedby")).toBeTruthy();

      // Caption, filename, dimensions, and size: present, inert (real
      // disabled state), and visibly labeled unavailable — and excluded
      // from the focus trap by the disabled filter.
      const metadata = dialog!.querySelector(".insert-image-metadata");
      expect(metadata).not.toBeNull();
      expect(metadata!.getAttribute("role")).toBe("group");
      expect(metadata!.getAttribute("aria-labelledby")).toBeTruthy();
      expect(
        metadata!.querySelector(".insert-image-metadata-note")?.textContent,
      ).toContain("Unavailable");
      const labels = Array.from(metadata!.querySelectorAll("label")).map(
        (label) => label.textContent?.trim(),
      );
      expect(labels).toEqual(["Caption", "Filename", "Dimensions", "Size"]);
      const inputs = Array.from(
        metadata!.querySelectorAll<HTMLInputElement>("input"),
      );
      expect(inputs).toHaveLength(4);
      for (const input of inputs) {
        expect(input.disabled).toBe(true);
        expect(input.value).toBe("");
      }

      // The preview is an inert placeholder — visibly labeled unavailable,
      // and it must not load the image itself.
      const preview = dialog!.querySelector(".insert-image-preview");
      expect(preview?.textContent).toContain("Unavailable");
      expect(dialog!.querySelector("img")).toBeNull();

      // Operating the inert controls changes nothing and calls no API.
      for (const input of inputs) {
        input.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      preview!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flush();
      for (const input of inputs) {
        expect(input.value).toBe("");
      }
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("inserts ![](url) for decorative even with retained alt text; toggling off restores it", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;
      const at = original.indexOf("body text");
      expect(at).toBeGreaterThan(0);

      focusElement(canvas);
      canvas.setSelectionRange(at, at);
      await clickElement(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");
      await setValue(altInput(dialog), "Kept alt");

      // Decorative on: the alt input is disabled, but the typed text is
      // kept in the field — not cleared — and the hint documents the mode.
      const checkbox = decorativeCheckbox(dialog);
      await clickElement(checkbox);
      expect(checkbox.checked).toBe(true);
      expect(altInput(dialog).disabled).toBe(true);
      expect(altInput(dialog).value).toBe("Kept alt");
      expect(dialog.querySelector(".insert-image-hint")?.textContent).toContain(
        "empty alt",
      );

      // Toggling decorative off restores the informative text, enabled.
      await clickElement(checkbox);
      expect(checkbox.checked).toBe(false);
      expect(altInput(dialog).disabled).toBe(false);
      expect(altInput(dialog).value).toBe("Kept alt");

      // Decorative on again: insertion ignores the retained alt text and
      // produces the explicit empty-alt Markdown at the saved caret.
      await clickElement(checkbox);
      expect(checkbox.checked).toBe(true);
      await clickElement(insertButton(dialog));

      const markdown = "![](https://example.com/i.png)";
      expect(canvas.value).toBe(
        original.slice(0, at) + markdown + original.slice(at),
      );
      expect(canvas.selectionStart).toBe(at + markdown.length);
      expect(canvas.selectionEnd).toBe(at + markdown.length);
      expect(statusLine(editor)).toBe("Unsaved changes");
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("rejects blank or whitespace-only informative alt with an announced error on the alt field, then succeeds once Decorative is checked", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;
      const at = original.indexOf("body text");
      expect(at).toBeGreaterThan(0);

      focusElement(canvas);
      canvas.setSelectionRange(at, at);
      await clickElement(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await setValue(urlInput(dialog), "https://example.com/i.png");

      // Blank informative alt: rejected. The dialog stays open, the error is
      // announced and associated with the alt field, focus moves there, and
      // the draft is untouched.
      await clickElement(insertButton(dialog));
      expect(errorText(dialog)).toBe(
        "Enter alt text describing the image, or check Decorative image if it is purely decorative.",
      );
      expect(imageDialog(mounted.host)).not.toBeNull();
      const errorEl = dialog.querySelector<HTMLElement>(".insert-image-error");
      expect(errorEl?.getAttribute("role")).toBe("alert");
      const alt = altInput(dialog);
      expect(alt.getAttribute("aria-invalid")).toBe("true");
      expect(alt.getAttribute("aria-describedby")?.split(" ")).toContain(errorEl!.id);
      expect(document.activeElement).toBe(alt);
      expect(canvas.value).toBe(original);

      // Whitespace-only alt counts as blank — same rejection.
      await setValue(alt, "   ");
      await clickElement(insertButton(dialog));
      expect(errorText(dialog)).toBe(
        "Enter alt text describing the image, or check Decorative image if it is purely decorative.",
      );
      expect(document.activeElement).toBe(altInput(dialog));
      expect(canvas.value).toBe(original);

      // Checking Decorative immediately clears the outstanding alt error
      // and its invalid state — before Insert — while the informative text
      // is retained in the (now disabled) field.
      await clickElement(decorativeCheckbox(dialog));
      expect(errorText(dialog)).toBe(null);
      expect(alt.getAttribute("aria-invalid")).toBe("false");
      expect(alt.value).toBe("   ");
      // Insertion then proceeds with empty alt at the saved caret, draft only.
      await clickElement(insertButton(dialog));
      const markdown = "![](https://example.com/i.png)";
      expect(canvas.value).toBe(
        original.slice(0, at) + markdown + original.slice(at),
      );
      expect(statusLine(editor)).toBe("Unsaved changes");
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });

  it("still validates the URL while decorative mode is on", async () => {
    window.innerWidth = 1024;
    const made = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      sessionWithToken: true,
    });
    const mounted = await renderApp(made.client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      const canvas = editor.querySelector<HTMLTextAreaElement>(".article-editor-canvas")!;
      const original = canvas.value;

      await clickElement(insertImageButton(editor));
      const dialog = imageDialog(mounted.host)!;
      await clickElement(decorativeCheckbox(dialog));
      expect(decorativeCheckbox(dialog).checked).toBe(true);

      await clickElement(insertButton(dialog));
      expect(errorText(dialog)).toBe("Enter an image URL.");
      expect(imageDialog(mounted.host)).not.toBeNull();
      expect(canvas.value).toBe(original);
      expect(made.updateCalls).toHaveLength(0);
      expect(made.createCalls).toHaveLength(0);
      expect(made.renameCalls).toHaveLength(0);
    } finally {
      mounted.unmount();
    }
  });
});
