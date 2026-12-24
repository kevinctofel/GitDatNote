import { expect, test, type Page } from "@playwright/test";

/**
 * Article editor save/publish E2E (design-gitdatnote-ui task 4.3) against
 * the real Vite dev server, with the backend answered by deterministic
 * local fixtures — no GitHub login, no live SecondBrain repository:
 *
 * - draft Save: exactly one PUT to /api/repos/octo/blog/content carrying
 *   the session's X-CSRF-Token header (never in the URL) and the exact
 *   body (content-root-relative path, draft front matter preserved,
 *   expectedSha = the handoff blob SHA, an "Update" commit message);
 * - the confirmed save's response drives the displayed status, and the
 *   returned SHA becomes the expectedSha of the very next save;
 * - Publish from a draft removes the draft field, uses the "Publish"
 *   commit message, and flips the pill to Published only after
 *   confirmation; published Save never inserts a draft field;
 * - unrelated front matter fields survive byte-for-byte when only the
 *   title and body change;
 * - an in-flight save disables Save/Publish/title/canvas and blocks
 *   duplicate submissions (exactly one PUT), then recovers with the
 *   edits intact;
 * - without a usable session CSRF token, or with a read-only repository,
 *   the editor is read-only with its reason and no PUT is ever issued;
 * - a failed save announces the server message with a working retry and
 *   loses no edits;
 * - unparseable front matter renders the editor read-only with its note
 *   and the stored content intact;
 * - unsaved edits block Back behind a confirm (cancel keeps the editor,
 *   confirm returns to the list); a clean editor leaves without a prompt;
 * - the existing New Article flow hands off to the editor, and the first
 *   save after creation uses the creation-returned SHA as expectedSha.
 */

const OWNER = "octo";
const BLOG = "blog";

// The session-issued CSRF token shape: 32 random bytes, hex-encoded
// (foundation task 3.4). The client rejects any other shape before a
// request is made, so the fixture must match the real format.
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

const BETA = `---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta body text.
`;

const ODD = `---
title: "Odd Fields"
description: "Extra fields survive."
layout: post
comments: false
eleventy: false
date: 2024-12-31
tags: [linux, misc]
---
Original body.
`;

const BLOG_FILES: Record<string, string> = {
  "alpha.md": ALPHA,
  "beta.md": BETA,
  "odd.md": ODD,
};

// Front matter the shared parser refuses: an unterminated front-matter
// block. The editor renders this file read-only with its parse note.
const BROKEN = `---
title: Broken
Body text with no closing front-matter delimiter.
`;

interface CapturedPut {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function capturePut(
  route: {
    request: {
      method: () => string;
      url: () => string;
      headers: () => Record<string, string>;
      postData: () => string | null;
    };
    fallback: () => unknown;
  },
  puts: CapturedPut[],
): boolean {
  const req = route.request();
  if (req.method() !== "PUT") return false;
  puts.push({
    url: req.url(),
    method: req.method(),
    headers: req.headers(),
    body: req.postData(),
  });
  return true;
}

function okUpdate(sha: string) {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ path: "alpha.md", sha }),
  };
}

/** Session fixture: a connected session, with the CSRF token optional. */
function routeSession(page: Page, withCsrfToken: boolean): Promise<void> {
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

/** Repository-list fixture with a single blog repository. */
function routeRepos(page: Page, canWrite: boolean): Promise<void> {
  return page.route(/\/api\/repositories$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          owner: OWNER,
          name: BLOG,
          contentRoot: "",
          canRead: true,
          canWrite,
          private: false,
        },
      ]),
    }),
  );
}

/** Content-root fixture: the directory listing and file reads. */
function routeContent(
  page: Page,
  files: Record<string, string>,
): Promise<void> {
  return page.route(
    new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`),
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
              size: files[name].length,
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

async function openArticlesAndSelectBlog(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
  await expect(page.locator("main h1")).toHaveText("Articles");
  await page
    .locator("select#repository-select-sidebar")
    .selectOption(`${OWNER}/${BLOG}`);
  // Wait for a real row (skeleton rows share the .article-row class).
  await expect(page.locator(".article-title").first()).toBeVisible();
}

async function openEditorFor(
  page: Page,
  title: string,
): Promise<void> {
  const row = page.locator(".article-row", { hasText: title });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  await expect(page.locator(".article-editor")).toBeVisible();
}

function statusLine(page: Page) {
  return page.locator(".article-editor-save-status");
}

function saveButton(page: Page) {
  return page.locator(".article-editor-save");
}

function publishButton(page: Page) {
  return page.locator(".article-editor-publish-primary");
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

test.describe("article editor save and publish (task 4.3)", () => {
  test("draft Save: exact PUT (path, draft content, handoff expectedSha, CSRF header, Update message); confirmation drives status and the SHA advances", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await expect(statusLine(page)).toHaveText("All changes saved.");
    await expect(shaLabel(page)).toContainText("sha-x");
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveText("Draft");

    await canvas(page).fill("# Alpha\n\nEdited draft body.\n");
    await expect(statusLine(page)).toHaveText("Unsaved changes");
    await expect(saveButton(page)).toBeEnabled();

    await saveButton(page).click();

    // Exactly one PUT, to the exact server path, with the CSRF header and
    // never the token in the URL.
    await expect.poll(() => puts.length).toBe(1);
    const put = puts[0];
    expect(put.method).toBe("PUT");
    const url = new URL(put.url);
    expect(url.pathname).toBe(`/api/repos/${OWNER}/${BLOG}/content`);
    expect(url.search).toBe("");
    expect(put.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(put.headers["content-type"]).toBe("application/json");

    // The exact body: draft front matter preserved, new body, the
    // handoff SHA as expectedSha, and the Update commit message.
    const sent = JSON.parse(put.body ?? "null");
    expect(sent).toEqual({
      path: "alpha.md",
      content: `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Edited draft body.
`,
      expectedSha: "sha-x",
      message: 'Update "Alpha: First Post"',
      contentRootRevision: 0,
    });
    expect(sent.content).toContain("draft: true");

    // The confirmation drives the displayed status; the pill stays draft;
    // the displayed SHA advances to the server-returned one.
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveText("Draft");
    await expect(shaLabel(page)).toContainText("sha-after-save");

    // A later edit flags unsaved changes again against the saved baseline.
    await canvas(page).fill("# Alpha\n\nEdited again.\n");
    await expect(statusLine(page)).toHaveText("Unsaved changes");
  });

  test("Publish from a draft removes the draft field, uses the Publish commit message, and flips the pill after confirmation", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await canvas(page).fill("# Alpha\n\nEdited draft body.\n");
    await publishButton(page).click();

    await expect.poll(() => puts.length).toBe(1);
    const put = puts[0];
    expect(put.method).toBe("PUT");
    expect(put.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    const sent = JSON.parse(put.body ?? "null");
    expect(sent).toEqual({
      path: "alpha.md",
      content: `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
---
# Alpha

Edited draft body.
`,
      expectedSha: "sha-x",
      message: 'Publish "Alpha: First Post"',
      contentRootRevision: 0,
    });
    expect(sent.content).not.toContain("draft:");

    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveText("Published");
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveCount(0);
  });

  test("published Save never inserts a draft field and keeps the published pill", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Beta: Second Post");

    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveText("Published");

    await canvas(page).fill("Beta edited body.\n");
    await saveButton(page).click();

    await expect.poll(() => puts.length).toBe(1);
    const sent = JSON.parse(puts[0]!.body ?? "null");
    expect(sent).toEqual({
      path: "beta.md",
      content: `---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta edited body.
`,
      expectedSha: "sha-x",
      message: 'Update "Beta: Second Post"',
      contentRootRevision: 0,
    });
    expect(sent.content).not.toContain("draft");
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveText("Published");
  });

  test("a later save uses the newly returned SHA as its expectedSha (CSRF header on every call)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await canvas(page).fill("# Alpha\n\nFirst save body.\n");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(1);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(shaLabel(page)).toContainText("sha-after-save");

    await canvas(page).fill("# Alpha\n\nSecond save body.\n");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(2);

    const first = JSON.parse(puts[0]!.body ?? "null");
    const second = JSON.parse(puts[1]!.body ?? "null");
    expect(first.expectedSha).toBe("sha-x");
    expect(second.expectedSha).toBe("sha-after-save");
    expect(puts[0]!.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(puts[1]!.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(second.content).toBe(`---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Second save body.
`);
    await expect(statusLine(page)).toHaveText("Saved ✓");
  });

  test("unrelated front matter fields survive byte-for-byte when only title and body change", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ path: "odd.md", sha: "sha-after-save" }),
      });
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Odd Fields");

    await titleInput(page).fill("Odd Fields v2");
    await canvas(page).fill("New body.\n");
    await saveButton(page).click();

    await expect.poll(() => puts.length).toBe(1);
    const sent = JSON.parse(puts[0]!.body ?? "null");
    expect(sent.path).toBe("odd.md");
    expect(sent.message).toBe('Update "Odd Fields v2"');
    expect(sent.content).toBe(`---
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
  });

  test("an in-flight save disables Save/Publish/title/canvas, blocks duplicates, and recovers with the edits intact", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    let heldRoute:
      | {
          fulfill: (init: {
            status: number;
            contentType: string;
            body: string;
          }) => void;
        }
      | null = null;
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      putCount += 1;
      // Hold the first PUT open so the in-flight state is observable.
      if (putCount === 1) {
        heldRoute = route;
        return;
      }
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await canvas(page).fill("# Alpha\n\nIn-flight body.\n");
    await saveButton(page).click();

    await expect(statusLine(page)).toHaveText("Saving…");
    await expect(saveButton(page)).toBeDisabled();
    await expect(publishButton(page)).toBeDisabled();
    await expect(titleInput(page)).toBeDisabled();
    await expect(canvas(page)).toBeDisabled();
    await expect.poll(() => putCount).toBe(1);

    // A click at the disabled Save's position cannot start a second
    // in-flight update (a plain click would wait for actionability on a
    // disabled control, so use a forced click at the coordinates).
    await saveButton(page).click({ force: true });
    await page.waitForTimeout(300);
    expect(putCount).toBe(1);

    // Confirmation arrives: controls re-enable and the edits are intact.
    heldRoute?.fulfill(okUpdate("sha-after-save"));
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(saveButton(page)).toBeEnabled();
    await expect(publishButton(page)).toBeEnabled();
    await expect(titleInput(page)).toBeEnabled();
    await expect(canvas(page)).toBeEnabled();
    await expect(canvas(page)).toHaveValue("# Alpha\n\nIn-flight body.\n");
    await expect(shaLabel(page)).toContainText("sha-after-save");

    // A later Publish targets the new baseline SHA and flips the pill.
    await publishButton(page).click();
    await expect.poll(() => putCount).toBe(2);
    const publish = JSON.parse(puts[1]!.body ?? "null");
    expect(publish.expectedSha).toBe("sha-after-save");
    expect(publish.message).toBe('Publish "Alpha: First Post"');
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveText("Published");
  });

  test("a connected session without a usable CSRF token renders the editor read-only with the session reason; no PUT is ever issued", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    await routeSession(page, false);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      putCount += 1;
      return route.fulfill(okUpdate("unreachable-sha"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await expect(statusLine(page)).toHaveText(
      "Read-only — Saving requires a connected session with write access.",
    );
    await expect(saveButton(page)).toBeDisabled();
    await expect(publishButton(page)).toBeDisabled();
    await expect(titleInput(page)).toHaveAttribute("readonly", "");
    await expect(canvas(page)).toHaveAttribute("readonly", "");
    expect(putCount).toBe(0);
  });

  test("a read-only repository renders the editor read-only with the repository reason; no PUT is ever issued", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    await routeSession(page, true);
    await routeRepos(page, false);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      putCount += 1;
      return route.fulfill(okUpdate("unreachable-sha"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await expect(statusLine(page)).toHaveText(
      "Read-only — This repository is read-only for you.",
    );
    await expect(saveButton(page)).toBeDisabled();
    await expect(publishButton(page)).toBeDisabled();
    await expect(titleInput(page)).toHaveAttribute("readonly", "");
    await expect(canvas(page)).toHaveAttribute("readonly", "");
    expect(putCount).toBe(0);
  });

  test("a failed save announces the server message with a working retry and loses no edits", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    const puts: CapturedPut[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      putCount += 1;
      if (putCount === 1) {
        return route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "GITHUB_UNAVAILABLE",
              message: "GitHub is unreachable right now.",
              retryable: true,
              status: 502,
            },
          }),
        });
      }
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await titleInput(page).fill("Alpha: First Post (edited)");
    await canvas(page).fill("# Alpha\n\nEdited draft body.\n");
    await saveButton(page).click();

    // The failure is announced with the server message, and the edits
    // remain in the title/canvas state.
    await expect(statusLine(page)).toHaveText("Save failed.");
    const banner = page.locator(".article-editor-save-error");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("GitHub is unreachable right now.");
    await expect(titleInput(page)).toHaveValue("Alpha: First Post (edited)");
    await expect(canvas(page)).toHaveValue("# Alpha\n\nEdited draft body.\n");
    // Controls are live again so the user can retry.
    await expect(saveButton(page)).toBeEnabled();
    await expect(publishButton(page)).toBeEnabled();

    // Retry re-issues the save with the retained edits and recovers.
    await banner.locator(".article-editor-save-retry").click();
    await expect.poll(() => putCount).toBe(2);
    const retry = JSON.parse(puts[1]!.body ?? "null");
    expect(retry.expectedSha).toBe("sha-x");
    expect(retry.content).toBe(`---
title: "Alpha: First Post (edited)"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Edited draft body.
`);
    expect(puts[1]!.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(page.locator(".article-editor-save-error")).toHaveCount(0);
    await expect(shaLabel(page)).toContainText("sha-after-save");
  });

  test("a failed Publish never claims success: the pill stays Draft, the edits survive, and retry publishes for real (task 7.3)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    const puts: CapturedPut[] = [];
    const apiMutations: { method: string; path: string }[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/api/") &&
        request.method() !== "GET" &&
        request.method() !== "HEAD"
      ) {
        apiMutations.push({
          method: request.method(),
          path: new URL(request.url()).pathname,
        });
      }
    });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      putCount += 1;
      if (putCount === 1) {
        return route.fulfill({
          status: 502,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "GITHUB_UNAVAILABLE",
              message: "GitHub is unreachable right now.",
              retryable: true,
              status: 502,
            },
          }),
        });
      }
      return route.fulfill(okUpdate("sha-after-publish"));
    });
    // v1 review item 3 (task 7.2 fixture-isolation pattern): the awaited
    // catch-all is registered AFTER the fixtures above, so Playwright
    // consults it FIRST (routes match in reverse registration order; this
    // spec registers no beforeEach fixtures). The exact intended mutation
    // (PUT of the article content) and the fixture GET paths delegate via
    // route.fallback() to those earlier handlers; every other /api/
    // request is recorded and blocked, so no unexpected API call or stray
    // mutation can escape detection.
    const unexpected: string[] = [];
    const strayMutations: string[] = [];
    await page.route(/\/api\//, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const key = `${method} ${url.pathname}${url.search}`;
      if (
        method === "PUT" &&
        url.pathname === `/api/repos/${OWNER}/${BLOG}/content`
      ) {
        await route.fallback();
        return;
      }
      if (method !== "GET" && method !== "HEAD") {
        strayMutations.push(key);
        await route.abort("blockedbyclient");
        return;
      }
      if (
        url.pathname === "/api/session" ||
        url.pathname === "/api/repositories" ||
        (url.pathname === `/api/repos/${OWNER}/${BLOG}/content` &&
          url.searchParams.has("path"))
      ) {
        await route.fallback();
        return;
      }
      unexpected.push(key);
      await route.abort("blockedbyclient");
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    // The article starts as a draft; nothing flips before the API
    // actually succeeds.
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveText("Draft");
    await canvas(page).fill("# Alpha\n\nEdited draft body, publishing.\n");
    await publishButton(page).click();

    // The failed publish reports the server message honestly: no
    // "Saved ✓", no Published pill, and the edits are intact.
    await expect(statusLine(page)).toHaveText("Save failed.");
    const banner = page.locator(".article-editor-save-error");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("GitHub is unreachable right now.");
    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveCount(0);
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveText("Draft");
    await expect(canvas(page)).toHaveValue(
      "# Alpha\n\nEdited draft body, publishing.\n",
    );
    await expect(publishButton(page)).toBeEnabled();

    // The FAILED initial Publish PUT already carried the exact publish
    // payload (v1 review item 2): repository destination and article
    // path, the edited content, expectedSha, contentRootRevision, the
    // Publish commit message, and the CSRF header — the failure happened
    // in transit, not in the request.
    await expect.poll(() => puts.length).toBe(1);
    const first = puts[0]!;
    expect(first.method).toBe("PUT");
    expect(new URL(first.url).pathname).toBe(
      `/api/repos/${OWNER}/${BLOG}/content`,
    );
    expect(first.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(JSON.parse(first.body ?? "null")).toEqual({
      path: "alpha.md",
      content: `---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\n---\n# Alpha\n\nEdited draft body, publishing.\n`,
      expectedSha: "sha-x",
      message: 'Publish "Alpha: First Post"',
      contentRootRevision: 0,
    });

    // Retry issues the real publish request and only then flips state.
    await banner.locator(".article-editor-save-retry").click();
    await expect.poll(() => putCount).toBe(2);
    const retry = JSON.parse(puts[1]!.body ?? "null");
    // The retry PUT carries the exact repository destination too (v1
    // review item 2): both the failed initial PUT and this retry.
    expect(new URL(puts[1]!.url).pathname).toBe(
      `/api/repos/${OWNER}/${BLOG}/content`,
    );
    expect(retry).toEqual({
      path: "alpha.md",
      content: `---\ntitle: "Alpha: First Post"\ndescription: "The very first article."\ndate: 2026-01-05\n---\n# Alpha\n\nEdited draft body, publishing.\n`,
      expectedSha: "sha-x",
      message: 'Publish "Alpha: First Post"',
      contentRootRevision: 0,
    });
    expect(puts[1]!.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(
      page.locator(".article-editor-status-pill--published"),
    ).toHaveText("Published");
    await expect(
      page.locator(".article-editor-status-pill--draft"),
    ).toHaveCount(0);
    await expect(shaLabel(page)).toContainText("sha-after-publish");

    // Exactly the two intended content PUTs and no other mutation.
    expect(putCount).toBe(2);
    expect(puts.every((put) => put.method === "PUT")).toBe(true);
    expect(apiMutations.length).toBe(2);
    expect(
      apiMutations.every(
        (call) =>
          call.method === "PUT" &&
          call.path === `/api/repos/${OWNER}/${BLOG}/content`,
      ),
    ).toBe(true);
    // The blocking catch-all recorded nothing else: no unexpected API
    // request and no stray mutation anywhere in the flow.
    expect(unexpected, "no unexpected API requests").toEqual([]);
    expect(strayMutations, "no stray mutations").toEqual([]);
  });

  test("an unparseable file is a warning naming the file: the other rows render, no content is echoed, no PUT", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let putCount = 0;
    const files = { "alpha.md": ALPHA, "broken.md": BROKEN };
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, files);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      putCount += 1;
      return route.fulfill(okUpdate("unreachable-sha"));
    });
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();
    await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
    await expect(page.locator("main h1")).toHaveText("Articles");
    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${BLOG}`);

    // A per-file failure never hides the rest: broken.md is named in a
    // warning (not a repository-wide error), and the valid alpha.md row
    // renders. The warning carries the file name and a fixed, safe reason
    // (never the file's content, never the raw parser exception).
    const warning = page.locator(".article-warnings");
    await expect(warning).toBeVisible();
    await expect(
      warning.locator(".article-warnings-title"),
    ).toHaveText("Some articles could not be loaded");
    await expect(warning).toContainText(
      "broken.md could not be read (its front matter is invalid)",
    );
    // No file content is echoed anywhere in the warning.
    expect((await warning.textContent()) ?? "").not.toContain("Body text");
    // The raw parser exception message is omitted (safe copy).
    expect((await warning.textContent()) ?? "").not.toContain("parseFrontMatter");
    expect((await warning.textContent()) ?? "").not.toContain(
      "unterminated front-matter block",
    );
    // The other (valid) row renders; the broken file is not a repository-wide
    // error, and nothing is written to the repo.
    await expect(page.locator(".article-row")).toHaveCount(1);
    await expect(page.locator(".article-row")).toContainText("Alpha: First Post");
    await expect(page.locator(".article-error")).toHaveCount(0);
    expect(putCount).toBe(0);
  });

  test("an embedded-U+FEFF article lists, opens, previews, and a metadata-only save preserves the body byte-for-byte", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    const BOM = "\uFEFF";
    // The RogTop repro: a published article whose body carries embedded U+FEFF
    // characters. The front matter is clean; the BOM characters live in the
    // body.
    const BOM_ARTICLE =
      `---\ntitle: "It's Been a Week"\ndescription: "A real-world article."\n` +
      `date: 2022-12-04\n---\n` +
      `It${BOM} has${BOM} been${BOM} a${BOM} week${BOM}.\nMore${BOM} text${BOM} here${BOM}.\n`;
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { "bom.md": BOM_ARTICLE });
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ path: "bom.md", sha: "sha-after-save" }),
      });
    });

    // Listing: the U+FEFF body article renders as a row (no warning, no error).
    await openArticlesAndSelectBlog(page);
    await expect(page.locator(".article-row")).toHaveCount(1);
    await expect(page.locator(".article-row")).toContainText("It's Been a Week");
    await expect(page.locator(".article-warnings")).toHaveCount(0);
    await expect(page.locator(".article-error")).toHaveCount(0);

    // Opening: the editor loads; the title is set and the canvas carries the
    // embedded U+FEFF body.
    await openEditorFor(page, "It's Been a Week");
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible();
    await expect(titleInput(page)).toHaveValue("It's Been a Week");
    await expect.poll(async () => (await canvas(page).inputValue()) ?? "").toContain(BOM);

    // Previewing: the real marked pipeline renders the U+FEFF body.
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();
    await expect(article).toContainText("week");

    // Saving (metadata-only): change only the title; the body round-trips
    // byte-for-byte (embedded U+FEFF intact), never stripped or mangled.
    await editor.getByRole("button", { name: "Write", exact: true }).click();
    await titleInput(page).fill("A Long Week");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(1);
    const sent = JSON.parse(puts[0]!.body ?? "null");
    expect(sent.path).toBe("bom.md");
    expect(sent.message).toBe('Update "A Long Week"');
    expect(sent.content).toBe(
      BOM_ARTICLE.replace("title: \"It's Been a Week\"", "title: \"A Long Week\""),
    );
    expect(sent.content).toContain(BOM);
  });

  test("unsaved edits block Back behind a confirm: cancel keeps the editor with edits intact, confirm returns to the list", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    await canvas(page).fill("# Alpha\n\nDirty body.\n");
    await expect(statusLine(page)).toHaveText("Unsaved changes");

    const editor = page.locator(".article-editor");
    const back = editor.locator(".article-editor-back");

    // The confirm dialog appears; cancel keeps the editor with its edits.
    // (The click call resolves only after the dialog is handled, so the
    // dialog must be awaited without waiting on the click first.)
    const firstDialog = page.waitForEvent("dialog");
    const firstClick = back.click();
    const dialog = await firstDialog;
    expect(dialog.type()).toBe("confirm");
    await dialog.dismiss();
    await firstClick;
    await expect(editor).toBeVisible();
    await expect(canvas(page)).toHaveValue("# Alpha\n\nDirty body.\n");
    await expect(statusLine(page)).toHaveText("Unsaved changes");

    // Confirm: back to the list view.
    const secondDialog = page.waitForEvent("dialog");
    const secondClick = back.click();
    const dialog2 = await secondDialog;
    expect(dialog2.type()).toBe("confirm");
    await dialog2.accept();
    await secondClick;
    await expect(editor).toHaveCount(0);
    await expect(
      page.locator(".article-row", { hasText: "Alpha: First Post" }),
    ).toBeVisible();
  });

  test("a clean editor leaves without a confirm prompt", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    // No dialog while the editor is clean; Back returns straight to the list.
    let dialogSeen = false;
    page.on("dialog", (dialog) => {
      dialogSeen = true;
      void dialog.dismiss();
    });
    await page.locator(".article-editor-back").click();
    expect(dialogSeen).toBe(false);
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expect(
      page.locator(".article-row", { hasText: "Alpha: First Post" }),
    ).toBeVisible();
  });

  test("the New Article flow hands off to the editor, and the first save uses the creation-returned SHA as expectedSha", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const posts: CapturedPut[] = [];
    const puts: CapturedPut[] = [];
    const NEW_PATH = "fresh-ideas.md";
    const NEW_SHA = "new-sha-1234";
    const NEW_FILE = `---
title: "Fresh Ideas"
description: "A brand-new draft."
date: 2026-12-03
draft: true
---

# Fresh Ideas
`;
    const files: Record<string, string> = { ...BLOG_FILES };
    const createdRef = { current: false };
    const allFiles = (): Record<string, string> => {
      const map = { ...files };
      if (createdRef.current) map[NEW_PATH] = NEW_FILE;
      return map;
    };
    await routeSession(page, true);
    await routeRepos(page, true);
    await page.route(
      new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`),
      (route) => {
        const path =
          new URL(route.request().url()).searchParams.get("path") ?? "";
        if (path === "") {
          const map = allFiles();
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              type: "directory",
              path: "",
              children: Object.keys(map).map((name) => ({
                name,
                type: "file",
                sha: "sha-x",
                size: map[name].length,
              })),
            }),
          });
        }
        const content = allFiles()[path];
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
            sha: path === NEW_PATH ? NEW_SHA : "sha-x",
            size: content.length,
          }),
        });
      },
    );
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      const req = route.request();
      if (req.method() === "POST") {
        posts.push({
          url: req.url(),
          method: req.method(),
          headers: req.headers(),
          body: req.postData(),
        });
        createdRef.current = true;
        return route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ path: NEW_PATH, sha: NEW_SHA }),
        });
      }
      if (req.method() === "PUT") {
        puts.push({
          url: req.url(),
          method: req.method(),
          headers: req.headers(),
          body: req.postData(),
        });
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ path: NEW_PATH, sha: "sha-after-save" }),
        });
      }
      return route.fallback();
    });
    await openArticlesAndSelectBlog(page);

    // The existing New Article flow: create a draft.
    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeEnabled();
    await toggle.click();
    const form = page.locator(".article-new-form");
    await expect(form).toBeVisible();
    await form.locator('input[type="text"]').first().fill("Fresh Ideas");
    await form.locator('input[type="text"]').nth(1).fill("A brand-new draft.");
    const dateValue = await form.locator('input[type="date"]').inputValue();
    await form.locator(".article-new-form-submit").click();

    // The editor opens on the new file with the creation-returned SHA.
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible();
    await expect(editor.locator(".article-editor-sha")).toContainText(NEW_SHA);
    expect(posts.length).toBe(1);
    expect(posts[0]!.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(JSON.parse(posts[0]!.body ?? "null")).toEqual({
      path: NEW_PATH,
      content: expect.stringContaining(`date: ${dateValue}`),
      message: 'Create draft "Fresh Ideas"',
      contentRootRevision: 0,
    });

    // The first save after creation uses the creation-returned SHA as
    // expectedSha — never a client-invented value.
    await canvas(page).fill("# Fresh Ideas\n\nFirst real save.\n");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(1);
    const put = puts[0]!;
    expect(put.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    const sent = JSON.parse(put.body ?? "null");
    expect(sent.path).toBe(NEW_PATH);
    expect(sent.expectedSha).toBe(NEW_SHA);
    expect(sent.content).toBe(`---
title: "Fresh Ideas"
description: "A brand-new draft."
date: ${dateValue}
draft: true
---
# Fresh Ideas

First real save.
`);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(shaLabel(page)).toContainText("sha-after-save");
  });

  // Review fix, issue 1: the complete serialization baseline must advance on
  // every confirmed save. A body-only save after a Details change must
  // serialize from the file the previous save already wrote (which carries
  // the new description), never from the original bytes.
  test("two consecutive saves: a body-only save serializes from the file that already carries the saved description, not the original bytes", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const puts: CapturedPut[] = [];
    let updateCount = 0;
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      updateCount += 1;
      return route.fulfill(okUpdate(`sha-after-${updateCount}`));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    // Save #1: change the description (a Details field) and save.
    await page.locator("#article-editor-description").fill("A new description.");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(1);
    const sent1 = JSON.parse(puts[0].body ?? "null");
    expect(sent1.content).toContain('description: "A new description."');
    expect(sent1.content).not.toContain("The very first article.");
    expect(sent1.expectedSha).toBe("sha-x");

    // Save #2: change only the body. The serialization base advanced to the
    // file written by save #1, so this PUT must still carry the new
    // description — never the original bytes.
    await canvas(page).fill("# Alpha\n\nBrand new body.\n");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(2);
    const sent2 = JSON.parse(puts[1].body ?? "null");
    expect(sent2.content).toContain('description: "A new description."');
    expect(sent2.content).not.toContain("The very first article.");
    expect(sent2.content).toContain("Brand new body.");
    expect(sent2.expectedSha).toBe("sha-after-1");
  });

  // Review fix, issue 5: editing an existing Markdown link must select exactly
  // the URL. The offset m.index + m[0].length - m[2].length lands one character
  // early (it counts the trailing ")" into the span), so subtract one more.
  test("Ctrl/Cmd+K inside an existing Markdown link selects exactly the URL (no parens, no link text)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    const body = "# Alpha\n\n[Example](https://example.com)\n";
    await canvas(page).fill(body);

    // "https://example.com" occupies indices 19..38 in this body; place the
    // caret inside it (index 25).
    await page.evaluate((sel) => {
      const c = document.querySelector(
        ".article-editor-canvas",
      ) as HTMLTextAreaElement;
      c.focus();
      c.setSelectionRange(sel, sel);
    }, 25);

    await page.keyboard.press("Control+KeyK");

    // insertLink's edit branch sets the selection inside a 0ms timeout, so
    // wait a tick before reading it.
    await page.waitForTimeout(50);
    const sel = await page.evaluate(() => {
      const c = document.querySelector(
        ".article-editor-canvas",
      ) as HTMLTextAreaElement;
      const s = c.selectionStart ?? 0;
      const e = c.selectionEnd ?? 0;
      return { start: s, end: e, selected: c.value.slice(s, e) };
    });
    expect(sel.selected).toBe("https://example.com");
    expect(sel.selected).not.toContain("(");
    expect(sel.selected).not.toContain(")");
    expect(sel.selected).not.toContain("]");
    expect(sel.selected).not.toContain("Example");
  });
});

test.describe("article editor focus-free toggle (task 4.5)", () => {
  test("Ctrl/Cmd+Shift+D from the canvas toggles focus-free, preserves the edit, restores the inspector tab, and leaves usable focus", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    // Make a body edit (the canvas stays focused after fill) and remember
    // the exact value to assert it survives the toggle.
    const edited = "# Alpha\n\nFocus-free preserved edit.\n";
    await canvas(page).fill(edited);
    const before = await canvas(page).inputValue();
    expect(before).toBe(edited);

    // Move to the Options tab so the restored tab is observable.
    await page
      .locator(".article-editor-inspector-tabs button[role='tab']", {
        hasText: "Options",
      })
      .click();

    // Focus-free from the focused canvas: the inspector is hidden and the
    // editor gains the focus-free class.
    await canvas(page).focus();
    await page.keyboard.press("Control+Shift+KeyD");

    await expect(page.locator(".article-editor")).toHaveClass(
      /article-editor--focus-free/,
    );
    expect(
      await page.evaluate(() => {
        const el = document.querySelector(".article-editor-inspector");
        return el ? el.hidden : null;
      }),
    ).toBe(true);
    // The edit is preserved and focus returns to the writing surface.
    expect(await canvas(page).inputValue()).toBe(edited);
    expect(
      await page.evaluate(() => {
        const c = document.querySelector(".article-editor-canvas");
        return document.activeElement === c;
      }),
    ).toBe(true);

    // Toggle back from the canvas: the inspector is restored on the prior
    // (Options) tab and the focus-free class is removed.
    await canvas(page).focus();
    await page.keyboard.press("Control+Shift+KeyD");

    await expect(page.locator(".article-editor")).not.toHaveClass(
      /article-editor--focus-free/,
    );
    expect(
      await page.evaluate(() => {
        const el = document.querySelector(".article-editor-inspector");
        return el ? el.hidden : null;
      }),
    ).toBe(false);
    // The edit still survives, and the inspector returns to the Options tab.
    expect(await canvas(page).inputValue()).toBe(edited);
    expect(
      await page.evaluate(() => {
        const tabs = Array.from(
          document.querySelectorAll(
            ".article-editor-inspector-tabs button[role='tab']",
          ),
        );
        const sel = tabs.find(
          (t) => t.getAttribute("aria-selected") === "true",
        );
        return sel ? sel.textContent?.trim() : null;
      }),
    ).toBe("Options");
  });
});
