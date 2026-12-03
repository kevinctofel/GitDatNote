// @vitest-environment happy-dom
/**
 * Article list component tests (design-gitdatnote-ui task 3.1, extended by
 * task 3.2):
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
 * - the per-row ⋯ affordance exists, clearly unavailable in 3.1 (its
 *   actions land in 3.3), with an accessible explanation;
 * - no New Article control is presented until task 3.3;
 * - the list stays tied to the selected repository: no live content requests
 *   in sample preview or while disconnected, no stale rows after a
 *   repository switch, and session loss clears the loaded list;
 * - a failed file read or invalid front matter is an honest error, never a
 *   partial list presented as complete;
 * - no horizontal overflow at 320/768/1024/1280 px (unit-level layout check).
 *
 * All API data is mocked/local — no network, no SecondBrain.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/web/api";
import type { ApiClient, SessionOutcome } from "../../src/web/api";
import { formatArticleDate } from "../../src/web/articles";
import type { ContentResult, Repository } from "../../src/shared/types";
import { App } from "../../src/web/App";
import { ThemeProvider } from "../../src/web/theme/theme-provider";
import { flush, mount, rerender } from "./test-utils";

const CONNECTED: SessionOutcome = {
  state: {
    connected: true,
    user: { login: "octo-tester", name: "Octo Tester" },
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
  /** Fixture key (`owner/name/relative-path`) that rejects on read. */
  failFile?: string;
  /** Fixture key whose root listing never settles (manual resolution). */
  deferListingFor?: string;
}

interface ContentClient {
  client: ApiClient;
  calls: Array<{ owner: string; repo: string; path: string }>;
  resolveDeferredListing: (key: string) => void;
}

function makeContentClient(options: ContentClientOptions): ContentClient {
  const calls: Array<{ owner: string; repo: string; path: string }> = [];
  const deferredResolvers = new Map<string, (value: ContentResult) => void>();

  const client = {
    getSession: () => Promise.resolve(CONNECTED),
    listRepositories: () => Promise.resolve(options.repos),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
    readContent(owner: string, repo: string, path: string): Promise<ContentResult> {
      calls.push({ owner, repo, path });
      const base = `${owner}/${repo}`;
      const key = path === "" ? `${base}/<root>` : `${base}/${path}`;
      if (path === "" && options.deferListingFor === key) {
        return new Promise<ContentResult>((resolve) => {
          deferredResolvers.set(key, resolve);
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
        sha: "sha-x",
        size: content.length,
      });
    },
  } as unknown as ApiClient;

  return {
    client,
    calls,
    resolveDeferredListing(key: string): void {
      const base = key.slice(0, key.indexOf("<root>")); // "owner/name/"
      const children = Object.keys(options.files)
        .filter((k) => k.startsWith(base) && k.length > base.length)
        .map((k) => k.slice(base.length))
        .map((name) => ({ name, type: "file" as const, sha: "sha-x", size: 1 }));
      deferredResolvers.get(key)?.({ type: "directory", path: "", children });
    },
  };
}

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

      // Per-row ⋯ affordance: retained structure, clearly unavailable in
      // 3.1 (its actions land in 3.3), with an accessible explanation.
      const menuButtons = mounted.host.querySelectorAll(".article-menu-toggle");
      expect(menuButtons.length).toBe(4);
      const first = menuButtons[0] as HTMLButtonElement;
      expect(first.textContent).toContain("⋯");
      expect(first.disabled).toBe(true);
      expect(first.getAttribute("aria-label")).toMatch(
        /^More options for .* — unavailable$/,
      );
      const noteId = first.getAttribute("aria-describedby");
      expect(noteId).not.toBeNull();
      const note = document.getElementById(noteId!);
      expect(note).not.toBeNull();
      expect(note!.textContent).toMatch(/not available yet/i);
      // No menu can open: the affordance is unavailable, not dead.
      expect(mounted.host.querySelector(".article-menu")).toBeNull();
      // No New Article control anywhere on the screen (task 3.3). The
      // search field (task 3.2) is present, labeled, and empty.
      const screen = mounted.host.querySelector("main");
      expect(screen?.textContent).not.toContain("New Article");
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

describe("article list — honest errors (no partial list as complete)", () => {
  it("a failed file read is an honest error with retry, and no rows render", async () => {
    const { client } = makeContentClient({
      repos: [BLOG],
      files: BLOG_FILES,
      failFile: "octo/blog/alpha.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();
      expect(mounted.host.querySelector("[role='alert']")?.textContent).toContain(
        "unavailable",
      );
      const retry = Array.from(
        mounted.host.querySelectorAll<HTMLButtonElement>("button"),
      ).find((b) => b.textContent?.trim() === "Try again");
      expect(retry).not.toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it("invalid front matter is an honest error, and no partial list renders", async () => {
    const broken = {
      ...BLOG_FILES,
      "octo/blog/broken.md": `---
title: "Broken"
unterminated: front matter
`,
    };
    const { client } = makeContentClient({ repos: [BLOG], files: broken });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();
      expect(mounted.host.querySelector(".article-error")?.textContent).toContain(
        "front matter",
      );
    } finally {
      mounted.unmount();
    }
  });

  it("the error is tied to the repository that failed: switching repositories recovers a healthy list", async () => {
    const { client } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      failFile: "octo/blog/beta.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      await selectRepo(mounted.host, "octo", "blog");
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);
      // Switching repositories replaces the failure with the new list.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-error")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual(["Journal One"]);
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

  it("switching from a failed repository to one whose listing is pending never shows the old error under the new label", async () => {
    const { client, resolveDeferredListing } = makeContentClient({
      repos: [BLOG, JOURNAL],
      files: { ...BLOG_FILES, ...JOURNAL_FILES },
      deferListingFor: "octo/journal/<root>",
      failFile: "octo/blog/beta.md",
    });
    const mounted = await renderApp(client);
    try {
      await openArticles(mounted.host);
      // The blog listing fails: an honest error tied to the blog.
      await selectRepo(mounted.host, "octo", "blog");
      expect(mounted.host.querySelector(".article-error")).not.toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);

      // Switch to the journal before its listing settles: the old blog
      // error must not appear under the journal label.
      await selectRepo(mounted.host, "octo", "journal");
      expect(mounted.host.querySelector(".article-error")).toBeNull();
      expect(rowTitles(mounted.host)).toEqual([]);
      expect(mounted.host.querySelector(".article-list-skeleton")).not.toBeNull();

      // The journal's own response settles: its rows, still no error.
      resolveDeferredListing("octo/journal/<root>");
      await flush();
      expect(mounted.host.querySelector(".article-error")).toBeNull();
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
      expect(m1.host.querySelector(".article-empty")?.textContent).toBe(
        "No articles were found in octo/blog.",
      );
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
