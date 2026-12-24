import { test, expect, type Page } from "@playwright/test";

/**
 * Task 7.2 — focused accessibility regression tests (design.md §9).
 *
 * Two confirmed defects from the pre-correction baseline audit are pinned
 * here:
 *
 * 1. §9.2 (visible focus): the global `:focus-visible` fallback in
 *    src/web/index.css hardcoded #0b5fff, bypassing the --focus-ring token
 *    contract for every element without a component-scoped rule (the list
 *    sort select, the row-actions kebab, the editor title input, the
 *    landing CTAs — 11 measured offenders). The fix routes the fallback
 *    through var(--focus-ring); these tests keyboard-Tab to two
 *    globally-ringed controls and assert the rendered ring is solid, 2px
 *    wide, offset 2px, and equals the resolved token — in the default
 *    palette and in Clay light mode (where the token contract requires
 *    --focus-ring to equal --accent-strong, the approved contrast
 *    exception).
 *
 * 2. §9.6 (status announcements): theme and accent changes were applied
 *    silently. AppearanceTab now announces every mode/accent change through
 *    an always-mounted polite status region; the announcement test drives
 *    the real Settings → Appearance UI and asserts both announcements.
 *
 * Three further §9 behaviors are verified with real keyboard input and
 * existing mocked fixtures (no new dependencies):
 *
 * 3. §9.7 (dialog focus trap): the Insert Image dialog contains real
 *    Tab/Shift+Tab presses (full cycle + both trap boundaries), dismisses
 *    on Escape, and restores focus to the opening toolbar button.
 * 4. §9.8 (reduced motion): the navigation rail tooltip — the app's only
 *    transition — reveals on keyboard focus and stops animating under
 *    `prefers-reduced-motion: reduce`, measured at the 640–1023 px
 *    viewport where the rail renders.
 *
 * Fixture hardening (review item 4): a single awaited catch-all route
 * handler dispatches every /api/ request by exact pathname and method.
 * Known endpoints are served from the mocked fixtures; anything else is
 * recorded and blocked. Every test asserts the unexpected-request and
 * content-mutation logs are empty, so a passing test proves the flow used
 * exactly the intended API surface and wrote nothing.
 *
 * Scope note: these tests verify semantic structure and DOM behavior
 * (focus containment, live-region text, attributes). They are not
 * screen-reader interoperability tests — see audit.md for the
 * structural-vs-assistive-technology distinction.
 *
 * The broader eleven-criterion audit and its evidence live in
 * openspec/changes/design-gitdatnote-ui/audit.md.
 */

const OWNER = "owner";
const REPO = "blog";
const CONTENT_ROOT = "src/posts";
const FRONT_MATTER = [
  "---",
  'title: "Alpha: First Post"',
  'description: "First post."',
  "date: 2024-01-01",
  "tags: [intro]",
  "---",
].join("\n");
const BODY = "# Alpha\n\nBody copy.\n";
const FILE_CONTENT = FRONT_MATTER + "\n" + BODY;

// Mock fixture CSRF token (same value as tests/e2e/responsive-pass.spec.ts);
// not a real credential — the browser specs never reach a real backend.
const CSRF_TOKEN =
  "***";

interface FixtureLog {
  /** GET/HEAD requests to /api/ paths the fixtures do not serve. */
  unexpected: string[];
  /** Non-GET/HEAD requests to /api/ — any content mutation would land here. */
  mutations: string[];
}

/**
 * Register the single awaited catch-all API handler for a test.
 *
 * Every request whose URL contains /api/ is dispatched here by exact
 * pathname and method:
 *   - GET /api/session                      → connected-session fixture
 *   - GET /api/repositories                 → repository-list fixture
 *   - GET /api/repos/owner/blog/content?path=… → directory/file/404 fixture
 *   - any other /api/ method                → recorded as a mutation, blocked
 *   - any other /api/ GET                   → recorded as unexpected, blocked
 *
 * The returned log lets each test assert that no unexpected request or
 * content mutation occurred (review item 4).
 */
async function routeFixtures(page: Page): Promise<FixtureLog> {
  const log: FixtureLog = { unexpected: [], mutations: [] };
  await page.route(/\/api\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const key = `${method} ${url.pathname}${url.search}`;

    if (method !== "GET" && method !== "HEAD") {
      // Nothing in these flows writes; a PUT/POST/PATCH/DELETE means the
      // test exercised an unexpected mutation path.
      log.mutations.push(key);
      await route.abort("blockedbyclient");
      return;
    }

    if (url.pathname === "/api/session") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          connected: true,
          user: { login: OWNER, name: "Owner" },
          csrfToken: CSRF_TOKEN,
        }),
      });
      return;
    }

    if (url.pathname === "/api/repositories") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            owner: OWNER,
            name: REPO,
            contentRoot: CONTENT_ROOT,
            canRead: true,
            canWrite: true,
            private: false,
          },
        ]),
      });
      return;
    }

    if (
      url.pathname === `/api/repos/${OWNER}/${REPO}/content` &&
      url.searchParams.has("path")
    ) {
      const path = url.searchParams.get("path") ?? "";
      if (path === "" || path === CONTENT_ROOT) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "directory",
            path: "",
            children: [
              {
                name: "alpha.md",
                type: "file",
                sha: "sha-x",
                size: FILE_CONTENT.length,
              },
            ],
          }),
        });
        return;
      }
      if (path === "alpha.md" || path === `${CONTENT_ROOT}/alpha.md`) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "file",
            path,
            content: FILE_CONTENT,
            sha: "sha-x",
            size: FILE_CONTENT.length,
          }),
        });
        return;
      }
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "FILE_NOT_FOUND", message: "Not found" },
        }),
      });
      return;
    }

    log.unexpected.push(key);
    await route.abort("blockedbyclient");
  });
  return log;
}

/** Assert the flow used exactly the intended API surface and wrote nothing. */
async function expectCleanFixtureLog(log: FixtureLog): Promise<void> {
  expect(log.unexpected, "no unexpected API requests").toEqual([]);
  expect(log.mutations, "no content mutations").toEqual([]);
}

/** Navigate to the Articles screen (sidebar layout at 1280 px). */
async function openArticles(page: Page) {
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
  await page
    .locator("select#repository-select-sidebar")
    .selectOption(`${OWNER}/${REPO}`);
  await expect(page.locator("main h1")).toHaveText("Articles");
  await expect(page.locator(".article-title").first()).toBeVisible();
}

/** Open the Alpha article's editor from the list (desktop layout). */
async function openEditor(page: Page) {
  const row = page.locator(".article-row", { hasText: "Alpha: First Post" });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  const editor = page.locator(".article-editor");
  await expect(editor).toBeVisible();
  return editor;
}

/** Press Tab until the active element matches `selector` (bounded). */
async function tabTo(page: Page, selector: string, maxPresses = 80): Promise<boolean> {
  for (let i = 0; i < maxPresses; i += 1) {
    await page.keyboard.press("Tab");
    const hit = await page.evaluate((sel) => {
      const el = document.activeElement;
      return el instanceof Element && el.matches(sel);
    }, selector);
    if (hit) return true;
  }
  return false;
}

/** Measure the focused element's ring against the resolved tokens. */
async function measureRing(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement)) throw new Error("no focused element");
    const cs = getComputedStyle(el);
    // Resolve any color format (hex or var()) through a probe element so the
    // comparison is format-independent.
    const normalize = (color: string): string => {
      const probe = document.createElement("div");
      probe.style.color = color;
      document.body.appendChild(probe);
      const out = getComputedStyle(probe).color;
      probe.remove();
      return out;
    };
    const readToken = (name: string): string =>
      normalize(
        getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
      );
    return {
      matchesFV: el.matches(":focus-visible"),
      outlineColor: cs.outlineColor,
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      outlineOffset: cs.outlineOffset,
      tokenColor: readToken("--focus-ring"),
      accentStrongColor: readToken("--accent-strong"),
    };
  });
}

test("global focus ring renders the --focus-ring token, not a hardcoded color (§9.2, task 7.2)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const log = await routeFixtures(page);
  await openArticles(page);

  // Two controls the baseline audit measured under the hardcoded fallback:
  // the list sort select and the row-actions kebab.
  for (const selector of [".article-sort select", ".article-menu-toggle"]) {
    expect(await tabTo(page, selector), `Tab reached ${selector}`).toBe(true);
    const ring = await measureRing(page);
    expect(ring.matchesFV, `${selector} matches :focus-visible`).toBe(true);
    expect(ring.outlineColor, `${selector} ring color = token`).toBe(ring.tokenColor);
    expect(ring.outlineStyle, `${selector} ring style is solid`).toBe("solid");
    expect(ring.outlineWidth).toBe("2px");
    expect(ring.outlineOffset).toBe("2px");
    expect(ring.outlineColor, `${selector} is not the legacy #0b5fff`).not.toBe(
      "rgb(11, 95, 255)",
    );
  }
  await expectCleanFixtureLog(log);
});

test("Clay light mode resolves the focus ring through --accent-strong (§9.2 exception, task 7.2)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  // Seed the stored appearance before any app script runs (same key and
  // shape the provider persists; the literal mirrors the editor-inspector
  // key convention in tests/e2e/responsive-pass.spec.ts).
  await page.addInitScript(() => {
    localStorage.setItem(
      "gitdatnote.appearance.v1",
      JSON.stringify({ mode: "light", palette: "clay" }),
    );
  });
  const log = await routeFixtures(page);
  await openArticles(page);

  // The test context is explicitly Clay light mode before measuring.
  expect(
    await page.evaluate(() => document.documentElement.getAttribute("data-theme")),
    "active theme is light",
  ).toBe("light");
  expect(
    await page.evaluate(() => document.documentElement.getAttribute("data-palette")),
    "active palette is Clay",
  ).toBe("clay");

  expect(await tabTo(page, ".article-sort select")).toBe(true);
  const ring = await measureRing(page);
  expect(ring.matchesFV).toBe(true);
  // The Clay light-mode exception: the resolved --focus-ring token must
  // equal --accent-strong (raw Clay measures 2.91:1, below the 3:1 floor;
  // --accent-strong #926C5D measures 4.31:1).
  expect(
    ring.tokenColor,
    "Clay light --focus-ring resolves to --accent-strong",
  ).toBe(ring.accentStrongColor);
  expect(ring.outlineColor, "Clay light ring = resolved token").toBe(ring.tokenColor);
  expect(ring.outlineStyle, "Clay light ring style is solid").toBe("solid");
  expect(ring.outlineWidth).toBe("2px");
  expect(ring.outlineOffset).toBe("2px");
  expect(ring.outlineColor).not.toBe("rgb(11, 95, 255)");
  await expectCleanFixtureLog(log);
});

test("theme and accent changes are announced politely (§9.6, task 7.2)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const log = await routeFixtures(page);
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Settings" }).click();

  // The polite status region is mounted (empty) before any change.
  const region = page.locator(".appearance [role='status']");
  await expect(region).toHaveText("");

  await page.locator(".theme-choice", { hasText: "Dark" }).click();
  await expect(region).toHaveText("Dark theme applied");
  await expect(
    page.locator(".theme-choice", { hasText: "Dark" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(
    await page.evaluate(() => document.documentElement.getAttribute("data-theme")),
  ).toBe("dark");

  await page.locator(".swatch", { hasText: "Clay" }).click();
  await expect(region).toHaveText("Clay accent applied");
  expect(
    await page.evaluate(() => document.documentElement.getAttribute("data-palette")),
  ).toBe("clay");
  await expectCleanFixtureLog(log);
});

test("Insert Image dialog traps focus, Escape dismisses, focus is restored (§9.7, task 7.2)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const log = await routeFixtures(page);
  await openArticles(page);
  const editor = await openEditor(page);

  const insertImage = editor.getByRole("button", { name: "Insert Image" });
  await expect(insertImage).toBeEnabled();
  await insertImage.click();

  const dialog = page.locator(".insert-image-dialog[role='dialog']");
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  // Opening moves focus into the dialog (the URL field per the component
  // contract), not left on the toolbar button.
  await expect(
    dialog.getByRole("textbox", { name: "Image URL" }),
  ).toBeFocused();

  // The trap's focusable set: same selector and filter the component uses
  // (buttons/inputs/textareas/selects/[tabindex], minus disabled and
  // tabindex="-1"; the four metadata inputs are disabled and excluded).
  const focusInfo = () =>
    page.evaluate(() => {
      const panel = document.querySelector(".insert-image-dialog");
      if (!(panel instanceof HTMLElement)) throw new Error("dialog panel missing");
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          "button, input, textarea, select, [tabindex]",
        ),
      ).filter(
        (el) =>
          !el.hasAttribute("disabled") && el.getAttribute("tabindex") !== "-1",
      );
      const active = document.activeElement;
      return {
        count: focusables.length,
        activeIndex:
          active instanceof HTMLElement ? focusables.indexOf(active) : -1,
        activeInside: active instanceof HTMLElement && panel.contains(active),
      };
    });

  const snap = await focusInfo();
  expect(snap.count, "dialog exposes a focusable set").toBeGreaterThanOrEqual(4);
  const urlIndex = snap.activeIndex;
  expect(urlIndex, "URL input is inside the focusable set").toBeGreaterThanOrEqual(0);

  // Full Tab cycle from the URL field: `count` presses visit every
  // focusable exactly once and return to the start. Focus must never
  // leave the dialog (the trap intervenes at the last focusable).
  const visited = new Set<number>();
  for (let press = 1; press <= snap.count; press += 1) {
    await page.keyboard.press("Tab");
    const s = await focusInfo();
    expect(s.activeInside, `focus stays inside the dialog (Tab ${press})`).toBe(true);
    expect(s.count, "focusable set is stable").toBe(snap.count);
    visited.add(s.activeIndex);
  }
  expect(visited.size, "every focusable is visited exactly once per cycle").toBe(
    snap.count,
  );
  expect((await focusInfo()).activeIndex, "cycle returns to the URL field").toBe(
    urlIndex,
  );

  // Both trap boundaries wrap instead of letting focus escape: Tab to the
  // last focusable, press Tab once (wraps to the first), Shift+Tab once
  // (wraps to the last).
  for (let press = 0; press < snap.count - 1 - urlIndex; press += 1) {
    await page.keyboard.press("Tab");
  }
  let s = await focusInfo();
  expect(s.activeIndex, "reached the last focusable").toBe(snap.count - 1);
  await page.keyboard.press("Tab");
  s = await focusInfo();
  expect(s.activeInside, "Tab at the last focusable stays inside").toBe(true);
  expect(s.activeIndex, "Tab at the last focusable wraps to the first").toBe(0);
  await page.keyboard.press("Shift+Tab");
  s = await focusInfo();
  expect(s.activeInside, "Shift+Tab at the first focusable stays inside").toBe(true);
  expect(s.activeIndex, "Shift+Tab at the first focusable wraps to the last").toBe(
    snap.count - 1,
  );

  // Escape dismisses the dialog and focus returns to the toolbar button
  // that opened it (the parent restores it after close).
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(insertImage, "focus restored to the opening toolbar button").toBeFocused();
  await expectCleanFixtureLog(log);
});

test("rail tooltip reveals on keyboard focus and stops animating under reduced motion (§9.8, task 7.2)", async ({
  page,
}) => {
  // The icon rail is the 640–1023 px tablet layout (shell-layout.ts), so
  // the viewport must sit inside that band for the tooltip to exist.
  await page.setViewportSize({ width: 800, height: 800 });
  const log = await routeFixtures(page);
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".shell-rail")).toBeVisible();

  const tooltipState = () =>
    page.evaluate(() => {
      const tip = document.activeElement?.querySelector(".shell-rail-tooltip");
      if (!(tip instanceof HTMLElement)) {
        throw new Error("tooltip missing on the focused rail item");
      }
      const cs = getComputedStyle(tip);
      return {
        opacity: cs.opacity,
        visibility: cs.visibility,
        transitionDuration: cs.transitionDuration,
      };
    });

  // Real keyboard focus reveals the tooltip; with normal motion settings
  // the reveal is a 120ms opacity transition (shell.css).
  expect(
    await tabTo(page, ".shell-rail-item"),
    "Tab reached a rail item",
  ).toBe(true);
  await page.waitForFunction(
    () => {
      const tip = document.activeElement?.querySelector(".shell-rail-tooltip");
      return tip instanceof HTMLElement && getComputedStyle(tip).opacity === "1";
    },
    undefined,
    { timeout: 2_000 },
  );
  const normalMotion = await tooltipState();
  expect(normalMotion.opacity).toBe("1");
  expect(normalMotion.visibility).toBe("visible");
  expect(
    normalMotion.transitionDuration,
    "tooltip animates under normal motion",
  ).toBe("0.12s");

  // Under prefers-reduced-motion: reduce the same reveal is instant: the
  // guard (shell.css) sets transition: none, so a freshly focused item's
  // tooltip measures opacity 1 with a 0s transition immediately.
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await tabTo(page, ".shell-rail-item", 6),
    "Tab reached the next rail item",
  ).toBe(true);
  const reducedMotion = await tooltipState();
  expect(reducedMotion.opacity, "tooltip is visible immediately under reduce").toBe(
    "1",
  );
  expect(reducedMotion.visibility).toBe("visible");
  expect(
    reducedMotion.transitionDuration,
    "tooltip transition disabled under reduced motion",
  ).toBe("0s");
  await expectCleanFixtureLog(log);
});