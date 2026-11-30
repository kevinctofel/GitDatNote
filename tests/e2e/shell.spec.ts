import { expect, test } from "@playwright/test";

/**
 * Application shell E2E (design-gitdatnote-ui task 2.1): the desktop
 * sidebar, the tablet icon rail with hover/keyboard labels, the mobile
 * top bar, drawer keyboard operation, the Settings hub, and appearance
 * changes — against a real server with no GitHub login.
 */

/** No horizontal overflow at the tested widths (design task 2.1). */
const VIEWPORTS = [320, 768, 1024, 1280];

test.describe("application shell", () => {
  test("no horizontal overflow at 320/768/1024/1280 px", async ({ page }) => {
    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      await expect(page.locator(".app-shell")).toBeVisible();
      await expect
        .poll(async () => page.evaluate(() => document.body.scrollWidth))
        .toBeLessThanOrEqual(width);
    }
  });

  test("desktop shows the branded 248px sidebar", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const sidebar = page.locator(".shell-sidebar");
    await expect(sidebar).toBeVisible();
    const width = await sidebar.evaluate((el) => el.getBoundingClientRect().width);
    expect(width).toBeCloseTo(248, 0);
    await expect(page.locator(".shell-brand .app-title")).toHaveText("GitDatNote");
    await expect(page.locator(".shell-sidebar .repo-area-idle")).toHaveText(
      "Repositories appear after you connect.",
    );
    for (const label of ["Articles", "Drafts", "Published", "Sites", "Settings", "Help"]) {
      await expect(page.locator(".shell-sidebar button", { hasText: label })).toBeVisible();
    }
  });

  test("repository area and selected-repository label are honest at desktop, tablet, and mobile widths", async ({ page }) => {
    // Desktop: the sidebar carries the repository area; without a
    // connection it honestly offers to connect, not a fake selector.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await expect(page.locator(".shell-sidebar .repo-area-idle")).toHaveText(
      "Repositories appear after you connect.",
    );

    // Tablet: the icon rail carries no repository label until the drawer
    // opens; the menu trigger reaches the full navigation and repo area.
    await page.setViewportSize({ width: 768, height: 800 });
    await expect(page.locator(".shell-rail")).toBeVisible();
    await expect(page.locator(".shell-topbar")).toHaveCount(0);
    await page.locator(".shell-menu-trigger").click();
    const drawer = page.locator(".shell-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".repo-area-idle")).toHaveText(
      "Repositories appear after you connect.",
    );
    await drawer.locator(".shell-drawer-close").click();

    // Mobile: the top bar shows the honest not-connected repository label.
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(page.locator(".shell-topbar-repo .selected-repo")).toHaveText(
      "Not connected",
    );

    // No horizontal overflow at any of these widths.
    for (const width of [1280, 768, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await expect
        .poll(async () => page.evaluate(() => document.body.scrollWidth))
        .toBeLessThanOrEqual(width);
    }
  });

  test("desktop navigation shows honest placeholders with an accessible active state", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const articles = page.locator(".shell-sidebar button", { hasText: "Articles" });
    await articles.click();
    await expect(articles).toHaveAttribute("aria-current", "page");
    await expect(page.locator("main h1")).toHaveText("Articles");
    // No fabricated counts in the main content.
    const mainText = await page.locator("main").innerText();
    expect(mainText).not.toMatch(/\d+\s*(articles|drafts)/i);
    // Help links to the README.
    await page.locator(".shell-sidebar button", { hasText: "Help" }).click();
    await expect(
      page.locator("main a[href='https://github.com/kevinctofel/GitDatNote']"),
    ).toBeVisible();
  });

  test("settings hub is reachable from the shell and the appearance theme applies", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    const settings = page.locator(".shell-sidebar .settings-entry");
    await expect(settings).toBeVisible();
    await settings.click();
    await expect(page.locator("#settings-hub")).toBeVisible();
    const appearance = page.locator("#settings-hub button", { hasText: "Appearance" });
    await appearance.click();
    await expect(page.locator("#settings-hub")).toContainText("Light");
    // Selecting Dark applies the dark theme through the existing hook.
    const darkButton = page
      .locator("#settings-hub button", { hasText: "Dark" })
      .first();
    await darkButton.click();
    await expect
      .poll(async () =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("dark");
    await expect
      .poll(async () =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(23, 22, 27)");
    // Back returns to the app; the theme persists across the transition.
    await page.locator(".settings-back").click();
    await expect
      .poll(async () =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("dark");
    // Reset for other tests.
    await settings.click();
    const lightButton = page
      .locator("#settings-hub button", { hasText: "Light" })
      .first();
    await lightButton.click();
    await expect
      .poll(async () =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("light");
  });

  test("tablet shows the icon rail with hover labels and a drawer", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await page.goto("/");
    const rail = page.locator(".shell-rail");
    await expect(rail).toBeVisible();
    await expect(page.locator(".shell-sidebar")).toHaveCount(0);
    // Rail items carry accessible names.
    for (const label of ["Articles", "Published", "Help"]) {
      await expect(rail.locator(`button[aria-label="${label}"]`)).toBeVisible();
    }
    // The label is revealed on hover.
    const articlesItem = rail.locator('button[aria-label="Articles"]');
    await articlesItem.hover();
    await expect(articlesItem.locator(".shell-rail-tooltip")).toHaveCSS("opacity", "1");
    // The menu trigger opens the full drawer.
    const menu = page.locator("button[aria-label='Open menu']");
    await menu.click();
    const drawer = page.locator(".shell-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("role", "dialog");
    // Navigate from the drawer; it closes after selection.
    await drawer.locator("button", { hasText: "Published" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator("main h1")).toHaveText("Published");
  });

  test("tablet drawer keyboard operation: focus in, Escape back to trigger", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await page.goto("/");
    const menu = page.locator("button[aria-label='Open menu']");
    await menu.focus();
    await menu.click();
    const drawer = page.locator(".shell-drawer");
    await expect(drawer).toBeVisible();
    // Opening moves focus to the drawer's close control.
    await expect(drawer.locator(".shell-drawer-close")).toBeFocused();
    // Escape closes the drawer and returns focus to the menu trigger.
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(menu).toBeFocused();
  });

  test("tablet drawer traps Tab within the drawer", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await page.goto("/");
    await page.locator("button[aria-label='Open menu']").click();
    const drawer = page.locator(".shell-drawer");
    // From the last focusable in the drawer, Tab wraps to the first.
    const last = drawer.locator(".shell-nav button").last();
    await last.focus();
    await page.keyboard.press("Tab");
    const focusedText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    expect(focusedText).not.toContain("Open menu"); // stayed inside the drawer
    // Shift+Tab from the first wraps to the last.
    const first = drawer.locator(".shell-drawer-close");
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(last).toBeFocused();
  });

  test("mobile shows the compact top bar and a full-height drawer", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto("/");
    const topbar = page.locator(".shell-topbar");
    await expect(topbar).toBeVisible();
    await expect(topbar.locator(".app-title")).toHaveText("GitDatNote");
    await expect(topbar.locator(".shell-topbar-repo")).toBeVisible();
    const menu = topbar.locator("button[aria-label='Open menu']");
    await menu.click();
    const drawer = page.locator(".shell-drawer");
    await expect(drawer).toBeVisible();
    // Full-height drawer: spans the viewport height.
    const box = await drawer.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeCloseTo(700, 0);
    // Full labels are available (not icon rail items).
    await expect(drawer.locator("button", { hasText: "Articles" })).toBeVisible();
    // Close via the drawer close control; focus returns to the menu button.
    await drawer.locator(".shell-drawer-close").click();
    await expect(drawer).toHaveCount(0);
    await expect(menu).toBeFocused();
  });

  test("light and dark themes render through the shell", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.goto("/");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(async () =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(23, 22, 27)");
    await page.emulateMedia({ colorScheme: "light" });
    await expect
      .poll(async () =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(247, 246, 250)");
  });
});
