import { expect, test, type Page } from "@playwright/test";

/**
 * Article editor conflict states E2E (design-gitdatnote-ui task 4.4)
 * against the real Vite dev server, with the backend answered by
 * deterministic local fixtures — no GitHub login, no live SecondBrain
 * repository:
 *
 * - a stale Save receives the real 409 envelope (`error.code ===
 *   "SHA_CONFLICT"` carrying `error.currentSha`); the accessible conflict
 *   dialog ("This file changed since you opened it") offers Keep editing
 *   and Reload;
 * - Keep editing retains the exact local title and body, keeps the
 *   visible conflict warning, and the very next save still carries the
 *   ORIGINAL expectedSha — the 409's currentSha is never adopted as the
 *   draft's baseline;
 * - Reload re-reads the article and replaces the local edits with the
 *   remote content and its matching SHA together; the very next save
 *   carries the adopted remote SHA as its expectedSha.
 * - keyboard behavior: the dialog opens with keyboard focus on Keep
 *   editing, both choices activate from the keyboard, and dismissal
 *   returns focus to a usable editor control.
 *
 * Both outcomes use awaited assertions on the resulting text/state and
 * focus.
 */

const OWNER = "octo";
const BLOG = "blog";

// The session-issued CSRF token shape: 32 random bytes, hex-encoded
// (foundation task 3.4).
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

// The repository's newer version of the article — what a Reload must
// adopt together with its own SHA.
const REMOTE_ALPHA = `---
title: "Alpha: Remotely Changed"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Remote version that replaced the local one.
`;

const REMOTE_BODY = "# Alpha\n\nRemote version that replaced the local one.\n";

const REMOTE_SHA = "sha-remote";

const BETA = `---
title: "Beta: Second Post"
date: 2026-02-10
---
Beta body text.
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

/** The server's real 409 envelope for a stale update. */
function shaConflict(currentSha: string) {
  return {
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        code: "SHA_CONFLICT",
        message:
          "The file changed after it was loaded. Please reload it and try again.",
        retryable: false,
        status: 409,
        currentSha,
      },
    }),
  };
}

/**
 * The server's real 409 envelope for a stale content-root revision: the
 * repository's content root changed after the repository list loaded, so the
 * editor's in-flight write (observed revision 0) is stale. Carries the
 * repository's current revision so the client can refresh its state.
 */
function contentRootChanged(currentRevision: number) {
  return {
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        code: "CONTENT_ROOT_CHANGED",
        message:
          "The content root for this repository changed while you were editing. " +
            "The write was not applied. Review the article list and try saving again.",
        retryable: false,
        status: 409,
        currentRevision,
      },
    }),
  };
}

function okUpdate(sha: string) {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ path: "alpha.md", sha }),
  };
}

/** Session fixture: a connected session with the CSRF token. */
function routeSession(page: Page): Promise<void> {
  return page.route(/\/api\/session$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        connected: true,
        user: { login: OWNER, name: "Octo Tester" },
        csrfToken: CSRF_TOKEN,
      }),
    }),
  );
}

/** Repository-list fixture with a single writable blog repository. */
function routeRepos(page: Page): Promise<void> {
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
          canWrite: true,
          private: false,
        },
      ]),
    }),
  );
}

/**
 * Content-root fixture driven by a mutable file map: directory listings
 * and file reads always reflect the current map state, so a test can
 * swap the remote content of a file mid-flight (simulating a concurrent
 * repository change) and have the next read return the new content
 * with its new SHA.
 */
function routeContent(
  page: Page,
  filesRef: { current: Record<string, { content: string; sha: string }> },
): Promise<void> {
  return page.route(
    new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`),
    (route) => {
      const path =
        new URL(route.request().url()).searchParams.get("path") ?? "";
      const files = filesRef.current;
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
              sha: files[name]!.sha,
              size: files[name]!.content.length,
            })),
          }),
        });
      }
      const entry = files[path];
      if (entry === undefined) {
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
          content: entry.content,
          sha: entry.sha,
          size: entry.content.length,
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
  await expect(page.locator(".article-title").first()).toBeVisible();
}

async function openEditorFor(page: Page, title: string): Promise<void> {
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

test.describe("article editor conflict states (task 4.4)", () => {
  test("Keep editing retains the exact draft and the warning; the next save still uses the original expectedSha", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const filesRef = {
      current: {
        "alpha.md": { content: ALPHA, sha: "sha-x" },
        "beta.md": { content: BETA, sha: "sha-x" },
      },
    };
    const puts: CapturedPut[] = [];
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, filesRef);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      if (puts.length === 1) return route.fulfill(shaConflict(REMOTE_SHA));
      return route.fulfill(okUpdate("sha-after-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    const localTitle = "Alpha: First Post (local)";
    const localBody = "# Alpha\n\nLocal edit that must survive.\n";
    await titleInput(page).fill(localTitle);
    await canvas(page).fill(localBody);
    await saveButton(page).click();

    // The real 409 opens the accessible conflict dialog, and keyboard
    // focus lands on Keep editing — the action that preserves the local
    // draft.
    const dialog = conflictDialog(page);
    const keepButton = dialog.locator(".article-editor-conflict-keep");
    await expect(dialog).toBeVisible();
    await expect(keepButton).toBeFocused();
    await expect(dialog).toContainText(
      "This file changed since you opened it",
    );
    await expect(dialog).toContainText(`Repository version: ${REMOTE_SHA}`);

    // Keep editing via keyboard activation: Enter on the focused button.
    await page.keyboard.press("Enter");
    await expect(conflictDialog(page)).toHaveCount(0);
    // Dismissal returns keyboard focus to a usable editor control.
    await expect(titleInput(page)).toBeFocused();
    // The exact draft text and the visible warning survive.
    await expect(titleInput(page)).toHaveValue(localTitle);
    await expect(canvas(page)).toHaveValue(localBody);
    await expect(statusLine(page)).toHaveText(
      "This file changed since you opened it.",
    );
    // The baseline SHA is still the original one — currentSha was never
    // adopted to retry the local draft.
    await expect(shaLabel(page)).toContainText("sha-x");

    // The very next save carries the ORIGINAL expectedSha, not the 409's
    // currentSha.
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(2);
    const retry = JSON.parse(puts[1]!.body ?? "null");
    expect(retry.expectedSha).toBe("sha-x");
    expect(retry.content).toBe(
      `---
title: "Alpha: First Post (local)"
description: "The very first article."
date: 2026-01-05
draft: true
---
# Alpha

Local edit that must survive.
`,
    );
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(shaLabel(page)).toContainText("sha-after-save");
  });

  test("Reload replaces the local edits with the remote content and adopts its SHA; the next save uses the remote SHA", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const filesRef = {
      current: {
        "alpha.md": { content: ALPHA, sha: "sha-x" },
        "beta.md": { content: BETA, sha: "sha-x" },
      },
    };
    const puts: CapturedPut[] = [];
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, filesRef);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      if (puts.length === 1) {
        // The concurrent repository change lands at the moment of the
        // conflict: the next read returns the newer content with its
        // own SHA.
        filesRef.current["alpha.md"] = {
          content: REMOTE_ALPHA,
          sha: REMOTE_SHA,
        };
        return route.fulfill(shaConflict(REMOTE_SHA));
      }
      return route.fulfill(okUpdate("sha-after-reload-save"));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    const localBody = "# Alpha\n\nLocal edit that must lose the reload.\n";
    await canvas(page).fill(localBody);
    await saveButton(page).click();

    const dialog = conflictDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
      "This file changed since you opened it",
    );
    // Keyboard focus starts on Keep editing; Tab reaches Reload.
    await expect(
      dialog.locator(".article-editor-conflict-keep"),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    const reloadButton = dialog.locator(".article-editor-conflict-reload");
    await expect(reloadButton).toBeFocused();

    // Reload via keyboard activation: Enter triggers the re-read, and the
    // remote content and its matching SHA are adopted together — the
    // local edits are discarded.
    await page.keyboard.press("Enter");
    await expect(conflictDialog(page)).toHaveCount(0);
    // Focus returns to a usable editor control once the reload settles.
    await expect(titleInput(page)).toBeFocused();
    await expect(titleInput(page)).toHaveValue("Alpha: Remotely Changed");
    await expect(canvas(page)).toHaveValue(REMOTE_BODY);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(shaLabel(page)).toContainText(REMOTE_SHA);

    // The very next save carries the adopted remote SHA as its
    // expectedSha.
    await canvas(page).fill("# Alpha\n\nPost-reload edit.\n");
    await saveButton(page).click();
    await expect.poll(() => puts.length).toBe(2);
    const next = JSON.parse(puts[1]!.body ?? "null");
    expect(next.expectedSha).toBe(REMOTE_SHA);
    await expect(statusLine(page)).toHaveText("Saved ✓");
    await expect(shaLabel(page)).toContainText("sha-after-reload-save");
  });

  test("a stale-root save (409 CONTENT_ROOT_CHANGED) preserves the draft, explains the conflict, and issues no automatic retry under the new root", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const filesRef = {
      current: {
        "alpha.md": { content: ALPHA, sha: "sha-x" },
        "beta.md": { content: BETA, sha: "sha-x" },
      },
    };
    const puts: CapturedPut[] = [];
    await routeSession(page);
    await routeRepos(page);
    await routeContent(page, filesRef);
    await page.route(`**/api/repos/${OWNER}/${BLOG}/content`, (route) => {
      if (!capturePut(route, puts)) return route.fallback();
      // The repository's content root changed after the repository list
      // loaded: the editor's in-flight write (observed revision 0) is
      // stale, and the server rejects it with 409 CONTENT_ROOT_CHANGED.
      return route.fulfill(contentRootChanged(1));
    });
    await openArticlesAndSelectBlog(page);
    await openEditorFor(page, "Alpha: First Post");

    const localTitle = "Alpha: First Post (local)";
    const localBody = "# Alpha\n\nLocal edit that must survive.\n";
    await titleInput(page).fill(localTitle);
    await canvas(page).fill(localBody);
    await saveButton(page).click();

    // Exactly one write was issued — the editor did NOT re-issue the write
    // under the new root (no automatic retry on a stale write, and the
    // server marks it non-retryable). The stale write carried revision 0.
    await expect.poll(() => puts.length).toBe(1);
    const sent = JSON.parse(puts[0]!.body ?? "null");
    expect(sent.contentRootRevision).toBe(0);
    expect(sent.path).toBe("alpha.md");

    // (1) The conflict is explained to the user: the server's
    // CONTENT_ROOT_CHANGED copy is surfaced in the error banner — not a
    // generic failure, and not a SHA-conflict choice dialog.
    const banner = page.locator(".article-editor-save-error");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "The content root for this repository changed while you were editing. " +
        "The write was not applied. Review the article list and try saving again.",
    );
    // The status line reports the failed write (not "Saving…" / "Saved ✓").
    await expect(statusLine(page)).toHaveText("Save failed.");
    // The server marks the failure non-retryable: no banner retry is
    // offered (the write must not be silently re-attempted under the new
    // root).
    await expect(page.locator(".article-editor-save-retry")).toHaveCount(0);
    // A content-root conflict is not a SHA conflict: no conflict dialog
    // opens and no expectedSha is adopted from the response.
    await expect(page.locator(".article-editor-conflict")).toHaveCount(0);
    // The baseline SHA is unchanged — the 409's currentRevision was never
    // adopted as the draft's baseline.
    await expect(shaLabel(page)).toContainText("sha-x");

    // (2) The exact local draft survives the failed write.
    await expect(titleInput(page)).toHaveValue(localTitle);
    await expect(canvas(page)).toHaveValue(localBody);

    // (3) The write flight is released: Save is available again for a
    // manual retry, yet the editor never auto-issued a second write.
    await expect(saveButton(page)).toBeEnabled();
    await page.waitForTimeout(300);
    expect(puts.length).toBe(1);
  });
});
