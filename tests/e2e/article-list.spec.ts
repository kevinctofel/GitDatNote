import { expect, test, type Page } from "@playwright/test";

/**
 * Article list E2E (design-gitdatnote-ui task 3.1) against the real Vite dev
 * server with the backend routes answered by deterministic local fixtures —
 * no GitHub login, no live SecondBrain repository:
 *
 * - rows render with the design §5.2 fields (icon, title, description/excerpt,
 *   textual Draft/Published badge, front-matter date);
 * - sorting defaults to newest Article date and the control switches honestly;
 * - the per-row ⋯ affordance is clearly unavailable in 3.1, with an
 *   accessible explanation (its actions land in task 3.3);
 * - switching repositories replaces the list;
 * - no horizontal overflow at 320/768/1024/1280 px on the Articles screen;
 * - signed out, the app makes no repository content requests.
 */

const OWNER = "octo";
const BLOG = "blog";
const JOURNAL = "journal";

/** Fixture content roots: file name -> markdown (content root is the repo root). */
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

const JOURNAL_FILES: Record<string, string> = {
  "one.md": `---
title: "Journal One"
date: 2026-03-01
draft: true
---
Journal one body.
`,
};

/**
 * Answer the backend routes with deterministic fixtures for a connected
 * session. The session and repository list are the real server's exact
 * contracts; the content root serves the fixture files.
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
        { owner: OWNER, name: JOURNAL, contentRoot: "", canRead: true, canWrite: true, private: false },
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
          children: Object.keys(BLOG_FILES).map((name) => ({
            name,
            type: "file",
            sha: "sha-x",
            size: BLOG_FILES[name].length,
          })),
        }),
      });
    }
    const content = BLOG_FILES[path];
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
  await page.route(new RegExp(`/api/repos/${OWNER}/${JOURNAL}/content\\?path=`), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    if (path === "") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "directory",
          path: "",
          children: Object.keys(JOURNAL_FILES).map((name) => ({
            name,
            type: "file",
            sha: "sha-x",
            size: JOURNAL_FILES[name].length,
          })),
        }),
      });
    }
    const content = JOURNAL_FILES[path];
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
  // Wait for a real row: skeleton rows share the .article-row class, so a
  // .article-row wait can pass while the list is still loading and the next
  // assertion can read an empty list. The first title only exists once real
  // rows have rendered (all rows commit together in one render).
  await expect(page.locator(".article-title").first()).toBeVisible();
}

function rowTitles(page: Page) {
  return page.locator(".article-row .article-title").allTextContents();
}

test.describe("article list", () => {
  test("rows carry the design §5.2 fields: icon, title, description/excerpt, badge, date", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);

    const alpha = page.locator(".article-row", { hasText: "Alpha: First Post" });
    await expect(alpha).toBeVisible();
    // Front-matter title; the explicit description (not the excerpt).
    await expect(alpha.locator(".article-title")).toHaveText("Alpha: First Post");
    await expect(alpha.locator(".article-desc")).toHaveText(
      "The very first article.",
    );
    await expect(alpha.locator(".article-desc")).not.toContainText(
      "Alpha body text for excerpt.",
    );
    // Textual Draft badge and a front-matter date.
    await expect(alpha.locator(".article-badge-draft")).toHaveText("Draft");
    await expect(alpha.locator(".article-date")).toContainText("2026");
    // Small article icon.
    await expect(alpha.locator(".article-icon svg")).toBeVisible();

    const beta = page.locator(".article-row", { hasText: "Beta: Second Post" });
    await expect(beta).toBeVisible();
    // No description -> safe plain-text excerpt: no markdown, no URL, no image.
    const betaDesc = await beta.locator(".article-desc").textContent();
    expect(betaDesc).toContain("bold");
    expect(betaDesc).toContain("link");
    expect(betaDesc).not.toContain("**");
    expect(betaDesc).not.toContain("](https://");
    expect(betaDesc).not.toContain("i.png");
    await expect(beta.locator(".article-badge-published")).toHaveText("Published");

    const gamma = page.locator(".article-row", { hasText: "Gamma: No Date" });
    // Missing front-matter date is shown honestly.
    await expect(gamma.locator(".article-date")).toHaveText("No date");
  });

  test("sorting defaults to newest Article date and the control switches to oldest", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);

    // Newest first; the undated article sorts last. Poll: the snapshot read
    // must not race a still-settling list (all rows commit together).
    await expect.poll(async () => rowTitles(page)).toEqual([
      "Beta: Second Post",
      "Alpha: First Post",
      "Gamma: No Date",
    ]);

    await page.locator(".article-sort select").selectOption("oldest");
    await expect(page.locator(".article-row").first().locator(".article-title")).toHaveText(
      "Alpha: First Post",
    );
    await expect.poll(async () => rowTitles(page)).toEqual([
      "Alpha: First Post",
      "Beta: Second Post",
      "Gamma: No Date",
    ]);
  });

  test("the per-row ⋯ affordance is retained as structure but clearly unavailable in 3.1", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);

    const toggle = page.locator(".article-menu-toggle").first();
    // The affordance stays in its row slot, but is clearly unavailable in
    // 3.1 (its actions land in 3.3): disabled, with an accessible
    // explanation — not a dead control.
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeDisabled();
    await expect(toggle).toHaveAttribute("aria-label", /unavailable/i);
    const noteId = await toggle.getAttribute("aria-describedby");
    expect(noteId).not.toBeNull();
    await expect(page.locator(".article-menu-note").first()).toHaveText(
      /not available yet/i,
    );
    // No menu can open: there are no wired actions in 3.1.
    await expect(page.locator(".article-menu")).toHaveCount(0);
  });

  test("switching repositories replaces the article list", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);
    await expect.poll(async () => rowTitles(page)).toHaveLength(3);

    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${JOURNAL}`);
    const first = page.locator(".article-row").first();
    await expect(first.locator(".article-title")).toHaveText("Journal One");
    await expect.poll(async () => rowTitles(page)).toEqual(["Journal One"]);
  });

  test("no horizontal overflow on the Articles screen at 320/768/1024/1280 px", async ({ page }) => {
    for (const width of [320, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await routeConnectedFixtures(page);
      await page.goto("/");
      await expect(page.locator(".app-shell")).toBeVisible();
      // The session and repository list load asynchronously: wait for the
      // navigation area to settle before branching on it (desktop renders
      // the sidebar select; tablet/mobile render the menu trigger). A raw
      // count() here would otherwise race the load and take the wrong
      // branch, then wait forever for a control that does not exist.
      await expect
        .poll(async () => {
          return (
            (await page.locator("select#repository-select-sidebar").count()) +
            (await page.locator("button[aria-label='Open menu']").count())
          );
        })
        .toBeGreaterThan(0);
      // The navigation and the repository selector share the shell layout:
      // desktop has a persistent sidebar, tablet/mobile put both in the
      // drawer — which closes after navigating, so on narrow widths the
      // repository is selected inside the drawer before navigating.
      const sidebarSelect = page.locator("select#repository-select-sidebar");
      if (await sidebarSelect.count()) {
        await sidebarSelect.selectOption(`${OWNER}/${BLOG}`);
        await page
          .locator(".shell-sidebar button", { hasText: "Articles" })
          .first()
          .click();
      } else {
        await page.locator("button[aria-label='Open menu']").click();
        await page
          .locator("select#repository-select-drawer")
          .selectOption(`${OWNER}/${BLOG}`);
        await page.locator(".shell-drawer button", { hasText: "Articles" }).click();
      }
      await expect(page.locator("main h1")).toHaveText("Articles");
      await expect(page.locator(".article-row").first()).toBeVisible();
      await expect
        .poll(async () => page.evaluate(() => document.body.scrollWidth))
        .toBeLessThanOrEqual(width);
    }
  });

  test("signed out, the app makes no repository content requests", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.route(/\/api\/session$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ connected: false }),
      }),
    );
    const contentRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/repos/")) {
        contentRequests.push(new URL(request.url()).pathname);
      }
    });
    await page.goto("/");
    await expect(page.locator("main h1")).toHaveText("Not connected to GitHub");
    expect(await page.locator(".article-row").count()).toBe(0);
    expect(contentRequests).toEqual([]);
  });
});
