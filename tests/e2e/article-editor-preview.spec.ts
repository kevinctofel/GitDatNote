import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Article editor Preview E2E (design-gitdatnote-ui task 4.2).
 *
 * The header's Preview control is a working Write/Preview segmented toggle.
 * Preview renders the loaded article body through the REAL marked →
 * DOMPurify pipeline (`src/web/markdown.ts`) in a real browser — DOMPurify
 * does not sanitize under the happy-dom unit environment, so the
 * safe-content and XSS-vector assertions live here, not in Vitest.
 *
 * The backend is mocked with a deterministic fixture article whose body
 * carries the full foundation task 2.7 XSS vector set plus safe content.
 * An execution sentinel proves no script or event handler runs; safe
 * Markdown (headings, emphasis, lists, links, images) still renders, and
 * external links get target=_blank + rel=noopener noreferrer while relative
 * links stay SPA-routable. The one external image in the safe content keeps
 * its authored URL and its request is intercepted by a local Playwright
 * mock (no live external contact) — observed as exactly one request for
 * the authored URL.
 */

const OWNER = "octo";
const BLOG = "blog";

/** Deterministic 1×1 PNG pixel (magic 89 50 4E 47 0D 0A 1A 0A). */
const RED_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC";

/**
 * One XSS vector per line, separated by blank lines so `marked` parses each
 * HTML block independently (and the `javascript:` link as a real anchor),
 * with safe content interleaved.
 */
const XSS_BODY = `# Top heading

A safe **bold** word, *italic* text, and \`code\` plus a [safe link](https://example.com/safe) and ![image](https://example.com/i.png).

<script>window.__xssTriggered = true</script>

<img src="missing" onerror="window.__xssTriggered = true">

<svg onload="window.__xssTriggered = true"></svg>

[bad link](javascript:alert(1))

<iframe src="https://example.com/evil"></iframe>

<object data="https://example.com/evil"></object>

Internal [home](/home) and [a post](../journal/one).

# Surviving heading

- list one
- list two
`;

const XSS_FILES: Record<string, string> = {
  "xss.md": `---
title: "XSS Vector Post"
date: 2026-04-03
draft: true
---
${XSS_BODY}
`,
};

/**
 * Answer the backend routes with deterministic fixtures for a connected
 * session: the session and repository list use the real server's exact
 * contracts, and the content root serves the single fixture file.
 */
async function routeConnectedXssFixtures(page: Page): Promise<void> {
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
          children: Object.keys(XSS_FILES).map((name) => ({
            name,
            type: "file",
            sha: "sha-x",
            size: XSS_FILES[name].length,
          })),
        }),
      });
    }
    const content = XSS_FILES[path];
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
  // The safe content's external image is intercepted locally: its request
  // is observed and answered by Playwright — no live external contact.
  await page.route("https://example.com/i.png", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      body: Buffer.from(RED_PNG_B64, "base64"),
    }),
  );
}

/** Navigate to Articles, select the fixture repository, and open the editor. */
async function openEditorOnXss(page: Page): Promise<Locator> {
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
  await expect(page.locator("main h1")).toHaveText("Articles");
  await page
    .locator("select#repository-select-sidebar")
    .selectOption(`${OWNER}/${BLOG}`);
  await expect(page.locator(".article-title").first()).toBeVisible();
  await page.locator(".article-menu-toggle").first().click();
  await page.locator(".article-menu-item").first().click();
  const editor = page.locator(".article-editor");
  await expect(editor).toBeVisible();
  return editor;
}

/** Read the execution sentinel installed by `addInitScript`. */
function xssTriggered(page: Page): Promise<boolean> {
  return page.evaluate(
    () => (globalThis as { __xssTriggered: boolean }).__xssTriggered,
  );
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

test.describe("article editor Preview (task 4.2) — real sanitizer in a real browser", () => {
  test.beforeEach(async ({ page }) => {
    // Any leaked <script>, event handler, or javascript: link flips this.
    await page.addInitScript(() => {
      (globalThis as { __xssTriggered: boolean }).__xssTriggered = false;
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedXssFixtures(page);
  });

  test("the full foundation 2.7 vector set is stripped in the preview and nothing executes", async ({ page }) => {
    const editor = await openEditorOnXss(page);
    // Write mode is the default: the read-only source canvas, no preview.
    await expect(editor.locator(".article-editor-canvas")).toBeVisible();
    await expect(editor.locator(".article-editor-preview")).toHaveCount(0);

    // Switch to Preview: the real pipeline renders the body.
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();

    // Every 2.7 vector is neutralized.
    await expect(article.locator("script")).toHaveCount(0);
    await expect(article.locator("iframe")).toHaveCount(0);
    await expect(article.locator("object")).toHaveCount(0);
    // The unsafe <img src="missing"> reference is rejected outright (no
    // supported image extension): the element is dropped entirely — no
    // element, no onerror handler, no request.
    await expect(article.locator('img[src="missing"]')).toHaveCount(0);
    // <svg> is forbidden outright (it can embed scripts and an empty <svg>
    // renders at a 300px default width), so none may survive.
    await expect(article.locator("svg")).toHaveCount(0);
    // No anchor carries a javascript: href (DOMPurify may drop it or keep a
    // neutralized one; the scheme must be gone either way).
    const hrefs: Array<string | null> = await article
      .locator("a")
      .evaluateAll((anchors) => anchors.map((a) => a.getAttribute("href")));
    for (const href of hrefs) {
      expect(href ?? "").not.toMatch(/^javascript:/i);
    }
    // No element in the preview carries an event handler.
    const onAttrs: string[] = await article.evaluate((root) => {
      const out: string[] = [];
      for (const el of Array.from(root.querySelectorAll("*"))) {
        for (const attr of Array.from(el.attributes)) {
          if (attr.name.toLowerCase().startsWith("on")) {
            out.push(`${el.tagName}:${attr.name}`);
          }
        }
      }
      return out;
    });
    expect(onAttrs).toEqual([]);

    // Give any (leaked) handler time to fire, then assert no execution.
    await page.waitForTimeout(250);
    expect(await xssTriggered(page)).toBe(false);
  });

  test("safe Markdown renders: headings, emphasis, lists, external + relative links, and image", async ({ page }) => {
    // Registered before the preview switch so the image request — fired
    // when the sanitized preview is inserted into the live DOM — is
    // observed; the local mock answers it (no live external contact).
    const extRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("example.com/i.png")) extRequests.push(req.url());
    });
    const editor = await openEditorOnXss(page);
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const article = editor.locator(".article-editor-preview .markdown-preview");
    await expect(article).toBeVisible();

    await expect(article.locator("h1").first()).toHaveText("Top heading");
    await expect(article.locator("strong")).toHaveText("bold");
    await expect(article.locator("em")).toHaveText("italic");
    await expect(article.locator("code").first()).toHaveText("code");
    await expect(article.locator("ul > li")).toHaveCount(2);

    // External link opens in a new tab with rel protection.
    const external = article.locator('a[href="https://example.com/safe"]');
    await expect(external).toHaveAttribute("target", "_blank");
    await expect(external).toHaveAttribute("rel", /noopener/);

    // Relative links stay SPA-routable: no new-tab attributes.
    const internal = article.locator("a[href='/home']");
    await expect(internal).not.toHaveAttribute("target");
    await expect(internal).not.toHaveAttribute("rel");

    // Safe external image survives sanitization with its URL unchanged, and
    // the browser actually requests it — exactly once, for the authored
    // URL — with the bytes decoded (the local mock's pixel, verified via
    // naturalWidth: a canvas readback would hit cross-origin tainting).
    const extImg = article.locator('img[src="https://example.com/i.png"]');
    await expect(extImg).toHaveCount(1);
    await expect(extImg).toHaveAttribute("src", "https://example.com/i.png");
    await waitForLoaded(extImg);
    await waitForDecoded(extImg);
    expect(extRequests).toEqual(["https://example.com/i.png"]);
  });

  test("toggling never mutates the source body or blob SHA; Back returns to the list", async ({ page }) => {
    const editor = await openEditorOnXss(page);
    const sourceBefore = await editor
      .locator(".article-editor-canvas")
      .inputValue();
    expect(sourceBefore).toContain("__xssTriggered");
    const shaBefore = await editor.locator(".article-editor-sha").textContent();

    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(editor.locator(".article-editor-preview")).toBeVisible();
    await editor.getByRole("button", { name: "Write", exact: true }).click();
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(sourceBefore);
    expect(await editor.locator(".article-editor-sha").textContent()).toBe(
      shaBefore,
    );

    // Back returns to the list (behavior unchanged).
    await editor.locator(".article-editor-back").click();
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expect(page.locator(".article-title").first()).toBeVisible();
  });

  test("preview layout has no horizontal overflow at 320/768/1024/1280 px, light and dark", async ({ page }) => {
    const editor = await openEditorOnXss(page);
    await editor.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = editor.locator(".article-editor-preview");
    await expect(preview).toBeVisible();

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (t) => document.documentElement.setAttribute("data-theme", t),
        theme,
      );
      for (const width of [320, 768, 1024, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        // The pane must not extend past the viewport...
        await expect
          .poll(async () => {
            const box = await preview.boundingBox();
            return box ? box.x + box.width : null;
          })
          .toBeLessThanOrEqual(width);
        // ...and must not scroll horizontally inside itself (e.g. a wide
        // code block).
        const { scrollWidth, clientWidth } = await preview.evaluate((el) => ({
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }));
        expect(
          scrollWidth,
          `${theme}@${width}px: preview scrolls horizontally`,
        ).toBeLessThanOrEqual(clientWidth);
      }
    }
  });
});
