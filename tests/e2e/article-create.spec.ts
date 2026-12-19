import { expect, test, type Page } from "@playwright/test";
import { buildFrontMatter } from "../../src/shared/frontMatter";

/**
 * New Article create-flow E2E (design-gitdatnote-ui task 3.3) against the
 * real Vite dev server with the backend routes answered by deterministic
 * local fixtures — no GitHub login, no live SecondBrain repository:
 *
 * - a successful create issues exactly one POST to
 *   /api/repos/octo/blog/content carrying the session's X-CSRF-Token header
 *   (never in the URL) and the exact body: content-root-relative path, the
 *   shared builder's draft front matter, the title heading, and a commit
 *   message;
 * - only a 201 opens the minimal editor entry, which shows the real content
 *   and the server-returned blob SHA; the refreshed list then includes the
 *   new draft;
 * - a 409 FILE_EXISTS is displayed as a field error next to the title
 *   input, retaining the entered values, with no editor opened;
 * - without write permission or a usable session CSRF token the action is
 *   disabled with its reason and no create request is ever issued;
 * - an in-flight create blocks duplicate submissions: exactly one POST.
 */

const OWNER = "octo";
const BLOG = "blog";

// The session-issued CSRF token shape: 32 random bytes, hex-encoded
// (foundation task 3.4). The client rejects any other shape before a
// request is made, so the fixture must match the real format.
const CSRF_TOKEN =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const BLOG_FILES: Record<string, string> = {
  "alpha.md": `---
title: "Alpha: First Post"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Alpha body text for excerpt.
`,
  "beta.md": `---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta body text.
`,
};

interface CapturedPost {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function capturePost(route: {
  request: {
    method: () => string;
    url: () => string;
    headers: () => Record<string, string>;
    postData: () => string | null;
  };
  fallback: () => unknown;
  fulfill: (init: {
    status: number;
    contentType: string;
    body: string;
  }) => unknown;
}, posts: CapturedPost[]): boolean {
  const req = route.request();
  if (req.method() !== "POST") return false;
  posts.push({
    url: req.url(),
    method: req.method(),
    headers: req.headers(),
    body: req.postData(),
  });
  return true;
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

/**
 * Content-root fixture: the directory listing and file reads. When `extra`
 * is given, the extra file (a newly created draft) appears only after its
 * `ref.current` flag is set — mirroring a successful create followed by a
 * list refresh.
 */
function routeContent(
  page: Page,
  files: Record<string, string>,
  extra?: { ref: { current: boolean }; name: string; content: string },
): Promise<void> {
  const allFiles = (): Record<string, string> => {
    const map = { ...files };
    if (extra && extra.ref.current) map[extra.name] = extra.content;
    return map;
  };
  return page.route(new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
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
          code: "FILE_NOT_FOUND",
          message: "File not found.",
          retryable: false,
          status: 404,
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ type: "file", path, content, sha: "sha-x", size: content.length }),
    });
  });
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

test.describe("new article create flow (task 3.3)", () => {
  test("successful draft creation: exact POST payload, CSRF header, editor handoff, refreshed list", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const posts: CapturedPost[] = [];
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
    const createdRef = { current: false };
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES, { ref: createdRef, name: NEW_PATH, content: NEW_FILE });
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePost(route, posts)) return route.fallback();
      // The fixture now has the file: a subsequent list refresh shows it.
      createdRef.current = true;
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ path: NEW_PATH, sha: NEW_SHA }),
      });
    });
    await openArticlesAndSelectBlog(page);

    // The prominent New Article action is enabled and opens the form.
    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveText("New Article");
    await toggle.click();
    const form = page.locator(".article-new-form");
    await expect(form).toBeVisible();

    await form.locator('input[type="text"]').first().fill("Fresh Ideas");
    await form.locator('input[type="text"]').nth(1).fill("A brand-new draft.");
    // Use the form's actual default date (today, local time).
    const dateValue = await form.locator('input[type="date"]').inputValue();
    await form.locator(".article-new-form-submit").click();

    // The Task 4.1 editor opens on the new file (only a 201 gets here).
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible();
    // The canvas shows the real body of the freshly created file.
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(
      /# Fresh Ideas/,
    );
    // The server-returned blob SHA is handed to (and retained by) the editor.
    await expect(editor.locator(".article-editor-sha")).toContainText(NEW_SHA);
    // The form is closed after success and the dashboard screen header is
    // hidden while the editor is open.
    await expect(page.locator(".article-new-form")).toHaveCount(0);
    expect(await page.locator(".article-new-toggle").count()).toBe(0);

    // Exactly one POST, to the exact server path, with the CSRF header and
    // never the token in the URL.
    await expect.poll(() => posts.length).toBe(1);
    const post = posts[0];
    expect(post.method).toBe("POST");
    const url = new URL(post.url);
    expect(url.pathname).toBe(`/api/repos/${OWNER}/${BLOG}/content`);
    expect(url.search).toBe("");
    expect(post.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
    expect(post.headers["content-type"]).toBe("application/json");
    expect(post.headers["x-csrf-token"] !== undefined).toBe(true);

    // The exact body: shared-builder draft front matter + heading, with the
    // content-root-relative path and a commit message.
    const expectedContent =
      buildFrontMatter({
        title: "Fresh Ideas",
        description: "A brand-new draft.",
        date: dateValue,
        status: "draft",
      }) + "\n# Fresh Ideas\n";
    expect(JSON.parse(post.body ?? "null")).toEqual({
      path: NEW_PATH,
      content: expectedContent,
      message: 'Create draft "Fresh Ideas"',
      contentRootRevision: 0,
    });
    // Pin the draft semantics independently of the shared module: parse the
    // JSON body (raw quotes are escaped in it) and check the exact shape.
    const sent = JSON.parse(post.body);
    expect(sent).toEqual({
      path: "fresh-ideas.md",
      content: expectedContent,
      message: 'Create draft "Fresh Ideas"',
      contentRootRevision: 0,
    });
    expect(sent.content).toContain("draft: true");
    expect(sent.content).toContain('title: "Fresh Ideas"');
    expect(sent.content).toContain(`date: ${dateValue}`);

    // Back returns to the list, which now includes the new draft.
    await editor.locator(".article-editor-back").click();
    const freshRow = page.locator(".article-row", { hasText: "Fresh Ideas" });
    await expect(freshRow).toBeVisible();
    await expect(freshRow.locator(".article-badge-draft")).toHaveText("Draft");
  });

  test("a 409 FILE_EXISTS is shown as a field error next to the title, retaining the entered values", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const posts: CapturedPost[] = [];
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePost(route, posts)) return route.fallback();
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "FILE_EXISTS",
            message: "An article already exists at 'fresh-ideas.md'.",
            retryable: false,
            status: 409,
          },
        }),
      });
    });
    await openArticlesAndSelectBlog(page);

    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeEnabled();
    await toggle.click();
    const form = page.locator(".article-new-form");
    await form.locator('input[type="text"]').first().fill("Fresh Ideas");
    await form.locator('input[type="text"]').nth(1).fill("A brand-new draft.");
    await form.locator(".article-new-form-submit").click();

    // The 409 is a field error next to the title input (not a generic alert).
    const fieldError = page.locator(".article-new-form-field-error");
    await expect(fieldError).toBeVisible();
    await expect(fieldError).toHaveText(
      'An article already exists at "fresh-ideas.md". Choose a different title.',
    );
    // The entered values are retained and the form stays open.
    await expect(form).toBeVisible();
    await expect(form.locator('input[type="text"]').first()).toHaveValue("Fresh Ideas");
    await expect(form.locator('input[type="text"]').nth(1)).toHaveValue("A brand-new draft.");
    await expect(form.locator('input[type="text"]').first()).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    // No success is claimed: the editor never opens.
    await expect(page.locator(".article-editor")).toHaveCount(0);
    // Exactly one request was issued.
    expect(posts.length).toBe(1);
  });

  test("without a usable session CSRF token, create is denied with a reason and no request is issued", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const posts: CapturedPost[] = [];
    // Connected session that does not carry a csrfToken.
    await routeSession(page, false);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePost(route, posts)) return route.fallback();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ path: "unreachable.md", sha: "x" }),
      });
    });
    await openArticlesAndSelectBlog(page);

    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeDisabled();
    await expect(page.locator(".article-new-reason")).toHaveText(
      "Creating articles requires a connected session with write access.",
    );
    // The form never opens, and no create request is ever issued.
    await expect(page.locator(".article-new-form")).toHaveCount(0);
    expect(posts.length).toBe(0);
  });

  test("a read-only repository denies create with its reason and no request is issued", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const posts: CapturedPost[] = [];
    await routeSession(page, true);
    await routeRepos(page, false);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePost(route, posts)) return route.fallback();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ path: "unreachable.md", sha: "x" }),
      });
    });
    await openArticlesAndSelectBlog(page);

    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeDisabled();
    await expect(page.locator(".article-new-reason")).toHaveText(
      "This repository is read-only for you.",
    );
    await expect(page.locator(".article-new-form")).toHaveCount(0);
    expect(posts.length).toBe(0);
  });

  test("an in-flight create blocks duplicate submissions (exactly one POST)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let postCount = 0;
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, BLOG_FILES);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.fallback();
      postCount += 1;
      // Hold the response open so a duplicate submit could race it.
      setTimeout(() => {
        route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({ path: "delayed.md", sha: "delayed-sha" }),
        });
      }, 700);
    });
    await openArticlesAndSelectBlog(page);

    const toggle = page.locator(".article-new-toggle");
    await expect(toggle).toBeEnabled();
    await toggle.click();
    const form = page.locator(".article-new-form");
    await form.locator('input[type="text"]').first().fill("Delayed Post");
    const submit = form.locator(".article-new-form-submit");
    await submit.click();

    // While the create is in flight the submit control is locked (and the
    // guard inside the handler ignores any second submit): no second POST.
    await expect(submit).toBeDisabled();
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible({ timeout: 10_000 });
    expect(postCount).toBe(1);
    await expect(editor.locator(".article-editor-sha")).toContainText("delayed-sha");
  });
});