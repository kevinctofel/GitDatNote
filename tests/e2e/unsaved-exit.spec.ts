import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 800 } });

/**
 * Shared unsaved-edit exit guard (task 4.3 follow-up) — real browser.
 *
 * The guard lives in the app shell: any user-initiated in-app exit that
 * can unmount the open editor (shell navigation, repository selection,
 * and "Back to articles") consults it. These tests run against the real
 * Vite dev server with intercepted /api fixtures — no SecondBrain, no
 * GitHub.
 *
 * Coverage:
 * - shell navigation with a dirty editor: cancel keeps the repository,
 *   editor, and edits; confirm leaves;
 * - repository switching with a dirty editor: cancel keeps everything;
 *   confirm switches and reloads;
 * - a save in flight cannot be silently abandoned through navigation or
 *   repository switching — the exit is refused even on confirm, and the
 *   save still completes;
 * - clean editors exit without any prompt.
 */

const ALPHA_FIXTURE = `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text.
`;

const ONE_FIXTURE = `---
title: "Journal One"
date: 2026-03-01
draft: true
---
Journal one body.
`;

const BLOG_FILES: Record<string, string> = {
  "alpha.md": ALPHA_FIXTURE,
};

const JOURNAL_FILES: Record<string, string> = {
  "one.md": ONE_FIXTURE,
};

/** Session fixture: the connected session state (body is the state itself). */
async function routeSession(page: Page): Promise<void> {
  await page.route(/\/api\/session$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        connected: true,
        user: { login: "octo-tester", name: "Octo Tester" },
        csrfToken:
          "9f2c4e7a1b83d05f6c1e4a9b2d7f03c8e5a61b4d90f3c7a2e8b5d1f40c6a9320",
      }),
    }),
  );
}

/** Repository-list fixture: the two repositories, both readable and writable. */
async function routeRepos(page: Page): Promise<void> {
  await page.route(/\/api\/repositories$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          owner: "octo",
          name: "blog",
          contentRoot: "",
          canRead: true,
          canWrite: true,
          private: false,
        },
        {
          owner: "octo",
          name: "journal",
          contentRoot: "",
          canRead: true,
          canWrite: true,
          private: false,
        },
      ]),
    }),
  );
}

/**
 * Content fixture for one repository: `GET /api/repos/octo/<repo>/content
 * ?path=` — empty path lists the directory, a file path returns the file,
 * anything else is a 404 FILE_NOT_FOUND.
 */
function routeContent(
  page: Page,
  repo: "blog" | "journal",
  files: Record<string, string>,
): Promise<void> {
  return page.route(
    new RegExp(`/api/repos/octo/${repo}/content\\?path=`),
    (route) => {
      const path =
        new URL(route.request().url()).searchParams.get("path") ?? "";
      if (path === "") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "directory",
            path: "",
            children: Object.keys(files).map((name) => ({
              name,
              type: "file",
              sha: "sha-x",
              size: files[name]!.length,
            })),
          }),
        });
      }
      const content = files[path];
      if (content === undefined) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "FILE_NOT_FOUND",
              message: "File not found.",
              retryable: false,
              status: 404,
            },
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "file",
          path,
          content,
          sha: "sha-x",
          size: content.length,
        }),
      });
    },
  );
}

/**
 * Hold the blog's PUT open until `release()` is called, then answer it
 * with a successful update.
 */
function heldPut(page: Page, holder: { release: () => void }): Promise<void> {
  return page.route(
    "**/api/repos/octo/blog/content",
    (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      let doRelease: () => void = () => {};
      holder.release = () => {
        doRelease();
      };
      void new Promise<void>((resolve) => {
        doRelease = resolve;
      }).then(() =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ path: "alpha.md", sha: "sha-saved-e2e" }),
        }),
      );
    },
  );
}

async function setupApp(page: Page): Promise<void> {
  await routeSession(page);
  await routeRepos(page);
  await routeContent(page, "blog", BLOG_FILES);
  await routeContent(page, "journal", JOURNAL_FILES);
}

function openEditorFor(page: Page, title: string) {
  return page.locator(`.article-row:has(.article-title:has-text("${title}")) .article-row-action`);
}

const canvas = (page: Page) => page.locator(".article-editor-canvas");
const editor = (page: Page) => page.locator(".article-editor");
const saveButton = (page: Page) => page.locator(".article-editor-save");
const statusLine = (page: Page) => page.locator(".article-editor-save-status");
const repoSelect = (page: Page) => page.locator("select#repository-select-sidebar");

interface DialogCapture {
  messages: string[];
  /** Remove this dialog handler (only one dialog listener may be active). */
  remove: () => void;
}

function captureDialogs(page: Page, behavior: "accept" | "dismiss"): DialogCapture {
  const messages: string[] = [];
  const handler = async (dialog: import("@playwright/test").Dialog) => {
    messages.push(dialog.message());
    if (behavior === "accept") {
      await dialog.accept();
    } else {
      await dialog.dismiss();
    }
  };
  page.on("dialog", handler);
  return {
    messages,
    remove: () => {
      page.off("dialog", handler);
    },
  };
}

function navButton(page: Page, label: string) {
  return page.locator(`button.shell-nav-item:has-text("${label}")`);
}

test.describe("unsaved-edit exit guard (real browser)", () => {
  test("shell navigation: cancel keeps the repository, editor, and edits; confirm leaves", async ({ page }) => {
    await setupApp(page);
    await page.goto("/");
    await navButton(page, "Articles").click();
    await repoSelect(page).selectOption("octo/blog");
    await openEditorFor(page, "Alpha: First Post").click();
    await canvas(page).fill("# Alpha\n\nDirty body.\n");
    await statusLine(page).waitFor({ state: "visible" });

    // Cancel path: the prompt appears and the dismiss leaves everything.
    const cancelled = captureDialogs(page, "dismiss");
    await navButton(page, "Drafts").click();
    await page.waitForTimeout(50);
    expect(cancelled.messages).toEqual([
      "You have unsaved changes. Leaving now will discard them.",
    ]);
    await expect(editor(page)).toBeVisible();
    expect(await canvas(page).inputValue()).toBe("# Alpha\n\nDirty body.\n");
    expect(await repoSelect(page).inputValue()).toBe("octo/blog");
    await expect(navButton(page, "Articles")).toHaveAttribute("aria-current", "page");
    cancelled.remove();

    // Confirm path: the prompt appears and the accept leaves the screen.
    const confirmed = captureDialogs(page, "accept");
    await navButton(page, "Drafts").click();
    await page.waitForTimeout(50);
    expect(confirmed.messages).toEqual([
      "You have unsaved changes. Leaving now will discard them.",
    ]);
    await expect(editor(page)).toHaveCount(0);
    await expect(page.locator("h1:has-text('Drafts')")).toBeVisible();
    confirmed.remove();
  });

  test("shell navigation with a clean editor: no prompt, editor unmounts", async ({ page }) => {
    await setupApp(page);
    await page.goto("/");
    await navButton(page, "Articles").click();
    await repoSelect(page).selectOption("octo/blog");
    await openEditorFor(page, "Alpha: First Post").click();

    const clean = captureDialogs(page, "accept");
    await navButton(page, "Drafts").click();
    await page.waitForTimeout(50);
    expect(clean.messages).toEqual([]);
    await expect(editor(page)).toHaveCount(0);
    await expect(page.locator("h1:has-text('Drafts')")).toBeVisible();
    clean.remove();
  });

  test("repository switch: cancel keeps the repository, editor, and edits; confirm switches", async ({ page }) => {
    await setupApp(page);
    await page.goto("/");
    await navButton(page, "Articles").click();
    await repoSelect(page).selectOption("octo/blog");
    await openEditorFor(page, "Alpha: First Post").click();
    await canvas(page).fill("# Alpha\n\nDirty body.\n");
    await statusLine(page).waitFor({ state: "visible" });

    // Cancel path.
    const cancelled = captureDialogs(page, "dismiss");
    await repoSelect(page).selectOption("octo/journal");
    await page.waitForTimeout(50);
    expect(cancelled.messages).toEqual([
      "You have unsaved changes. Leaving now will discard them.",
    ]);
    expect(await repoSelect(page).inputValue()).toBe("octo/blog");
    await expect(editor(page)).toBeVisible();
    expect(await canvas(page).inputValue()).toBe("# Alpha\n\nDirty body.\n");
    cancelled.remove();

    // Confirm path: the list reloads for the new repository.
    const confirmed = captureDialogs(page, "accept");
    await repoSelect(page).selectOption("octo/journal");
    await page.waitForTimeout(50);
    expect(confirmed.messages).toEqual([
      "You have unsaved changes. Leaving now will discard them.",
    ]);
    expect(await repoSelect(page).inputValue()).toBe("octo/journal");
    await expect(editor(page)).toHaveCount(0);
    await expect(page.locator('.article-row:has(.article-title:has-text("Journal One"))')).toBeVisible();
    await expect(page.locator('.article-row:has(.article-title:has-text("Alpha: First Post"))')).toHaveCount(0);
    confirmed.remove();
  });

  test("repository switch with a clean editor: no prompt, list reloads", async ({ page }) => {
    await setupApp(page);
    await page.goto("/");
    await navButton(page, "Articles").click();
    await repoSelect(page).selectOption("octo/blog");
    await openEditorFor(page, "Alpha: First Post").click();

    const clean = captureDialogs(page, "accept");
    await repoSelect(page).selectOption("octo/journal");
    await page.waitForTimeout(50);
    expect(clean.messages).toEqual([]);
    expect(await repoSelect(page).inputValue()).toBe("octo/journal");
    await expect(editor(page)).toHaveCount(0);
    await expect(page.locator('.article-row:has(.article-title:has-text("Journal One"))')).toBeVisible();
    clean.remove();
  });

  test("an in-flight save is never abandoned through navigation or repository switching, even on confirm", async ({ page }) => {
    await setupApp(page);
    // Hold the PUT (registered after the fixture routes, so it is checked
    // first) so the save stays in flight while the user navigates.
    const holder: { release: () => void } = { release: () => {} };
    await heldPut(page, holder);

    await page.goto("/");
    await navButton(page, "Articles").click();
    await repoSelect(page).selectOption("octo/blog");
    await openEditorFor(page, "Alpha: First Post").click();
    await canvas(page).fill("# Alpha\n\nDirty body.\n");
    await saveButton(page).click();
    await statusLine(page).waitFor({ state: "visible" });
    expect(await statusLine(page).innerText()).toBe("Saving…");

    // Shell navigation while the save is in flight: the in-flight message
    // is shown and the exit is refused even when confirmed.
    const nav = captureDialogs(page, "accept");
    await navButton(page, "Drafts").click();
    await page.waitForTimeout(50);
    expect(nav.messages).toEqual([
      "A save or rename is in progress. Please wait for it to finish before leaving.",
    ]);
    await expect(editor(page)).toBeVisible();
    expect(await statusLine(page).innerText()).toBe("Saving…");
    nav.remove();

    // Repository switching is refused the same way.
    const repo = captureDialogs(page, "accept");
    await repoSelect(page).selectOption("octo/journal");
    await page.waitForTimeout(50);
    expect(repo.messages).toEqual([
      "A save or rename is in progress. Please wait for it to finish before leaving.",
    ]);
    expect(await repoSelect(page).inputValue()).toBe("octo/blog");
    await expect(editor(page)).toBeVisible();
    expect(await statusLine(page).innerText()).toBe("Saving…");
    repo.remove();

    // Let the save finish: it succeeds normally and the editor reflects
    // the saved content.
    holder.release();
    await expect(statusLine(page)).toHaveText("Saved ✓");
    expect(await canvas(page).inputValue()).toBe("# Alpha\n\nDirty body.\n");
  });
});
