// @vitest-environment happy-dom
/**
 * Shared unsaved-edit exit guard (task 4.3 follow-up) component tests.
 *
 * The editor's unsaved state is registered with the app, and every
 * user-initiated in-app exit that can unmount the open editor — shell
 * navigation, repository selection, and "Back to articles" — consults the
 * same guard:
 *
 * - clean editor (no unsaved edits, no save in flight): exit proceeds
 *   without a prompt;
 * - dirty editor: confirm; cancel keeps the same repository, editor, and
 *   edits; confirm proceeds;
 * - save in flight: the exit is refused even if the user confirms, so the
 *   in-flight save is never abandoned through navigation or repository
 *   switching;
 * - session loss never consults the guard: the editor unmounts with the
 *   app's reconciliation, leaving no prompt loop or inaccessible editor.
 *
 * All API data is mocked/local — no network, no SecondBrain.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/web/api";
import type { ApiClient, SessionOutcome } from "../../src/web/api";
import type { ContentResult, Repository } from "../../shared/types";
import { App } from "../../src/web/App";
import { ThemeProvider } from "../../src/web/theme/theme-provider";
import {
  CLEAN_EXIT_STATE,
  IN_FLIGHT_EXIT_MESSAGE,
  UNSAVED_EXIT_MESSAGE,
  confirmUnsavedExit,
} from "../../src/web/unsaved-exit-guard";
import { flush, mount, rerender } from "./test-utils";

const CONNECTED: SessionOutcome = {
  state: {
    connected: true,
    user: { login: "octo-tester", name: "Octo Tester" },
    csrfToken:
      "9f2c4e7a1b83d05f6c1e4a9b2d7f03c8e5a61b4d90f3c7a2e8b5d1f40c6a9320",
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

const BLOG_FILES: Record<string, string> = {
  "octo/blog/alpha.md": `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text.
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

interface MakeClientOptions {
  files: Record<string, string>;
  /** updateContent never settles until resolveUpdate() is called. */
  deferUpdate?: boolean;
}

interface ContentClient {
  client: ApiClient;
  resolveUpdate: (value: { path: string; sha: string }) => void;
}

function makeGuardClient(options: MakeClientOptions): ContentClient {
  let updateResolve: ((value: { path: string; sha: string }) => void) | null =
    null;
  const client = {
    getSession: () => Promise.resolve(CONNECTED),
    listRepositories: () => Promise.resolve([BLOG, JOURNAL]),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
    readContent(owner: string, repo: string, path: string): Promise<ContentResult> {
      const base = `${owner}/${repo}`;
      if (path === "") {
        const children = Object.keys(options.files)
          .filter((k) => k.startsWith(`${base}/`) && k.length > base.length + 1)
          .map((k) => k.slice(base.length + 1))
          .map((name) => ({ name, type: "file" as const, sha: "sha-x", size: 1 }));
        return Promise.resolve({ type: "directory", path: "", children });
      }
      const content = options.files[`${base}/${path}`];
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
        sha: "sha-x",
        size: content.length,
      });
    },
    updateContent(
      owner: string,
      repo: string,
      path: string,
    ): Promise<{ path: string; sha: string }> {
      if (options.deferUpdate) {
        return new Promise<{ path: string; sha: string }>((resolve) => {
          updateResolve = resolve;
        });
      }
      return Promise.resolve({ path, sha: "sha-updated" });
    },
  } as unknown as ApiClient;

  return {
    client,
    resolveUpdate(value: { path: string; sha: string }): void {
      updateResolve?.(value);
      updateResolve = null;
    },
  };
}

function makeDisconnectedClient(): ApiClient {
  return {
    getSession: () => Promise.resolve(DISCONNECTED),
    listRepositories: () => Promise.resolve([]),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
  } as unknown as ApiClient;
}

function renderApp(client: ApiClient) {
  return mount(
    <ThemeProvider>
      <App client={client} />
    </ThemeProvider>,
  );
}

function navButton(host: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.textContent?.trim() === label,
  );
  if (found === undefined) throw new Error(`no nav button labeled ${label}`);
  return found;
}

async function clickNav(host: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    navButton(host, label).click();
  });
  await flush();
}

async function openArticles(host: HTMLElement): Promise<void> {
  await clickNav(host, "Articles");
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

function selectedRepoValue(host: HTMLElement): string {
  const select = host.querySelector<HTMLSelectElement>(".repo-area select");
  if (select === null) throw new Error("no repository select rendered");
  return select.value;
}

function editorOf(host: HTMLElement): HTMLElement {
  const editor = host.querySelector<HTMLElement>(".article-editor");
  if (editor === null) throw new Error("editor did not render");
  return editor;
}

function rowFor(host: HTMLElement, title: string): HTMLElement | null {
  const rows = Array.from(host.querySelectorAll<HTMLElement>(".article-row"));
  return (
    rows.find(
      (r) => (r.querySelector(".article-title")?.textContent ?? "") === title,
    ) ?? null
  );
}

async function openEditor(
  host: HTMLElement,
  title: string,
): Promise<HTMLElement> {
  const row = rowFor(host, title);
  if (row === null) throw new Error(`no row titled ${title}`);
  const primary = row.querySelector<HTMLButtonElement>(".article-row-action");
  if (primary === null) throw new Error("row has no primary action");
  await act(async () => {
    primary.click();
  });
  await flush();
  return editorOf(host);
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

function statusLine(editor: HTMLElement): string {
  const line = editor.querySelector(".article-editor-save-status");
  if (line === null) throw new Error("no status line rendered");
  return line.textContent ?? "";
}

async function dirtyTheEditor(editor: HTMLElement): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    setter.call(canvas(editor), "# Alpha\n\nDirty body.\n");
    canvas(editor).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

interface ConfirmSpy {
  calls: number;
  answer: boolean;
  messages: string[];
  restore: () => void;
}

function spyConfirm(answer: boolean): ConfirmSpy {
  const original = window.confirm;
  const spy: ConfirmSpy = {
    calls: 0,
    answer,
    messages: [],
    restore: () => {
      window.confirm = original;
    },
  };
  window.confirm = (message: string) => {
    spy.calls += 1;
    spy.messages.push(message);
    return spy.answer;
  };
  return spy;
}

describe("confirmUnsavedExit (unit)", () => {
  it("a clean state proceeds without a prompt", () => {
    const spy = spyConfirm(false);
    try {
      expect(confirmUnsavedExit(CLEAN_EXIT_STATE)).toBe(true);
      expect(spy.calls).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it("a dirty state asks; cancel refuses, confirm proceeds", () => {
    const spy = spyConfirm(false);
    try {
      expect(confirmUnsavedExit({ dirty: true, inFlight: false })).toBe(false);
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(UNSAVED_EXIT_MESSAGE);
      spy.answer = true;
      expect(confirmUnsavedExit({ dirty: true, inFlight: false })).toBe(true);
      expect(spy.calls).toBe(2);
    } finally {
      spy.restore();
    }
  });

  it("an in-flight save is refused even after a confirm", () => {
    const spy = spyConfirm(true);
    try {
      expect(confirmUnsavedExit({ dirty: false, inFlight: true })).toBe(false);
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(IN_FLIGHT_EXIT_MESSAGE);
    } finally {
      spy.restore();
    }
  });

  it("a dirty editor with an in-flight save is refused even after a confirm", () => {
    const spy = spyConfirm(true);
    try {
      expect(confirmUnsavedExit({ dirty: true, inFlight: true })).toBe(false);
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(IN_FLIGHT_EXIT_MESSAGE);
    } finally {
      spy.restore();
    }
  });
});

describe("shared unsaved-exit guard — shell navigation", () => {
  afterEach(() => {
    window.confirm = () => true;
  });

  it("a dirty editor blocks shell navigation: cancel keeps the same repository, editor, and edits; confirm leaves", async () => {
    const made = makeGuardClient({ files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(false);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);
      expect(statusLine(editor)).toBe("Unsaved changes");

      // Shell navigation away from Articles (Drafts is a placeholder
      // screen) asks first.
      await clickNav(mounted.host, "Drafts");
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(UNSAVED_EXIT_MESSAGE);

      // Cancel: still on Articles, same repository, editor open, edits
      // intact.
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(selectedRepoValue(mounted.host)).toBe("octo/blog");
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");

      // Confirm: navigation proceeds and the editor unmounts.
      spy.answer = true;
      await clickNav(mounted.host, "Drafts");
      expect(spy.calls).toBe(2);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      const headings = Array.from(
        mounted.host.querySelectorAll("h1"),
      ).map((h) => h.textContent);
      expect(headings).toContain("Drafts");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("a clean editor leaves via shell navigation without a prompt", async () => {
    const made = makeGuardClient({ files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openEditor(mounted.host, "Alpha: First Post");

      await clickNav(mounted.host, "Drafts");
      expect(spy.calls).toBe(0);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      const headings = Array.from(
        mounted.host.querySelectorAll("h1"),
      ).map((h) => h.textContent);
      expect(headings).toContain("Drafts");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("re-selecting the current screen while dirty never prompts and keeps the editor mounted", async () => {
    const made = makeGuardClient({ files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);

      await clickNav(mounted.host, "Articles");
      expect(spy.calls).toBe(0);
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");
      expect(selectedRepoValue(mounted.host)).toBe("octo/blog");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("opening Settings while dirty: cancel keeps the editor; confirm opens the hub", async () => {
    const made = makeGuardClient({ files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(false);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);

      await clickNav(mounted.host, "Settings");
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(UNSAVED_EXIT_MESSAGE);
      // Cancel: the hub stays closed, editor open with edits.
      expect(mounted.host.querySelector("#settings-hub")).toBeNull();
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");

      // Confirm: the hub opens and the editor unmounts.
      spy.answer = true;
      await clickNav(mounted.host, "Settings");
      expect(spy.calls).toBe(2);
      expect(mounted.host.querySelector("#settings-hub")).not.toBeNull();
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });
});

describe("shared unsaved-exit guard — repository selection", () => {
  afterEach(() => {
    window.confirm = () => true;
  });

  it("a dirty editor blocks a repository switch: cancel keeps the repository, editor, and edits; confirm switches", async () => {
    const made = makeGuardClient({ files: { ...BLOG_FILES, ...JOURNAL_FILES } });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(false);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);
      expect(statusLine(editor)).toBe("Unsaved changes");

      // Switching to a different repository unmounts the editor, so it
      // asks first.
      await selectRepo(mounted.host, "octo", "journal");
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(UNSAVED_EXIT_MESSAGE);

      // Cancel: same repository, editor open, edits intact.
      expect(selectedRepoValue(mounted.host)).toBe("octo/blog");
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");

      // Confirm: the repository switches and the list reloads.
      spy.answer = true;
      await selectRepo(mounted.host, "octo", "journal");
      expect(spy.calls).toBe(2);
      expect(selectedRepoValue(mounted.host)).toBe("octo/journal");
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Journal One")).not.toBeNull();
      expect(rowFor(mounted.host, "Alpha: First Post")).toBeNull();
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("re-selecting the current repository while dirty never prompts and keeps the editor", async () => {
    const made = makeGuardClient({ files: { ...BLOG_FILES, ...JOURNAL_FILES } });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);

      await selectRepo(mounted.host, "octo", "blog");
      expect(spy.calls).toBe(0);
      expect(selectedRepoValue(mounted.host)).toBe("octo/blog");
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("a clean editor switches repositories without a prompt", async () => {
    const made = makeGuardClient({ files: { ...BLOG_FILES, ...JOURNAL_FILES } });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      await openEditor(mounted.host, "Alpha: First Post");

      await selectRepo(mounted.host, "octo", "journal");
      expect(spy.calls).toBe(0);
      expect(selectedRepoValue(mounted.host)).toBe("octo/journal");
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Journal One")).not.toBeNull();
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });
});

describe("shared unsaved-exit guard — in-flight saves", () => {
  afterEach(() => {
    window.confirm = () => true;
  });

  it("an in-flight save is never abandoned through shell navigation, even on confirm", async () => {
    const made = makeGuardClient({ files: BLOG_FILES, deferUpdate: true });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);

      await act(async () => {
        saveButton(editor).click();
      });
      await flush();
      expect(statusLine(editor)).toBe("Saving…");

      // Shell navigation while the save is in flight: the in-flight
      // message is shown and the exit is refused even when confirmed.
      await clickNav(mounted.host, "Drafts");
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(IN_FLIGHT_EXIT_MESSAGE);
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();
      expect(
        mounted.host.querySelector(".article-editor-canvas")?.value,
      ).toBe("# Alpha\n\nDirty body.\n");

      // Repository switching is refused the same way.
      await selectRepo(mounted.host, "octo", "journal");
      expect(spy.calls).toBe(2);
      expect(spy.messages[1]).toBe(IN_FLIGHT_EXIT_MESSAGE);
      expect(selectedRepoValue(mounted.host)).toBe("octo/blog");
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();

      // The save itself still completes normally afterwards.
      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusLine(editorOf(mounted.host))).toBe("Saved ✓");
      expect(canvas(editorOf(mounted.host)).value).toBe("# Alpha\n\nDirty body.\n");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });

  it("an in-flight save is never abandoned through Back, even on confirm", async () => {
    const made = makeGuardClient({ files: BLOG_FILES, deferUpdate: true });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(true);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);

      await act(async () => {
        saveButton(editor).click();
      });
      await flush();
      expect(statusLine(editor)).toBe("Saving…");

      const back = editor.querySelector<HTMLButtonElement>(".article-editor-back");
      if (back === null) throw new Error("no back button rendered");
      await act(async () => {
        back.click();
      });
      await flush();
      expect(spy.calls).toBe(1);
      expect(spy.messages[0]).toBe(IN_FLIGHT_EXIT_MESSAGE);
      expect(mounted.host.querySelector(".article-editor")).not.toBeNull();

      made.resolveUpdate({ path: "alpha.md", sha: "sha-after-save" });
      await flush();
      expect(statusLine(editorOf(mounted.host))).toBe("Saved ✓");
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });
});

describe("shared unsaved-exit guard — session loss", () => {
  it("session loss unmounts a dirty editor without a prompt and without trapping the user", async () => {
    const made = makeGuardClient({ files: BLOG_FILES });
    const mounted = await renderApp(made.client);
    const spy = spyConfirm(false);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      const editor = await openEditor(mounted.host, "Alpha: First Post");
      await dirtyTheEditor(editor);
      expect(statusLine(editor)).toBe("Unsaved changes");

      // The session is lost: the app reconciles to the disconnected view.
      // Session loss is not a user-initiated exit — no confirm prompt, and
      // no beforeunload guard or prompt loop is left behind an
      // inaccessible editor.
      await rerender(
        mounted,
        <ThemeProvider>
          <App client={makeDisconnectedClient()} />
        </ThemeProvider>,
      );
      await flush();
      expect(spy.calls).toBe(0);
      expect(mounted.host.querySelector(".article-editor")).toBeNull();
      expect(rowFor(mounted.host, "Alpha: First Post")).toBeNull();
    } finally {
      spy.restore();
      mounted.unmount();
    }
  });
});
