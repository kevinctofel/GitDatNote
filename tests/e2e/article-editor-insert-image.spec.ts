import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Article editor Insert Image E2E (design-gitdatnote-ui task 6.1).
 *
 * The toolbar's Insert Image button opens an accessible dialog with the
 * Upload / From repository / From URL source tabs. Upload and From
 * repository are visibly unavailable (deferred until the image-management
 * API exists) and inert: clicking them must not switch tabs, must not make
 * any API request, and must never imply an image was uploaded. The From
 * URL tab is functional: it inserts `![alt](url)` Markdown at the saved
 * editor caret, updates the unsaved draft only, and the result renders
 * through the REAL marked → DOMPurify preview pipeline in a real browser.
 *
 * The backend is mocked with deterministic fixtures; the inserted
 * image's request is intercepted by a local Playwright mock (no live
 * external contact). The whole flow is observed for content-write
 * requests: insertion must make none.
 */

const OWNER = "octo";
const BLOG = "blog";

/** Deterministic 1×1 PNG pixel (magic 89 50 4E 47 0D 0A 1A 0A). */
const RED_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC";

const IMAGE_URL = "https://example.com/pic_(1).png";
const IMAGE_ALT = 'Cat "x" & [cute]';
/** What the dialog must insert into the draft for the URL + alt above:
 *  alt punctuation is encoded as HTML character references so the rendered
 *  preview attribute is character-for-character what the user typed. */
const EXPECTED_MARKDOWN = `![Cat "x" &amp; &#91;cute&#93;](${IMAGE_URL})`;

const ARTICLE_BODY = `# Alpha

Alpha body text for image insertion.
`;

const ARTICLE = `---
title: "Alpha: First Post"
description: "Fixture for the task 6.1 insert-image E2E."
date: 2026-01-05
draft: true
---
${ARTICLE_BODY}`;

const FILES: Record<string, string> = { "alpha.md": ARTICLE };

/**
 * Answer the backend routes with deterministic fixtures for a connected
 * session: the session and repository list use the real server's exact
 * contracts, and the content root serves the single fixture file. The
 * inserted image's external request is intercepted locally.
 */
async function routeConnectedFixtures(page: Page): Promise<void> {
  await page.route(/\/api\/session$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        connected: true,
        user: { login: OWNER, name: "Octo Tester" },
        csrfToken: "fixture-token",
      }),
    }),
  );
  await page.route(/\/api\/repositories$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { owner: OWNER, name: BLOG, contentRoot: "", canRead: true, canWrite: true, private: false },
      ]),
    }),
  );
  await page.route(new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    if (path === "") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "directory",
          path: "",
          children: Object.keys(FILES).map((name) => ({
            name,
            type: "file",
            sha: "sha-x",
            size: FILES[name].length,
          })),
        }),
      });
    }
    const content = FILES[path];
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
  // The inserted image is intercepted locally: its request is observed and
  // answered by Playwright — no live external contact.
  await page.route(/example\.com\/pic_\(1\)\.png/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      body: Buffer.from(RED_PNG_B64, "base64"),
    }),
  );
}

/**
 * Navigate to Articles, select the fixture repository, and open the
 * editor. Below 1024px the sidebar nav lives in a drawer behind the
 * "Open menu" button (mirrors the responsive spec's openEditor).
 */
async function openEditor(page: Page): Promise<Locator> {
  const { width } = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  if (width >= 1024) {
    // Desktop: the persistent sidebar holds the Articles entry and repo select.
    await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${BLOG}`);
  } else {
    // Tablet/mobile: full nav + repo select live in the drawer. Open it,
    // pick the repo (updates the shared context), then enter Articles; the
    // drawer closes on nav selection.
    await page.locator("button[aria-label='Open menu']").click();
    await expect(page.locator(".shell-drawer")).toBeVisible();
    await page
      .locator("select#repository-select-drawer")
      .selectOption(`${OWNER}/${BLOG}`);
    await page
      .locator(".shell-drawer .shell-nav[aria-label='Primary navigation']")
      .getByText("Articles", { exact: true })
      .click();
    await expect(page.locator(".shell-drawer")).toHaveCount(0);
  }
  await expect(page.locator("main h1")).toHaveText("Articles");
  const row = page.locator(".article-row", { hasText: "Alpha: First Post" });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  const editor = page.locator(".article-editor");
  await expect(editor).toBeVisible();
  return editor;
}

/** Track every non-GET request toward the repository content API. */
function trackContentWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", (req) => {
    const method = req.method();
    if (method !== "GET" && method !== "HEAD" && req.url().includes("/api/repos/")) {
      writes.push(`${method} ${req.url()}`);
    }
  });
  return writes;
}

/** Place the caret before "body text" in the source canvas. */
async function caretAtBodyText(editor: Locator): Promise<number> {
  const at = await editor.locator(".article-editor-canvas").evaluate((el) => {
    const canvas = el as HTMLTextAreaElement;
    const index = canvas.value.indexOf("body text");
    canvas.focus();
    canvas.setSelectionRange(index, index);
    return index;
  });
  expect(at).toBeGreaterThan(0);
  return at;
}

/** Poll until the image element reports it has finished loading. */
async function waitForLoaded(img: Locator): Promise<void> {
  await expect
    .poll(async () =>
      img.evaluate((el) => (el instanceof HTMLImageElement ? el.complete : false)),
    )
    .toBe(true);
}

/**
 * Poll until the image has decoded real pixels (`naturalWidth > 0`).
 * Unlike a canvas readback this works for cross-origin images: the mock is
 * a different origin, so `getImageData` would hit canvas tainting.
 */
async function waitForDecoded(img: Locator): Promise<void> {
  await expect
    .poll(async () =>
      img.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : -1)),
    )
    .toBeGreaterThan(0);
}

test.describe("article editor Insert Image (task 6.1) — real sanitizer in a real browser", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
  });

  test("opens from the toolbar, inserts at the saved caret, and renders through the sanitized preview with zero content writes", async ({ page }) => {
    const writes = trackContentWrites(page);
    const imageRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("example.com/pic_")) imageRequests.push(req.url());
    });

    const editor = await openEditor(page);
    const insertImage = editor.getByRole("button", { name: "Insert Image" });
    await expect(insertImage).toBeEnabled();

    // Place the caret in the body first: the dialog captures the saved
    // selection when it opens (the canvas keeps its selection after blur),
    // so the caret must be set before the dialog opens.
    const at = await caretAtBodyText(editor);
    await insertImage.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");

    // Opens on the From URL tab; the deferred options are announced
    // unavailable and stay inert. Playwright's own actionability check
    // treats aria-disabled as unclickable — which is exactly the exposed
    // state assistive technology sees — so the inertness proof dispatches
    // the click event directly: even a synthetic click must not switch
    // tabs, make an API request, or imply an image was uploaded.
    const tabs = dialog.locator(".insert-image-tab");
    await expect(tabs.nth(0)).toHaveAttribute("aria-disabled", "true");
    await expect(tabs.nth(1)).toHaveAttribute("aria-disabled", "true");
    await expect(tabs.nth(0)).toContainText("Unavailable");
    await expect(tabs.nth(1)).toContainText("Unavailable");
    await tabs.nth(0).dispatchEvent("click");
    await tabs.nth(1).dispatchEvent("click");
    await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "false");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "false");

    // Fill and insert.
    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);
    await dialog.locator(".insert-image-input").nth(1).fill(IMAGE_ALT);
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // The draft carries the valid Markdown at the saved caret, and the
    // status line flips to unsaved — but no content write was made.
    const canvas = editor.locator(".article-editor-canvas");
    await expect(canvas).toHaveValue(
      new RegExp(
        `^${ARTICLE_BODY.slice(0, at).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${EXPECTED_MARKDOWN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );
    await expect(editor.locator(".article-editor-save-status")).toHaveText(
      "Unsaved changes",
    );
    expect(writes).toEqual([]);

    // The caret sits just past the inserted Markdown.
    const caret = await canvas.evaluate((el) => {
      const canvas = el as HTMLTextAreaElement;
      return canvas.selectionStart;
    });
    expect(caret).toBe(at + EXPECTED_MARKDOWN.length);

    // Switch to Preview: the inserted Markdown renders through the real
    // marked → DOMPurify pipeline — punctuation intact, image requested
    // exactly once for the authored URL (answered by the local mock).
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();
    const img = article.locator(`img[src="${IMAGE_URL}"]`);
    await expect(img).toHaveCount(1);
    await expect(img).toHaveAttribute("alt", IMAGE_ALT);
    await waitForLoaded(img);
    await waitForDecoded(img);
    expect(imageRequests).toEqual([IMAGE_URL]);

    // Still zero content writes after the preview render.
    expect(writes).toEqual([]);
  });

  test("Escape closes like Cancel: the draft is unchanged and focus returns to the toolbar button", async ({ page }) => {
    const writes = trackContentWrites(page);
    const editor = await openEditor(page);
    const insertImage = editor.getByRole("button", { name: "Insert Image" });
    const sourceBefore = await editor.locator(".article-editor-canvas").inputValue();

    await insertImage.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);

    await dialog.locator('.insert-image-input[inputmode="url"]').press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    await expect(insertImage).toBeFocused();
    expect(writes).toEqual([]);
  });

  test("the Cancel button closes the dialog like Escape: the draft is unchanged and focus returns to the toolbar button (task 7.3)", async ({
    page,
  }) => {
    const writes = trackContentWrites(page);
    // v1 review item 3 (task 7.2 fixture-isolation pattern): this file's
    // beforeEach registered routeConnectedFixtures BEFORE the test body,
    // so this awaited catch-all — registered last — is consulted FIRST for
    // every /api/ request (Playwright matches routes in reverse
    // registration order). The exact fixture paths (session probe,
    // repository list, content reads) delegate via route.fallback() to
    // those earlier handlers; every other /api/ request is recorded and
    // blocked. The trackContentWrites listener alone only sees /api/repos/
    // mutations — with this catch-all, no unexpected API call can escape
    // detection.
    const unexpected: string[] = [];
    const mutations: string[] = [];
    await page.route(/\/api\//, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const key = `${method} ${url.pathname}${url.search}`;
      if (method !== "GET" && method !== "HEAD") {
        mutations.push(key);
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
    const editor = await openEditor(page);
    const insertImage = editor.getByRole("button", { name: "Insert Image" });
    const sourceBefore = await editor.locator(".article-editor-canvas").inputValue();

    await insertImage.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);

    // The Cancel button (the Escape test above proves the keyboard path;
    // this proves the labeled button affordance is wired to the same
    // close-and-restore behavior).
    await dialog.locator(".insert-image-cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    await expect(insertImage).toBeFocused();
    // Zero repository mutations (the existing check) AND zero unexpected
    // API requests AND zero blocked mutations (the v1 review item 3
    // catch-all above): the Cancel flow is purely local.
    expect(writes).toEqual([]);
    expect(unexpected, "no unexpected API requests").toEqual([]);
    expect(mutations, "no mutations").toEqual([]);
  });

  test("an empty URL is rejected with announced, specific feedback and inserts nothing", async ({ page }) => {
    const writes = trackContentWrites(page);
    const editor = await openEditor(page);
    const sourceBefore = await editor.locator(".article-editor-canvas").inputValue();

    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();

    const error = dialog.locator(".insert-image-error");
    await expect(error).toHaveText("Enter an image URL.");
    await expect(error).toHaveAttribute("role", "alert");
    await expect(
      dialog.locator('.insert-image-input[inputmode="url"]'),
    ).toHaveAttribute("aria-invalid", "true");
    await expect(dialog).toBeVisible();
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    expect(writes).toEqual([]);
  });

  test("https:///path is rejected with announced, specific feedback and inserts nothing", async ({ page }) => {
    const writes = trackContentWrites(page);
    const editor = await openEditor(page);
    const sourceBefore = await editor.locator(".article-editor-canvas").inputValue();

    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('.insert-image-input[inputmode="url"]').fill("https:///path");
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();

    // The empty-authority form is rejected with the absolute-URL error —
    // announced, with the field marked invalid — and the dialog stays
    // open with the rejected text intact.
    const error = dialog.locator(".insert-image-error");
    await expect(error).toHaveText(
      "The image URL is not a valid absolute URL. Enter a complete address, e.g. https://example.com/i.png.",
    );
    await expect(error).toHaveAttribute("role", "alert");
    await expect(
      dialog.locator('.insert-image-input[inputmode="url"]'),
    ).toHaveAttribute("aria-invalid", "true");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.locator('.insert-image-input[inputmode="url"]'),
    ).toHaveValue("https:///path");

    // The draft is unchanged and zero content writes occurred.
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    expect(writes).toEqual([]);
  });

  test("the dialog fits a narrow viewport without overflow", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const editor = await openEditor(page);
    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.locator(".insert-image-dialog");
    await expect(dialog).toBeVisible();

    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(640);

    // The panel must not scroll horizontally inside itself.
    const { scrollWidth, clientWidth } = await dialog.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });
});

test.describe("article editor Insert Image (task 6.2) — decorative alt and inert metadata controls", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
  });

  test("decorative image inserts ![](url), renders with an explicit empty alt attribute, and the inert metadata controls issue no requests", async ({ page }) => {
    const writes = trackContentWrites(page);
    const imageRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("example.com/pic_")) imageRequests.push(req.url());
    });

    const editor = await openEditor(page);
    const at = await caretAtBodyText(editor);
    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    // The metadata controls are inert and visibly labeled unavailable.
    // Operating them — even with directly dispatched events — must not
    // request the image, call the content API, or imply success.
    const metadata = dialog.locator(".insert-image-metadata");
    await expect(metadata).toContainText("Unavailable");
    const metadataInputs = metadata.locator("input");
    await expect(metadataInputs).toHaveCount(4);
    for (const input of await metadataInputs.all()) {
      await expect(input).toBeDisabled();
      await input.dispatchEvent("click");
      await input.dispatchEvent("input");
    }
    const preview = dialog.locator(".insert-image-preview");
    await expect(preview).toContainText("Unavailable");
    await preview.dispatchEvent("click");
    await expect(dialog.locator("img")).toHaveCount(0);
    expect(imageRequests).toEqual([]);
    expect(writes).toEqual([]);

    // Decorative mode: type informative alt first, then declare decorative
    // — the retained text must NOT be used for the insertion.
    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);
    const altField = dialog.locator(".insert-image-input").nth(1);
    await altField.fill(IMAGE_ALT);
    const decorative = dialog.getByRole("checkbox", { name: "Decorative image" });
    await decorative.check();
    await expect(altField).toBeDisabled();

    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // The draft carries the explicit empty-alt Markdown — not the retained
    // alt text — at the saved caret, draft only.
    const DECORATIVE_MARKDOWN = `![](${IMAGE_URL})`;
    const canvas = editor.locator(".article-editor-canvas");
    await expect(canvas).toHaveValue(
      new RegExp(
        `^${ARTICLE_BODY.slice(0, at).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${DECORATIVE_MARKDOWN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );
    const caret = await canvas.evaluate((el) => {
      const canvas = el as HTMLTextAreaElement;
      return canvas.selectionStart;
    });
    expect(caret).toBe(at + DECORATIVE_MARKDOWN.length);
    await expect(editor.locator(".article-editor-save-status")).toHaveText(
      "Unsaved changes",
    );
    expect(writes).toEqual([]);

    // Preview: the image renders with an explicit EMPTY alt attribute —
    // present, not omitted — through the real marked → DOMPurify pipeline,
    // requested exactly once (by the preview, never by a dialog control).
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();
    const img = article.locator(`img[src="${IMAGE_URL}"]`);
    await expect(img).toHaveCount(1);
    const altAttr = await img.getAttribute("alt");
    expect(altAttr).not.toBeNull();
    expect(altAttr).toBe("");
    await waitForLoaded(img);
    await waitForDecoded(img);
    expect(imageRequests).toEqual([IMAGE_URL]);
    expect(writes).toEqual([]);
  });

  test("toggling decorative off restores the informative alt text, which round-trips exactly", async ({ page }) => {
    const writes = trackContentWrites(page);
    const editor = await openEditor(page);
    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.getByRole("dialog");

    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);
    const altField = dialog.locator(".insert-image-input").nth(1);
    await altField.fill(IMAGE_ALT);
    const decorative = dialog.getByRole("checkbox", { name: "Decorative image" });

    // Decorative on disables the alt input; the typed text is kept.
    await decorative.check();
    await expect(altField).toBeDisabled();
    // Toggling off restores the informative text the user already entered.
    await decorative.uncheck();
    await expect(altField).toBeEnabled();
    await expect(altField).toHaveValue(IMAGE_ALT);

    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // The informative alt round-trips exactly through Markdown → preview.
    const canvas = editor.locator(".article-editor-canvas");
    await expect(canvas).toContainText(EXPECTED_MARKDOWN);
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();
    const img = article.locator(`img[src="${IMAGE_URL}"]`);
    await expect(img).toHaveCount(1);
    const altAttr = await img.getAttribute("alt");
    expect(altAttr).toBe(IMAGE_ALT);
    expect(writes).toEqual([]);
  });

  test("blank informative alt is rejected with zero content writes, then succeeds once Decorative is checked and renders an explicit empty alt", async ({ page }) => {
    const writes = trackContentWrites(page);
    const editor = await openEditor(page);
    const sourceBefore = await editor.locator(".article-editor-canvas").inputValue();

    await editor.getByRole("button", { name: "Insert Image" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('.insert-image-input[inputmode="url"]').fill(IMAGE_URL);

    // Whitespace-only informative alt counts as blank: the submission is
    // rejected — the error is announced, associated with the alt field,
    // which receives focus — with the dialog open, the draft unchanged,
    // and zero content writes.
    const altField = dialog.locator(".insert-image-input").nth(1);
    await altField.fill("   ");
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    const error = dialog.locator(".insert-image-error");
    await expect(error).toHaveText(
      "Enter alt text describing the image, or check Decorative image if it is purely decorative.",
    );
    await expect(error).toHaveAttribute("role", "alert");
    await expect(altField).toHaveAttribute("aria-invalid", "true");
    await expect(altField).toBeFocused();
    await expect(dialog).toBeVisible();
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    expect(writes).toEqual([]);

    // Checking Decorative immediately clears the outstanding alert and the
    // alt field's invalid state — before Insert is pressed — while the
    // informative text is retained and the draft stays unchanged.
    await dialog.getByRole("checkbox", { name: "Decorative image" }).check();
    await expect(error).toHaveCount(0);
    await expect(altField).toHaveAttribute("aria-invalid", "false");
    await expect(altField).toHaveValue("   ");
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    expect(writes).toEqual([]);

    // Insertion then succeeds: the image goes in as ![](url) with an empty
    // alt, still draft only — and the preview renders it with an explicit
    // empty alt attribute.
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(editor.locator(".article-editor-canvas")).toContainText(
      `![](${IMAGE_URL})`,
    );
    expect(writes).toEqual([]);
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();
    const img = article.locator(`img[src="${IMAGE_URL}"]`);
    await expect(img).toHaveCount(1);
    const altAttr = await img.getAttribute("alt");
    expect(altAttr).not.toBeNull();
    expect(altAttr).toBe("");
    await waitForLoaded(img);
    await waitForDecoded(img);
    expect(writes).toEqual([]);
  });
});