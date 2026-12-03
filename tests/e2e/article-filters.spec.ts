import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Article filters and client-side search E2E (design-gitdatnote-ui task 3.2)
 * against the real Vite dev server with the backend routes answered by
 * deterministic local fixtures — no GitHub login, no live SecondBrain:
 *
 * - a focused desktop (1280px) walkthrough: the All / Drafts / Published
 *   tabs filter the already-loaded rows, the labeled search field combines
 *   with the filter, the no-match state shows the specified copy and both
 *   Clear actions restore the list, tabs support arrow-key operation, and
 *   the query renders as text only;
 * - a focused mobile (375px) walkthrough through the drawer navigation,
 *   with no horizontal overflow from the new toolbar/search UI;
 * - changing tabs, query, or sort makes no additional /api/repos content
 *   requests (the controls are purely client-side over loaded rows).
 */

const OWNER = "octo";
const BLOG = "blog";

/** Fixture content root: file name -> markdown (content root is the repo root). */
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
Beta body with **bold** and a [link](https://example.com/a) plus ![image](https://example.com/i.png) text.
`,
  "gamma.md": `---
title: "Gamma: No Date"
---
Gamma body without a front-matter date.
`,
};

function contentRouteHandler(files: Record<string, string>) {
  return async (route: Route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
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
  };
}

async function routeConnectedBlog(page: Page): Promise<void> {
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
  await page.route(
    new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`),
    contentRouteHandler(BLOG_FILES),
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
  // Wait for real rows (skeleton rows share the .article-row class).
  await expect(page.locator(".article-title").first()).toBeVisible();
}

function rowTitles(page: Page) {
  return page.locator(".article-row .article-title").allTextContents();
}

function searchInput(page: Page) {
  return page.locator("input[type='search']");
}

test.describe("article filters and search (task 3.2)", () => {
  test("desktop walkthrough: tabs, search, no-match + clear, keyboard, text-only query", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedBlog(page);
    await openArticlesAndSelectBlog(page);

    await expect.poll(async () => rowTitles(page)).toEqual([
      "Beta: Second Post",
      "Alpha: First Post",
      "Gamma: No Date",
    ]);

    // Tabs carry counts derived from the loaded rows (3 rows: 1 draft, 2 published).
    const allTab = page.getByRole("tab", { name: /All/ });
    const draftsTab = page.getByRole("tab", { name: /Drafts/ });
    const publishedTab = page.getByRole("tab", { name: /Published/ });
    await expect(allTab).toHaveText(/All\s*3/);
    await expect(draftsTab).toHaveText(/Drafts\s*1/);
    await expect(publishedTab).toHaveText(/Published\s*2/);
    await expect(allTab).toHaveAttribute("aria-selected", "true");

    // The Drafts tab filters the loaded rows client-side.
    await draftsTab.click();
    await expect(draftsTab).toHaveAttribute("aria-selected", "true");
    await expect.poll(async () => rowTitles(page)).toEqual(["Alpha: First Post"]);

    // Search combines with the filter: "GAMMA" matches no draft -> no-match state.
    const search = searchInput(page);
    await expect(search).toBeVisible();
    await expect(page.locator("label", { hasText: "Search" })).toBeVisible();
    await search.fill("GAMMA");
    await expect(page.locator(".article-no-match p")).toHaveText(
      "No articles match 'GAMMA'.",
    );
    await expect(page.locator(".article-row")).toHaveCount(0);

    // The Clear search action inside the no-match state restores the list.
    await page.locator(".article-no-match button", { hasText: "Clear search" }).click();
    await expect(searchInput(page)).toHaveValue("");
    await expect.poll(async () => rowTitles(page)).toEqual(["Alpha: First Post"]);

    // On All, the same query matches the published row.
    await allTab.click();
    await search.fill("GAMMA");
    await expect.poll(async () => rowTitles(page)).toEqual(["Gamma: No Date"]);

    // The header Clear button restores the full list.
    await page.locator(".article-search-clear").click();
    await expect.poll(async () => rowTitles(page)).toHaveLength(3);

    // Arrow-key operation moves focus and selection together.
    await allTab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(draftsTab).toHaveAttribute("aria-selected", "true");
    await expect.poll(async () => rowTitles(page)).toEqual(["Alpha: First Post"]);

    // The query renders as text only — a markup payload stays inert.
    await allTab.click();
    await search.fill("<img src=x onerror=alert(1)>");
    await expect(page.locator(".article-no-match p")).toHaveText(
      "No articles match '<img src=x onerror=alert(1)>'.",
    );
    // No element was created by the payload (the fixture rows have no <img> in the list).
    await expect(page.locator(".article-row img")).toHaveCount(0);
  });

  test("changing tabs, query, or sort makes no additional content requests", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const contentRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/repos/")) {
        contentRequests.push(new URL(request.url()).pathname + "?" + new URL(request.url()).search);
      }
    });
    await routeConnectedBlog(page);
    await openArticlesAndSelectBlog(page);
    await expect.poll(async () => rowTitles(page)).toHaveLength(3);
    // The initial load is complete: one root listing + one read per file.
    const baseline = contentRequests.slice();
    expect(baseline).toHaveLength(4);

    await page.getByRole("tab", { name: /Drafts/ }).click();
    await page.getByRole("tab", { name: /Published/ }).click();
    await searchInput(page).fill("post");
    await searchInput(page).fill("zzz");
    await page.locator(".article-search-clear").click();
    await page.locator(".article-sort select").selectOption("oldest");
    await page.getByRole("tab", { name: /All/ }).click();

    expect(contentRequests).toEqual(baseline);
  });

  test("mobile walkthrough at 375px: drawer navigation, tabs, search, no overflow", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await routeConnectedBlog(page);
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();
    // Narrow widths put navigation + repository select in the drawer.
    await page.locator("button[aria-label='Open menu']").click();
    await page
      .locator("select#repository-select-drawer")
      .selectOption(`${OWNER}/${BLOG}`);
    await page.locator(".shell-drawer button", { hasText: "Articles" }).click();
    await expect(page.locator("main h1")).toHaveText("Articles");
    await expect(page.locator(".article-row").first()).toBeVisible();
    await expect.poll(async () => rowTitles(page)).toHaveLength(3);

    // The tabs and the search field are reachable and work at mobile width.
    await page.getByRole("tab", { name: /Drafts/ }).click();
    await expect.poll(async () => rowTitles(page)).toEqual(["Alpha: First Post"]);
    await searchInput(page).fill("GAMMA");
    await expect(page.locator(".article-no-match p")).toHaveText(
      "No articles match 'GAMMA'.",
    );
    await page.locator(".article-no-match button", { hasText: "Clear search" }).click();
    await expect.poll(async () => rowTitles(page)).toEqual(["Alpha: First Post"]);

    // The new toolbar/search UI introduces no horizontal overflow at 375px.
    await expect
      .poll(async () => page.evaluate(() => document.body.scrollWidth))
      .toBeLessThanOrEqual(375);
  });
});
