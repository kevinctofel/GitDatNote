import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * Article row keyboard contract E2E (design-gitdatnote-ui task 3.5) against
 * the real Vite dev server with the backend routes answered by deterministic
 * local fixtures — no GitHub login, no live SecondBrain:
 *
 * - a keyboard-only desktop (1280px) walkthrough: Tab reaches each row's
 *   primary action and ⋯ menu in displayed order, ArrowDown/ArrowUp move
 *   focus between the four displayed rows and hold at both boundaries,
 *   Enter and Space open the article through the Task 3.3 read + SHA
 *   handoff, the ⋯ menu opens/activates/closes by keyboard and never
 *   steals row focus, "Back to articles" restores focus to the originating
 *   row, and the focused row shows a visible focus ring;
 * - a keyboard-only mobile (375px) walkthrough through the drawer: the
 *   same row actions and boundaries work and the editor handoff round-trips;
 * - no horizontal overflow at either width.
 *
 * Rows are operated with the keyboard only (no mouse events on rows or
 * menus); navigation into the app uses keyboard activation of the shell
 * controls.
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
Beta body text.
`,
  "gamma.md": `---
title: "Gamma: No Date"
---
Gamma body text.
`,
  "no-title.md": `---
---
No title body.
`,
};

// Displayed order: newest date first (beta 2026-02-10, alpha 2026-01-05),
// then no-date (gamma), then the titleless file.
const DISPLAYED = [
  "Beta: Second Post",
  "Alpha: First Post",
  "Gamma: No Date",
  "no-title",
];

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
            type: "file" as const,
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
      body: JSON.stringify({
        type: "file",
        path,
        content,
        sha: "sha-x",
        size: content.length,
      }),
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
  await page.route(
    new RegExp(`/api/repos/${OWNER}/${BLOG}/content\\?path=`),
    contentRouteHandler(BLOG_FILES),
  );
}

function activeAriaLabel(page: Page) {
  return page.evaluate(() =>
    document.activeElement?.getAttribute("aria-label") ?? null,
  );
}

function activeClassName(page: Page) {
  return page.evaluate(() => document.activeElement?.className ?? "");
}

async function expectFocusOnRowAction(page: Page, title: string): Promise<void> {
  await expect
    .poll(() => activeAriaLabel(page))
    .toBe(`Open ${title} in the editor`);
  await expect.poll(() => activeClassName(page)).toContain("article-row-action");
}

async function expectFocusOnEditorBack(page: Page): Promise<void> {
  await expect
    .poll(() => page.locator(".article-editor-back").evaluate((el) =>
      document.activeElement === el,
    ))
    .toBe(true);
}

/**
 * Press Tab until focus lands on a row action; returns how many Tabs it took
 * (the first row action from the previous focus position).
 */
async function tabToRowAction(page: Page, maxTabs = 30): Promise<number> {
  for (let i = 1; i <= maxTabs; i += 1) {
    await page.keyboard.press("Tab");
    const cls = await activeClassName(page);
    if (cls.includes("article-row-action")) return i;
  }
  throw new Error("Tab never reached a row action");
}

async function openEditorViaKeyboard(page: Page, key: "Enter" | "Space"): Promise<void> {
  await page.keyboard.press(key);
  await expect(page.locator(".article-editor")).toBeVisible();
}

async function focusRingIsVisible(page: Page): Promise<void> {
  const ring = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement!);
    return {
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      boxShadow: style.boxShadow,
    };
  });
  expect(
    ring.outlineStyle !== "none" &&
      ring.outlineWidth !== "0px" ||
      ring.boxShadow !== "none",
  ).toBe(true);
}

async function noHorizontalOverflow(page: Page, width: number): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(width);
}

test.describe("article row keyboard contract (task 3.5)", () => {
  test("desktop 1280px: keyboard-only rows, arrows, boundaries, menu, editor, focus return", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedBlog(page);
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();

    // Keyboard into the Articles screen: focus the nav button, Enter.
    const articlesNav = page.locator(".shell-sidebar button", { hasText: "Articles" });
    await articlesNav.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("main h1")).toHaveText("Articles");

    // Keyboard into the repository: focus the select, ArrowDown picks the
    // single option (the placeholder is disabled).
    const select = page.locator("select#repository-select-sidebar");
    await select.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator(".article-row-action").first()).toBeVisible();
    await expect
      .poll(() => page.locator(".article-row-action").count())
      .toBe(4);

    // Tab from the select reaches the FIRST row's action in displayed order
    // (the sort control, filter tabs, and search field come first).
    const tabsToFirstRow = await tabToRowAction(page);
    await expectFocusOnRowAction(page, DISPLAYED[0]);
    expect(tabsToFirstRow).toBeGreaterThan(0);

    // ArrowDown walks the displayed rows in order.
    for (let i = 1; i < DISPLAYED.length; i += 1) {
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await page.keyboard.press("ArrowDown");
      await expectFocusOnRowAction(page, DISPLAYED[i]);
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    }

    // Last row boundary: focus holds, no wrap to the first row.
    await page.keyboard.press("ArrowDown");
    await expectFocusOnRowAction(page, DISPLAYED[DISPLAYED.length - 1]);

    // ArrowUp walks back to the first row.
    for (let i = DISPLAYED.length - 2; i >= 0; i -= 1) {
      await page.keyboard.press("ArrowUp");
      await expectFocusOnRowAction(page, DISPLAYED[i]);
    }

    // First row boundary: focus holds, no wrap to the last row.
    await page.keyboard.press("ArrowUp");
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // The focused row shows a visible focus ring.
    await focusRingIsVisible(page);

    // Space on the primary action opens the article (native button behavior)
    // and places focus on the Back control.
    await openEditorViaKeyboard(page, "Space");
    const editor = page.locator(".article-editor");
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(
      /Beta body text\./,
    );
    await expect(editor.locator(".article-editor-sha")).toContainText("sha-x");
    await expectFocusOnEditorBack(page);

    // Enter on Back returns to the list and restores focus to the
    // originating row's action.
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // Enter on the primary action opens the article too.
    await openEditorViaKeyboard(page, "Enter");
    await expect(page.locator(".article-editor-canvas")).toHaveValue(
      /Beta body text\./,
    );
    await expect(page.locator(".article-editor-sha")).toContainText("sha-x");
    await expectFocusOnEditorBack(page);
    await page.keyboard.press("Enter"); // Back
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // The ⋯ menu is the NEXT Tab stop after the row's action — a separate
    // sibling control.
    await page.keyboard.press("Tab");
    const menuToggle = page.locator(".article-menu-toggle").first();
    await expect.poll(() => activeClassName(page)).toContain("article-menu-toggle");
    await expect
      .poll(() => menuToggle.evaluate((el) => document.activeElement === el))
      .toBe(true);

    // Enter opens the menu and focus lands on its (only) Edit item.
    await page.keyboard.press("Enter");
    const menuItem = page.locator(".article-menu-item").first();
    await expect(menuItem).toBeVisible();
    await expect
      .poll(() => menuItem.evaluate((el) => document.activeElement === el))
      .toBe(true);

    // Enter on the item opens the article through the same handoff.
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor")).toBeVisible();
    await expect(page.locator(".article-editor-canvas")).toHaveValue(
      /Beta body text\./,
    );
    await expect(page.locator(".article-editor-sha")).toContainText("sha-x");
    await expectFocusOnEditorBack(page);
    await page.keyboard.press("Enter"); // Back
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // Escape inside the menu closes it and returns focus to the toggle.
    await page.keyboard.press("Tab"); // to the ⋯ toggle
    await page.keyboard.press("Enter"); // open menu
    await expect(page.locator(".article-menu").first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".article-menu").first()).toHaveCount(0);
    await expect
      .poll(() => menuToggle.evaluate((el) => document.activeElement === el))
      .toBe(true);

    // The next Tab stop is the SECOND row's action: row i's menu never
    // stands between the rows' actions in a way that skips row i+1.
    await page.keyboard.press("Tab");
    await expectFocusOnRowAction(page, DISPLAYED[1]);

    // Arrow keys on the ⋯ toggle do nothing (menu closed, focus unmoved).
    await page.keyboard.press("Tab"); // second row's ⋯ toggle
    await expect.poll(() => activeClassName(page)).toContain("article-menu-toggle");
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(() => page.locator(".article-menu-toggle").nth(1).evaluate((el) =>
        document.activeElement === el,
      ))
      .toBe(true);
    await expect(page.locator(".article-menu")).toHaveCount(0);

    // No horizontal overflow at 1280px.
    await noHorizontalOverflow(page, 1280);
  });

  test("mobile 375px: keyboard-only drawer entry, rows, boundaries, editor round-trip", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await routeConnectedBlog(page);
    await page.goto("/");
    await expect(page.locator(".app-shell")).toBeVisible();

    // Keyboard into the drawer (narrow widths move nav into the drawer).
    const openMenu = page.locator("button[aria-label='Open menu']");
    await openMenu.focus();
    await page.keyboard.press("Enter");
    const drawerSelect = page.locator("select#repository-select-drawer");
    await expect(drawerSelect).toBeVisible();
    await drawerSelect.focus();
    await page.keyboard.press("ArrowDown");

    // Keyboard into Articles from the drawer.
    const drawerArticles = page.locator(".shell-drawer button", { hasText: "Articles" });
    await drawerArticles.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("main h1")).toHaveText("Articles");
    await expect
      .poll(() => page.locator(".article-row-action").count())
      .toBe(4);

    // Tab to the first row action (from wherever the drawer closed).
    await tabToRowAction(page);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // Arrow movement and boundaries over the displayed rows.
    for (let i = 1; i < DISPLAYED.length; i += 1) {
      await page.keyboard.press("ArrowDown");
      await expectFocusOnRowAction(page, DISPLAYED[i]);
    }
    await page.keyboard.press("ArrowDown"); // boundary: holds
    await expectFocusOnRowAction(page, DISPLAYED[DISPLAYED.length - 1]);
    for (let i = DISPLAYED.length - 2; i >= 0; i -= 1) {
      await page.keyboard.press("ArrowUp");
      await expectFocusOnRowAction(page, DISPLAYED[i]);
    }
    await page.keyboard.press("ArrowUp"); // boundary: holds
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // Enter opens the article; focus lands on Back; Enter returns focus to
    // the originating row.
    await openEditorViaKeyboard(page, "Enter");
    await expect(page.locator(".article-editor-canvas")).toHaveValue(
      /Beta body text\./,
    );
    await expect(page.locator(".article-editor-sha")).toContainText("sha-x");
    await expectFocusOnEditorBack(page);
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // The ⋯ menu works by keyboard at mobile width too.
    await page.keyboard.press("Tab");
    const menuToggle = page.locator(".article-menu-toggle").first();
    await expect
      .poll(() => menuToggle.evaluate((el) => document.activeElement === el))
      .toBe(true);
    await page.keyboard.press("Enter");
    const menuItem = page.locator(".article-menu-item").first();
    await expect
      .poll(() => menuItem.evaluate((el) => document.activeElement === el))
      .toBe(true);
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor")).toBeVisible();
    await expect(page.locator(".article-editor-canvas")).toHaveValue(
      /Beta body text\./,
    );
    await expectFocusOnEditorBack(page);
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expectFocusOnRowAction(page, DISPLAYED[0]);

    // No horizontal overflow at 375px.
    await noHorizontalOverflow(page, 375);
  });
});
