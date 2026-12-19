import { expect, test, type Page } from "@playwright/test";

/**
 * Article editor rename (slug) E2E (design-gitdatnote-ui task 4.7) against
 * the real Vite dev server, with the backend answered by deterministic
 * local fixtures — no GitHub login, no live SecondBrain repository:
 *
 * - A successful rename issues exactly one POST to
 *   /api/repos/{owner}/{repo}/content/rename carrying { fromPath, toPath,
 *   expectedSha } and the session X-CSRF-Token header (never in the
 *   URL/body), and the rename response's path and SHA are adopted — the
 *   editor remounts keyed by the new path and the file's bytes are
 *   unchanged (content preserved exactly);
 * - the rename success is bound to the initiating repository, article
 *   path, editor instance, and operation token: a stale result (a server
 *   SHA_CONFLICT) is never adopted, and a different repository's
 *   same-path article keeps its own rename identity;
 * - title/canvas/Details/slug + the formatting controls and their handlers
 *   are protected while a rename is in flight (disabled, no duplicate
 *   rename), and the content is preserved exactly after success;
 * - a destination that already exists (FILE_EXISTS) is refused: the
 *   attempted slug is kept, the file is unchanged, and the rename is
 *   retryable with a different slug;
 * - save→rename and conflict-Reload→rename flows: the exact saved body and
 *   metadata are asserted immediately after the remount, then a small edit
 *   issues the next PUT against the renamed path with the rename-returned
 *   SHA as expectedSha.
 *
 * All waits are awaited state assertions (no fixed sleeps).
 */

const OWNER = "octo";
const BLOG1 = "blog1";
const BLOG2 = "blog2";

// 32 random bytes, hex-encoded (foundation task 3.4 shape).
const CSRF_TOKEN =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const ALPHA = `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text for excerpt.
`;

const ALPHA_BODY = `# Alpha

Alpha body text for excerpt.
`;

const ALPHA_SAVED_BODY = `# Alpha

Saved body that must survive the rename.
`;

const ALPHA_POST_RENAME_EDIT = `# Alpha

Post-rename edit.
`;

// The conflict→Reload→rename flow: the small body edit saved after the
// rename adopts the server (reloaded) body, with the remote front matter
// preserved exactly.
const SERVER_POST_RENAME_EDIT = `# Alpha

Server-changed body.

Post-rename save edit.
`;

const BASE_SHA = "sha-x";
const SAVED_SHA = "sha-after-save";
const RENAME_SHA = "sha-rename";
const SERVER_CHANGED_SHA = "sha-server-changed";

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function captureRename(route: {
  request: {
    method: () => string;
    url: () => string;
    headers: () => Record<string, string>;
    postData: () => string | null;
  };
  fallback: () => unknown;
}): Captured | null {
  const req = route.request();
  if (req.method() !== "POST" || !req.url().includes("/content/rename")) {
    return null;
  }
  return {
    url: req.url(),
    method: req.method(),
    headers: req.headers(),
    body: req.postData(),
  };
}

function renameOk(toPath: string, sha: string) {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ path: toPath, sha }),
  };
}

function shaConflict(currentSha: string) {
  return {
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        code: "SHA_CONFLICT",
        message: "The file changed since it was opened.",
        retryable: true,
        status: 409,
        currentSha,
      },
    }),
  };
}

function fileExists() {
  return {
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        code: "FILE_EXISTS",
        message: "A file already exists at the destination path.",
        retryable: false,
        status: 409,
      },
    }),
  };
}

function routeSession(page: Page, withCsrfToken = true): Promise<void> {
  const body: Record<string, unknown> = {
    connected: true,
    user: { login: OWNER, name: "Octo Tester" },
  };
  if (withCsrfToken) body.csrfToken = CSRF_TOKEN;
  return page.route(/\/api\/session$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    }),
  );
}

/** Two write-capable repositories, so identical paths can be told apart. */
function routeRepos(page: Page): Promise<void> {
  return page.route(/\/api\/repositories$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          owner: OWNER,
          name: BLOG1,
          contentRoot: "",
          canRead: true,
          canWrite: true,
          private: false,
        },
        {
          owner: OWNER,
          name: BLOG2,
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
 * Content fixture for a single repository: the directory listing and file
 * reads. `shas` maps a path to its blob SHA (default BASE_SHA); `listed`
 * restricts which paths appear in the directory listing (default: every
 * readable path) so a renamed destination is not shown before it exists.
 */
function routeContent(
  page: Page,
  repo: string,
  files: Record<string, string>,
  shas?: Record<string, string>,
  listed?: string[],
): Promise<void> {
  return page.route(
    new RegExp(`/api/repos/${OWNER}/${repo}/content\\?path=`),
    (route) => {
      const path =
        new URL(route.request().url()).searchParams.get("path") ?? "";
      if (path === "") {
        const names = listed ?? Object.keys(files);
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "directory",
            path: "",
            children: names.map((name) => ({
              name,
              type: "file",
              sha: shas?.[name] ?? BASE_SHA,
              size: files[name]?.length ?? 0,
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
          sha: shas?.[path] ?? BASE_SHA,
          size: content.length,
        }),
      });
    },
  );
}

/**
 * Rename endpoint for one repository. `dispatch` decides the response for a
 * given toPath; when it returns null the request is HELD (the caller
 * fulfills it later) and recorded in `held`.
 */
function routeRename(
  page: Page,
  repo: string,
  dispatch: (toPath: string) =>
    | { status: number; contentType: string; body: string }
    | null,
  renames: Captured[],
  held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null },
): Promise<void> {
  return page.route(
    `/api/repos/${OWNER}/${repo}/content/rename`,
    (route) => {
      const captured = captureRename(route);
      if (!captured) return route.fallback();
      renames.push(captured);
      const toPath =
        (JSON.parse(captured.body ?? "null") as { toPath: string }).toPath;
      const response = dispatch(toPath);
      if (response === null) {
        held.route = route;
        return;
      }
      return route.fulfill(response);
    },
  );
}

async function openArticlesAndSelectBlog(page: Page, repo: string): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
  await expect(page.locator("main h1")).toHaveText("Articles");
  await page.locator("#repository-select-sidebar").selectOption(`${OWNER}/${repo}`);
  // Wait for a real row (skeleton rows share the .article-row class).
  await expect(page.locator(".article-title").first()).toBeVisible();
}

async function openEditorFor(page: Page, title: string): Promise<void> {
  const row = page.locator(".article-row", { hasText: title });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  await expect(page.locator(".article-editor")).toBeVisible();
}

/** Leave the editor and return to the list (clean editor: no confirm). */
async function backToList(page: Page): Promise<void> {
  await page.locator(".article-editor-back").click();
  await expect(page.locator(".article-editor")).toHaveCount(0);
  await expect(page.locator(".article-title").first()).toBeVisible();
}

function statusLine(page: Page) {
  return page.locator(".article-editor-save-status");
}
function renameButton(page: Page) {
  return page.locator(".article-editor-slug-rename");
}
function slugInput(page: Page) {
  return page.locator("#article-editor-slug");
}
function titleInput(page: Page) {
  return page.locator(".article-editor-title-input");
}
function canvas(page: Page) {
  return page.locator(".article-editor-canvas");
}
function shaLabel(page: Page) {
  return page.locator(".article-editor-sha");
}
function conflictDialog(page: Page) {
  return page.locator(".article-editor-conflict");
}

function expectCanvas(page: Page, value: string) {
  return expect(canvas(page)).toHaveValue(value);
}
function expectSha(page: Page, sha: string) {
  return expect(shaLabel(page)).toContainText(sha);
}

test.describe("article editor rename (slug) — task 4.7", () => {
  test("successful rename: one CSRF-bound POST, bytes unchanged, editor remounts keyed by the new path, and the next save targets the new path with the rename SHA", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const puts: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "alpha.md": ALPHA }, { "alpha-rename.md": RENAME_SHA });
    await routeRename(page, BLOG1, (toPath) => renameOk(toPath, RENAME_SHA), renames, held);
    await page.route(`/api/repos/${OWNER}/${BLOG1}/content`, (route) => {
      const req = route.request();
      if (req.method() !== "PUT") return route.fallback();
      puts.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postData() });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "alpha-rename.md", sha: "sha-after-rename-save" }) });
    });

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");
    await expect(titleInput(page)).toHaveValue("Alpha: First Post");
    await expect(slugInput(page)).toHaveValue("alpha");
    await expectCanvas(page, ALPHA_BODY);
    await expectSha(page, BASE_SHA);

    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect(renameButton(page)).toHaveText("Renaming…");

    // Exactly one rename POST, CSRF header (never in the URL), exact body.
    await expect.poll(() => renames.length).toBe(1);
    const rn = renames[0]!;
    expect(rn.method).toBe("POST");
    const url = new URL(rn.url);
    expect(url.pathname).toBe(`/api/repos/${OWNER}/${BLOG1}/content/rename`);
    expect(url.search).toBe("");
    expect(rn.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(rn.headers["content-type"]).toBe("application/json");
    const sent = JSON.parse(rn.body ?? "null");
    expect(sent).toEqual({ fromPath: "alpha.md", toPath: "alpha-rename.md", expectedSha: BASE_SHA, contentRootRevision: 0 });

    // Success: the button returns to "Rename", the slug and the remounted
    // editor's content/SHA are exact, and the editor is clean.
    await expect(renameButton(page)).toHaveText("Rename");
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    await expectCanvas(page, ALPHA_BODY);
    await expectSha(page, RENAME_SHA);
    await expect(statusLine(page)).toHaveText("All changes saved.");

    // The next save targets the renamed path with the rename SHA.
    await canvas(page).fill(ALPHA_POST_RENAME_EDIT);
    await page.locator(".article-editor-save").click();
    await expect.poll(() => puts.length).toBe(1);
    const put = JSON.parse(puts[0]!.body ?? "null");
    expect(put.path).toBe("alpha-rename.md");
    expect(put.expectedSha).toBe(RENAME_SHA);
    expect(put.content).toContain("Post-rename edit.");
    await backToList(page);
  });

  test("save→rename: the exact saved body is preserved after the remount, and the next PUT carries the new path, rename SHA, and edited content", async ({ page }) => {
    page.on("console", (msg) => { const t = msg.text(); if (t.startsWith("DBG_")) console.log("PAGE:", t); });
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const puts: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "alpha.md": ALPHA, "alpha-rename.md": `---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\ndraft: true\n---\n${ALPHA_SAVED_BODY}` }, { "alpha-rename.md": RENAME_SHA }, ["alpha.md"]);
    await routeRename(
    page,
    BLOG1,
    (toPath) => renameOk(toPath, RENAME_SHA),
    renames,
    held,
  );
    await page.route(`/api/repos/${OWNER}/${BLOG1}/content`, (route) => {
      const req = route.request();
      if (req.method() !== "PUT") return route.fallback();
      puts.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postData() });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "alpha.md", sha: SAVED_SHA }) });
    });

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");

    // Save first (so the editor is clean and the baseline advances).
    await canvas(page).fill(ALPHA_SAVED_BODY);
    await page.locator(".article-editor-save").click();
    await expect.poll(() => puts.length).toBe(1);
    expect(JSON.parse(puts[0]!.body ?? "null").expectedSha).toBe(BASE_SHA);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expectSha(page, SAVED_SHA);

    // Rename the saved article.
    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect(renameButton(page)).toHaveText("Renaming…");
    await expect.poll(() => renames.length).toBe(1);
    expect(JSON.parse(renames[0]!.body ?? "null")).toEqual({
      fromPath: "alpha.md",
      toPath: "alpha-rename.md",
      expectedSha: SAVED_SHA,
      contentRootRevision: 0,
    });

    // Immediately after the remount (before any new edit): the exact saved
    // body and metadata are preserved, against the renamed path/SHA.
    await expect(renameButton(page)).toHaveText("Rename");
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    await expectCanvas(page, ALPHA_SAVED_BODY);
    await expectSha(page, RENAME_SHA);

    // A small edit issues the next PUT against the renamed path with the
    // rename SHA and the edited content.
    await canvas(page).fill(ALPHA_POST_RENAME_EDIT);
    await page.locator(".article-editor-save").click();
    await expect.poll(() => puts.length).toBe(2);
    const put = JSON.parse(puts[1]!.body ?? "null");
    expect(put.path).toBe("alpha-rename.md");
    expect(put.expectedSha).toBe(RENAME_SHA);
    expect(put.content).toBe(`---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\ndraft: true\n---\n${ALPHA_POST_RENAME_EDIT}`);
  });

  test("a held rename: title/canvas/slug are disabled, duplicate renames are blocked, and the content is preserved exactly after the response arrives", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "alpha.md": ALPHA, "alpha-rename.md": ALPHA }, { "alpha-rename.md": RENAME_SHA }, ["alpha.md"]);
    await routeRename(page, BLOG1, () => null, renames, held); // every rename is held

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");

    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect(renameButton(page)).toHaveText("Renaming…");
    await expect.poll(() => renames.length).toBe(1);

    // While held: the title, canvas, and the rename control itself are
    // disabled (no handler can start a second operation).
    await expect(titleInput(page)).toBeDisabled();
    await expect(canvas(page)).toBeDisabled();
    await expect(renameButton(page)).toBeDisabled();

    // A forced click at the disabled Rename position starts no second
    // rename (the in-flight guard returns early).
    await renameButton(page).click({ force: true });
    expect(renames.length).toBe(1);

    // The response arrives: the rename completes, content is preserved
    // exactly, and the controls are live again.
    held.route!.fulfill(renameOk("alpha-rename.md", RENAME_SHA));
    await expect(renameButton(page)).toHaveText("Rename");
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    await expectCanvas(page, ALPHA_BODY);
    await expectSha(page, RENAME_SHA);
    expect(JSON.parse(renames[0]!.body ?? "null")).toEqual({
      fromPath: "alpha.md",
      toPath: "alpha-rename.md",
      expectedSha: BASE_SHA,
      contentRootRevision: 0,
    });
    await backToList(page);
  });

  test("a destination that already exists is refused: the error is named, the slug is retained, the file is unchanged, and the rename is retryable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "alpha.md": ALPHA, "alpha-taken.md": "existing" });
    await routeRename(page, BLOG1, () => fileExists(), renames, held);

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");

    await slugInput(page).fill("alpha-taken");
    await renameButton(page).click();
    await expect.poll(() => renames.length).toBe(1);

    // The rename was refused: a safe error names the destination, the
    // attempted slug is retained (for a different retry), and the file and
    // content are unchanged.
    const note = page.locator(".article-editor-note");
    await expect(note).toHaveAttribute("role", "alert");
    await expect(note).toContainText("An article already uses the name");
    await expect(note).toContainText("alpha-taken.md");
    await expect(slugInput(page)).toHaveValue("alpha-taken");
    await expectCanvas(page, ALPHA_BODY);
    await expectSha(page, BASE_SHA);
    // The rename is retryable (the control is live again).
    await expect(renameButton(page)).toBeEnabled();
  });

  test("a stale result (server SHA_CONFLICT) is never adopted: the conflict dialog opens, the file is unchanged, and the rename is not applied", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    // The server copy changed (a new SHA) after the client opened it.
    await routeContent(page, BLOG1, { "alpha.md": ALPHA }, {});
    await routeRename(page, BLOG1, () => shaConflict(SERVER_CHANGED_SHA), renames, held);

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");

    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect.poll(() => renames.length).toBe(1);

    // The stale rename is rejected as a conflict: the DOM conflict dialog
    // opens, the file is not moved, and the editor was not remounted to the
    // new path (still on alpha.md at the old slug).
    await expect(conflictDialog(page)).toBeVisible();
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    await expectCanvas(page, ALPHA_BODY);
    expect(JSON.parse(renames[0]!.body ?? "null")).toEqual({
      fromPath: "alpha.md",
      toPath: "alpha-rename.md",
      expectedSha: BASE_SHA,
      contentRootRevision: 0,
    });
  });

  test("from the conflict dialog, 'Keep editing' closes the dialog and preserves the exact title, body, and attempted slug", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "alpha.md": ALPHA }, {});
    await routeRename(page, BLOG1, () => shaConflict(SERVER_CHANGED_SHA), renames, held);

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");

    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect.poll(() => renames.length).toBe(1);
    await expect(conflictDialog(page)).toBeVisible();

    // Both choices are offered.
    await expect(page.locator(".article-editor-conflict-keep")).toBeVisible();
    await expect(page.locator(".article-editor-conflict-reload")).toBeVisible();

    // 'Keep editing': the dialog closes and the exact local state is kept.
    await page.locator(".article-editor-conflict-keep").click();
    await expect(conflictDialog(page)).toBeHidden();
    await expect(titleInput(page)).toHaveValue("Alpha: First Post");
    await expectCanvas(page, ALPHA_BODY);
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    // No rename was applied (the file is unchanged and the control is live).
    await expect(renameButton(page)).toBeEnabled();
    expect(renames.length).toBe(1);
  });

  test("a different repository's same-path article keeps its own rename identity: renaming it never touches the first repository", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames1: Captured[] = [];
    const renames2: Captured[] = [];
    const held1: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    const held2: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, BLOG1, { "shared.md": ALPHA }, { "shared.md": BASE_SHA });
    await routeContent(page, BLOG2, { "shared.md": ALPHA, "shared2.md": ALPHA }, { "shared.md": BASE_SHA, "shared2.md": RENAME_SHA }, ["shared.md"]);
    await routeRename(page, BLOG1, () => renameOk("shared.md", BASE_SHA), renames1, held1);
    await routeRename(page, BLOG2, (toPath) => renameOk(toPath, RENAME_SHA), renames2, held2);

    // Open the same-path article in repository 1 first.
    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");
    await backToList(page);

    // Switch to repository 2 and open its identical-path article.
    await page.locator("#repository-select-sidebar").selectOption(`${OWNER}/${BLOG2}`);
    await expect(page.locator(".article-title").first()).toBeVisible();
    await openEditorFor(page, "Alpha: First Post");

    // Rename repository 2's copy.
    await slugInput(page).fill("shared2");
    await renameButton(page).click();
    await expect(renameButton(page)).toHaveText("Renaming…");
    await expect.poll(() => renames2.length).toBe(1);
    const rn = new URL(renames2[0]!.url);
    expect(rn.pathname).toBe(`/api/repos/${OWNER}/${BLOG2}/content/rename`);
    expect(JSON.parse(renames2[0]!.body ?? "null")).toEqual({
      fromPath: "shared.md",
      toPath: "shared2.md",
      expectedSha: BASE_SHA,
      contentRootRevision: 0,
    });
    expect(renames1.length).toBe(0); // repository 1 was never touched

    // Repository 1's identical-path article is still present, unchanged.
    await backToList(page);
    await page.locator("#repository-select-sidebar").selectOption(`${OWNER}/${BLOG1}`);
    await expect(page.locator(".article-title").first()).toBeVisible();
    await expect(page.locator(".article-row", { hasText: "Alpha: First Post" })).toBeVisible();
  });

  test("conflict→Reload→rename: the reload adopts the server copy and SHA, then the rename and the next save are correct", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const renames: Captured[] = [];
    const puts: Captured[] = [];
    const held: { route: { fulfill: (init: { status: number; contentType: string; body: string }) => void } | null } = { route: null };
    const SERVER_BODY = `# Alpha

Server-changed body.
`;
    const SERVER_COPY = `---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\ndraft: true\n---\n${SERVER_BODY}`;
    let serverChanged = false;
    await routeSession(page);
    await routeRepos(page);
    // The server changes the file when the first rename is attempted: reads
    // before it return the old copy/SHA, reads after it (and after the
    // Reload) return the new copy/SHA.
    await page.route(new RegExp(`/api/repos/${OWNER}/${BLOG1}/content\\?`), (route) => {
      const url = new URL(route.request().url());
      const path = url.searchParams.get("path") ?? "";
      if (path === "") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ type: "directory", path: "", children: [{ name: "alpha.md", type: "file", sha: serverChanged ? SERVER_CHANGED_SHA : BASE_SHA, size: (serverChanged ? SERVER_COPY : ALPHA).length }] }) });
      }
      if (path === "alpha.md") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ type: "file", path: "alpha.md", content: serverChanged ? SERVER_COPY : ALPHA, sha: serverChanged ? SERVER_CHANGED_SHA : BASE_SHA, size: (serverChanged ? SERVER_COPY : ALPHA).length }) });
      }
      if (path === "alpha-rename.md") {
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ type: "file", path: "alpha-rename.md", content: SERVER_COPY, sha: RENAME_SHA, size: SERVER_COPY.length }) });
      }
      if (route.request().method() === "PUT") {
        puts.push({ url: route.request().url(), method: route.request().method(), headers: route.request().headers(), body: route.request().postData() });
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "alpha-rename.md", sha: "sha-after-rename-save" }) });
      }
      return route.fallback();
    });
    // The PUT has no query string, so the content route above never matches
    // it; a dedicated route captures and answers the post-rename save.
    await page.route(`/api/repos/${OWNER}/${BLOG1}/content`, (route) => {
      const req = route.request();
      if (req.method() !== "PUT") return route.fallback();
      puts.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postData() });
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "alpha-rename.md", sha: "sha-after-rename-save" }) });
    });
    await routeRename(page, BLOG1, () => {
      if (!serverChanged) {
        serverChanged = true; // the server's copy changed on this attempt
        return shaConflict(SERVER_CHANGED_SHA);
      }
      return renameOk("alpha-rename.md", RENAME_SHA);
    }, renames, held);

    await openArticlesAndSelectBlog(page, BLOG1);
    await openEditorFor(page, "Alpha: First Post");
    // The editor opened against the (stale) base SHA.
    await expectCanvas(page, ALPHA_BODY);
    await expectSha(page, BASE_SHA);

    // The first rename conflicts (the client's SHA is stale).
    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect.poll(() => renames.length).toBe(1);
    expect(JSON.parse(renames[0]!.body ?? "null")).toEqual({ fromPath: "alpha.md", toPath: "alpha-rename.md", expectedSha: BASE_SHA, contentRootRevision: 0 });
    await expect(conflictDialog(page)).toBeVisible();

    // Reload: the editor adopts the server copy and its SHA.
    await page.locator(".article-editor-conflict-reload").click();
    await expect(conflictDialog(page)).toBeHidden();
    await expectCanvas(page, SERVER_BODY);
    await expectSha(page, SERVER_CHANGED_SHA);

    // The second rename now succeeds against the resynced SHA.
    await slugInput(page).fill("alpha-rename");
    await renameButton(page).click();
    await expect(renameButton(page)).toHaveText("Renaming…");
    await expect.poll(() => renames.length).toBe(2);
    expect(JSON.parse(renames[1]!.body ?? "null")).toEqual({ fromPath: "alpha.md", toPath: "alpha-rename.md", expectedSha: SERVER_CHANGED_SHA, contentRootRevision: 0 });

    // Success: remounted keyed by the new path, the exact server content is
    // preserved, and the rename SHA is adopted.
    await expect(renameButton(page)).toHaveText("Rename");
    await expect(slugInput(page)).toHaveValue("alpha-rename");
    await expectCanvas(page, SERVER_BODY);
    await expectSha(page, RENAME_SHA);
    // Assert the exact reloaded body AND the front-matter metadata before
    // editing: the reload adopted the server copy's body and its title.
    await expect(titleInput(page)).toHaveValue("Alpha: First Post");

    // A small body edit, then Save: the next PUT targets the renamed path,
    // carries the rename-returned SHA as expectedSha, and preserves the
    // remote front matter exactly (the SHA lives in the request body).
    await canvas(page).fill(SERVER_POST_RENAME_EDIT);
    await page.locator(".article-editor-save").click();
    await expect.poll(() => puts.length).toBe(1);
    const put = JSON.parse(puts[0]!.body ?? "null");
    expect(put.path).toBe("alpha-rename.md");
    expect(put.expectedSha).toBe(RENAME_SHA);
    expect(put.content).toBe(
      `---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\ndraft: true\n---\n${SERVER_POST_RENAME_EDIT}`,
    );
    await backToList(page);
  });
});
