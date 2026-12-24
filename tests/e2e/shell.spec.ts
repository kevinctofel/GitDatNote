import { expect, test, type Page } from "@playwright/test";

/**
 * Application shell E2E (design-gitdatnote-ui task 2.1): the desktop
 * sidebar, the tablet icon rail with hover/keyboard labels, the mobile
 * top bar, drawer keyboard operation, the Settings hub, and appearance
 * changes — against a real server with no GitHub login. The signed-out
 * tests answer the session probe with the real server's exact signed-out
 * contract (200 `{ connected: false }`), so they are deterministic whether
 * or not the local API server is running.
 */

/** No horizontal overflow at the tested widths (design task 2.1). */
const VIEWPORTS = [320, 768, 1024, 1280];

/**
 * Route `GET /api/session` to the real server's signed-out answer (200
 * `{ connected: false }`) so signed-out shell tests never depend on the
 * local API server process.
 */
async function routeSignedOutSession(page: Page): Promise<void> {
  await page.route(/\/api\/session/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ connected: false }),
    }),
  );
}

/**
 * Task 7.3 v1 review (item 3): the task 7.2 fixture-isolation pattern for
 * the signed-out shell — a single awaited catch-all API handler dispatched
 * by exact pathname and method. The signed-out shell may only probe
 * GET /api/session (answered with the real server's exact signed-out
 * contract); every other /api/ request is recorded and blocked, so no
 * unexpected request or mutation can escape detection. It is registered
 * as the ONLY /api/ route in the test, and these specs register no
 * beforeEach fixtures, so Playwright route-handler registration order is
 * not a factor.
 */
async function routeSignedOutIsolation(
  page: Page,
): Promise<{ unexpected: string[]; mutations: string[] }> {
  const log = { unexpected: [] as string[], mutations: [] as string[] };
  await page.route(/\/api\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = `${request.method()} ${url.pathname}${url.search}`;
    if (request.method() !== "GET" && request.method() !== "HEAD") {
      log.mutations.push(key);
      await route.abort("blockedbyclient");
      return;
    }
    if (url.pathname === "/api/session") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ connected: false }),
      });
      return;
    }
    log.unexpected.push(key);
    await route.abort("blockedbyclient");
  });
  return log;
}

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

  test("desktop shows the branded 248px sidebar with the minimal signed-out navigation", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSignedOutSession(page);
    await page.goto("/");
    const sidebar = page.locator(".shell-sidebar");
    await expect(sidebar).toBeVisible();
    const width = await sidebar.evaluate((el) => el.getBoundingClientRect().width);
    expect(width).toBeCloseTo(248, 0);
    await expect(page.locator(".shell-brand .app-title")).toHaveText("GitDatNote");
    await expect(page.locator(".shell-sidebar .repo-area-idle")).toHaveText(
      "Repositories appear after you connect.",
    );
    // Minimal signed-out navigation: Connect GitHub plus the useful
    // secondary entries.
    for (const label of ["Connect GitHub", "Settings", "Help"]) {
      await expect(page.locator(".shell-sidebar button", { hasText: label })).toBeVisible();
    }
    // No privileged screens or controls are reachable while signed out.
    for (const label of ["Articles", "Drafts", "Published", "Sites"]) {
      expect(await sidebar.locator("button", { hasText: label }).count()).toBe(0);
    }
  });

  test("repository area and selected-repository label are honest at desktop, tablet, and mobile widths", async ({ page }) => {
    // Desktop: the sidebar carries the repository area; without a
    // connection it honestly offers to connect, not a fake selector.
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSignedOutSession(page);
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

  test("the signed-out shell's Connect GitHub is keyboard reachable and starts one top-level OAuth navigation", async ({ page, context }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Intercept the top-level OAuth navigation so the test never performs a
    // real GitHub sign-in (deterministic local fixture only).
    await context.route("**/api/auth/github/start", (route) => {
      void route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><head><title>GitHub sign-in</title></head><body>GitHub sign-in flow (intercepted; no real sign-in).</body></html>",
      });
    });
    await routeSignedOutSession(page);
    await page.goto("/");
    const connect = page.locator(".shell-sidebar .shell-connect-action");
    await expect(connect).toBeVisible();
    // Keyboard accessible: the native button takes focus.
    await connect.focus();
    await expect(connect).toBeFocused();
    await connect.click();
    await expect(page).toHaveURL("http://localhost:5173/api/auth/github/start");
    await expect(page.locator("body")).toContainText("intercepted; no real sign-in");
  });

  test("Connect GitHub hover keeps the approved pairing with a non-color shadow lift", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSignedOutSession(page);
    await page.goto("/");
    const connect = page.locator(".shell-sidebar .shell-connect-action");
    await expect(connect).toBeVisible();

    // Resolve the live token values in the page and read the button's
    // actual computed fill, label, and shadow (palette-independent).
    const read = () =>
      connect.evaluate((el) => {
        const cs = getComputedStyle(el);
        const root = getComputedStyle(document.documentElement);
        return {
          box: cs.boxShadow,
          bg: cs.backgroundColor,
          color: cs.color,
          strong: root.getPropertyValue("--accent-strong").trim(),
          onStrong: root.getPropertyValue("--text-on-accent-strong").trim(),
        };
      });
    const hexToRgb = (hex: string) => {
      const m = /^#([0-9a-f]{6})$/i.exec(hex);
      if (m === null) throw new Error(`not a #RRGGBB hex: ${hex}`);
      return (
        `rgb(${parseInt(m[1].slice(0, 2), 16)}, ` +
        `${parseInt(m[1].slice(2, 4), 16)}, ${parseInt(m[1].slice(4, 6), 16)})`
      );
    };

    // Baseline (no hover): the approved pairing, no shadow.
    const before = await read();
    expect(before.box, "no shadow before hover").toBe("none");
    expect(before.bg, "base fill is --accent-strong").toBe(hexToRgb(before.strong));
    expect(before.color, "base label is --text-on-accent-strong").toBe(
      hexToRgb(before.onStrong),
    );

    // Real hover: the :hover rule applies (the shadow lift appears) and the
    // fill/label stay exactly the approved pairing — no color change.
    await connect.hover();
    await expect.poll(async () => (await read()).box).not.toBe("none");
    const after = await read();
    expect(after.box, "hover must add the --shadow-md lift").not.toBe("none");
    expect(after.bg, "hover must keep the --accent-strong fill").toBe(hexToRgb(after.strong));
    expect(after.color, "hover must keep the --text-on-accent-strong label").toBe(
      hexToRgb(after.onStrong),
    );
  });

  test("signed-out desktop navigation is minimal and Help stays reachable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSignedOutSession(page);
    await page.goto("/");
    // No privileged screens are reachable while signed out.
    for (const label of ["Articles", "Drafts", "Published", "Sites"]) {
      expect(await page.locator(".shell-sidebar button", { hasText: label }).count()).toBe(0);
    }
    // The main content is the honest not-connected state.
    await expect(page.locator("main h1")).toHaveText("Not connected to GitHub");
    // Help stays reachable and links to the README.
    await page.locator(".shell-sidebar button", { hasText: "Help" }).click();
    await expect(page.locator("main h1")).toHaveText("Help");
    await expect(
      page.locator("main a[href='https://github.com/kevinctofel/GitDatNote']"),
    ).toBeVisible();
  });

  test("a 401 session probe makes no repository or privileged content requests", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // The 401 signed-out signal: the client maps a 401 session probe to
    // the disconnected state (the real server answers 200
    // `{ connected: false }`; both are honest not-connected states).
    await page.route(/\/api\/session/, (route) =>
      route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          code: "UNAUTHORIZED",
          message: "Not signed in to GitHub.",
          retryable: false,
          status: 401,
        }),
      }),
    );
    const apiPaths: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/")) {
        apiPaths.push(new URL(request.url()).pathname);
      }
    });
    await page.goto("/");
    await expect(page.locator("main h1")).toHaveText("Not connected to GitHub");
    // The session probe is the only API traffic: no repository list or
    // repository content request for a 401 session.
    expect(apiPaths.some((p) => p === "/api/session")).toBe(true);
    expect(apiPaths.filter((p) => p !== "/api/session")).toEqual([]);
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
    await routeSignedOutSession(page);
    await page.goto("/");
    const rail = page.locator(".shell-rail");
    await expect(rail).toBeVisible();
    await expect(page.locator(".shell-sidebar")).toHaveCount(0);
    // Signed-out rail: only the useful secondary entries remain.
    for (const label of ["Settings", "Help"]) {
      await expect(rail.locator(`button[aria-label="${label}"]`)).toBeVisible();
    }
    for (const label of ["Articles", "Drafts", "Published", "Sites"]) {
      expect(await rail.locator(`button[aria-label="${label}"]`).count()).toBe(0);
    }
    // The menu trigger opens the full drawer.
    const menu = page.locator("button[aria-label='Open menu']");
    await menu.click();
    const drawer = page.locator(".shell-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute("role", "dialog");
    // Signed-out drawer: Connect GitHub plus the useful secondary entries.
    for (const label of ["Connect GitHub", "Settings", "Help"]) {
      await expect(drawer.locator("button", { hasText: label })).toBeVisible();
    }
    expect(await drawer.locator("button", { hasText: "Articles" }).count()).toBe(0);
    // Navigate from the drawer; it closes after selection and focus lands
    // on the main content landmark (a sensible visible location).
    await drawer.locator("button", { hasText: "Help" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page.locator("main")).toBeFocused();
    await expect(page.locator("main h1")).toHaveText("Help");
  });

  test("the active-state accent cue keeps 3:1 non-text contrast in light, dark, and lavender-dark (task 2.4)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSignedOutSession(page);
    await page.goto("/");
    // Put the Help entry into its active (aria-current) state.
    await page.locator(".shell-sidebar button", { hasText: "Help" }).click();
    await expect(
      page.locator(".shell-sidebar .shell-nav-item[aria-current='page']"),
    ).toBeVisible();

    const hexToRgb = (hex: string) => {
      const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
      if (m === null) throw new Error(`not a #RRGGBB hex: ${hex}`);
      return (
        `rgb(${parseInt(m[1].slice(0, 2), 16)}, ` +
        `${parseInt(m[1].slice(2, 4), 16)}, ` +
        `${parseInt(m[1].slice(4, 6), 16)})`
      );
    };
    const read = () =>
      page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const shell = getComputedStyle(document.querySelector(".app-shell")!);
        const item = getComputedStyle(
          document.querySelector(".shell-nav-item[aria-current='page']")!,
        );
        return {
          cue: shell.getPropertyValue("--shell-active-cue").trim(),
          accentStrong: root.getPropertyValue("--accent-strong").trim(),
          accent: root.getPropertyValue("--accent").trim(),
          textPrimary: root.getPropertyValue("--text-primary").trim(),
          bar: item.boxShadow,
        };
      });
    const expectBarToUse = async (value: string) => {
      const r = await read();
      expect(r.cue, "resolved --shell-active-cue").toBe(value);
      expect(
        r.bar,
        "inset bar color comes from --shell-active-cue",
      ).toContain(hexToRgb(value));
    };

    // Light: the cue is --accent-strong (4.09–4.52:1 on the light tints).
    await expectBarToUse((await read()).accentStrong);
    // Dark (non-lavender palette): the cue switches to the raw --accent
    // (3.06–3.76:1 on the dark tints; --accent-strong would only reach
    // 2.37–2.61:1 there).
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.palette = "ocean";
    });
    await expectBarToUse((await read()).accent);
    // Lavender dark: scoped exception to --text-primary (12.1:1; the
    // accent itself only reaches 2.89:1 on that tint).
    await page.evaluate(() => {
      document.documentElement.dataset.palette = "lavender";
    });
    await expectBarToUse((await read()).textPrimary);
    // Reset for other tests.
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
      delete document.documentElement.dataset.palette;
    });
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
    await routeSignedOutSession(page);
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
    // Full labels are available (not icon rail items); signed-out drawer
    // shows Connect GitHub plus the useful secondary entries.
    for (const label of ["Connect GitHub", "Settings", "Help"]) {
      await expect(drawer.locator("button", { hasText: label })).toBeVisible();
    }
    expect(await drawer.locator("button", { hasText: "Articles" }).count()).toBe(0);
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

  test("theme and accent selections persist across a browser reload with matching selected states (task 7.3)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Appearance is browser-local: prove the persistence contract needs
    // no backend (the spec's "No new persistence backend" requirement)
    // with the task 7.2 fixture-isolation pattern — the awaited
    // catch-all below serves only the signed-out session probe and
    // records and blocks every other /api/ request.
    const apiLog = await routeSignedOutIsolation(page);
    await page.goto("/");
    await page.locator(".shell-sidebar .settings-entry").click();
    await expect(page.locator("#settings-hub")).toBeVisible();
    await page
      .locator("#settings-hub button", { hasText: "Appearance" })
      .click();

    const darkCard = page.locator(".theme-choice", { hasText: "Dark" });
    const sageSwatch = page.locator(".accent-grid .swatch", {
      hasText: "Sage",
    });

    // Immediate application: the root attributes, pressed states, and
    // Current markers all agree with the selection.
    await darkCard.click();
    await sageSwatch.click();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("dark");
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.palette),
      )
      .toBe("sage");
    await expect(darkCard).toHaveAttribute("aria-pressed", "true");
    await expect(sageSwatch).toHaveAttribute("aria-pressed", "true");
    await expect(darkCard.locator(".choice-current")).toHaveText("Current");
    await expect(
      sageSwatch.locator(".choice-current"),
    ).toHaveText("Current");
    // The persisted preference is the documented versioned local key.
    await expect
      .poll(async () => {
        const raw = await page.evaluate(() =>
          window.localStorage.getItem("gitdatnote.appearance.v1"),
        );
        return raw === null ? null : JSON.parse(raw);
      })
      .toEqual({ mode: "dark", palette: "sage" });

    // A real browser reload keeps both selections: tokens, selected
    // states, and the storage contract all survive.
    await page.reload();
    await page.locator(".shell-sidebar .settings-entry").click();
    await page
      .locator("#settings-hub button", { hasText: "Appearance" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("dark");
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.palette),
      )
      .toBe("sage");
    await expect(darkCard).toHaveAttribute("aria-pressed", "true");
    await expect(sageSwatch).toHaveAttribute("aria-pressed", "true");
    await expect(darkCard.locator(".choice-current")).toHaveText("Current");
    await expect(
      sageSwatch.locator(".choice-current"),
    ).toHaveText("Current");
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(23, 22, 27)");

    // Appearance changes never touch the backend: the only served API
    // request is the signed-out session probe. The blocking catch-all
    // recorded nothing — no unexpected API request, no mutation.
    expect(apiLog.unexpected, "no unexpected API requests").toEqual([]);
    expect(apiLog.mutations, "no mutations").toEqual([]);
  });

  test("System mode follows the OS appearance live while explicit modes override it (task 7.3)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Task 7.3 v1 review (item 3): the same awaited catch-all isolation —
    // this flow must not touch any API beyond the signed-out probe.
    const apiLog = await routeSignedOutIsolation(page);
    await page.goto("/");
    // Default state: System with no stored data. With the OS reporting
    // dark, the app renders dark tokens without any explicit selection.
    await page.emulateMedia({ colorScheme: "dark" });
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(23, 22, 27)");
    // The System contract: no data-theme attribute, so the OS media
    // query rule applies.
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.hasAttribute("data-theme"),
        ),
      )
      .toBe(false);

    // Explicit Light overrides the OS: the attribute returns and the
    // app stays light while the OS reports dark.
    await page.locator(".shell-sidebar .settings-entry").click();
    await page
      .locator("#settings-hub button", { hasText: "Appearance" })
      .click();
    await page.locator(".theme-choice", { hasText: "Light" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.dataset.theme),
      )
      .toBe("light");
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(247, 246, 250)");

    // Returning to System removes the attribute again and follows the
    // current OS preference (dark here) without a reload.
    await page.locator(".theme-choice", { hasText: "System" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.hasAttribute("data-theme"),
        ),
      )
      .toBe(false);
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.body).backgroundColor),
      )
      .toBe("rgb(23, 22, 27)");

    // No unexpected API request and no mutation anywhere in the flow.
    expect(apiLog.unexpected, "no unexpected API requests").toEqual([]);
    expect(apiLog.mutations, "no mutations").toEqual([]);
  });
});
