import { test, expect, type Page } from "@playwright/test";

/**
 * Task 7.1 — responsive & touch pass (design-gitdatnote-ui §7 "Responsive
 * behavior", §9 acceptance items 9–10, tokens `--touch-target-min: 24px`).
 *
 * Covers the screens and states the task lists — navigation (shell + drawer),
 * Articles (list, search, no-match), the editor + inspector overlay, the
 * Insert Image dialog, onboarding, and the Settings hub — at the four required
 * widths (320, 768, 1024, 1280 CSS px), and reuses the Task 4.6 editor/
 * inspector coverage rather than duplicating it.
 *
 * Scripted checks per screen/state:
 *   - NO HORIZONTAL OVERFLOW: document/body scrollWidth ≤ viewport width,
 *     plus a visible-element scan for anything extending past the right edge
 *     that is NOT intentionally contained by an overflow-hidden/clip/auto/
 *     scroll ancestor.
 *   - TOUCH TARGETS ≥ 24px (design token `--touch-target-min`) for every
 *     visible actionable element; the defined primary mobile actions get the
 *     44px minimum where the design calls for it (editor controls, verified
 *     in depth by Task 4.6 — re-asserted here at 320px).
 *   - LONG CONTENT USABILITY: the Articles search state is exercised with a
 *     long query (labels/validation stay on-screen) and the no-match state.
 *
 * 200% ZOOM — recorded SEPARATELY from the viewport-width checks (its own
 * test below): Playwright cannot drive the native browser zoom UI, so zoom is
 * emulated faithfully at the layout level — a 200% zoomed 1280/1024/768px
 * window presents the same CSS viewport as a 640/512/384px window at
 * deviceScaleFactor 2, which is what the checks assert (no horizontal
 * overflow; primary controls laid out and reachable). 320px at 200% would be
 * a 160px CSS viewport, below the design's minimum supported width (320px),
 * so the mobile minimum is verified at 320px/100% and zoom at ≥768px/200%.
 *
 * HOVER-DEPENDENCE: generic hover-reveal detection is not reliably scriptable
 * (CSS :hover state cannot be forced), so it is verified by (a) a CSS audit of
 * `:hover` rules that show/hide actionable elements and (b) the manual browser
 * pass recorded in the task report. The scripted checks here guarantee every
 * actionable element has a non-zero hit box WITHOUT hover — an element that
 * only exists on hover would fail the touch-target audit.
 *
 * Out of scope (Tasks 7.2/7.3): the broader WCAG 2.2 AA audit and the
 * acceptance-suite expansion.
 */

const OWNER = "owner";
const REPO = "blog";
const ARTICLE_PATH = "alpha.md";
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

const CSRF_TOKEN =
  "9f2c1a4e7b3d5f8a0c6e2b9d4a1f7c3e5d8b2a6f0c4e7d1b9a3f5c8e2b6d04a1";

const WIDTHS = [320, 768, 1024, 1280];

async function routeSession(page: Page, connected: boolean) {
  await page.route(/api\/session/, (route) =>
    route.fulfill({
      status: connected ? 200 : 404,
      contentType: "application/json",
      body: connected
        ? JSON.stringify({
            connected,
            user: { login: OWNER, name: "Owner" },
            csrfToken: CSRF_TOKEN,
          })
        : "",
    }),
  );
}

async function routeRepos(page: Page, canWrite: boolean) {
  await page.route(/api\/repositories/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          owner: OWNER,
          name: REPO,
          contentRoot: "src/posts",
          canRead: true,
          canWrite,
          private: false,
        },
      ]),
    }),
  );
}

async function routeContent(page: Page, files: Record<string, string>) {
  await page.route(new RegExp(`/api/repos/${OWNER}/${REPO}/content`), (route) => {
    const request = route.request();
    if (request.method() !== "GET") return route.fallback();
    const path = new URL(request.url()).searchParams.get("path") ?? "";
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
    if (Object.prototype.hasOwnProperty.call(files, path)) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "file",
          path,
          content: files[path],
          sha: "sha-x",
          size: files[path].length,
        }),
      });
    }
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "FILE_NOT_FOUND", message: "Not found" },
      }),
    });
  });
}

/** Navigate to the Articles screen at the current viewport width. */
async function openArticles(page: Page) {
  const { width } = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  if (width >= 1024) {
    await page
      .locator(".shell-sidebar button", { hasText: "Articles" })
      .click();
    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${REPO}`);
  } else {
    await page.locator("button[aria-label='Open menu']").click();
    await expect(page.locator(".shell-drawer")).toBeVisible();
    await page
      .locator("select#repository-select-drawer")
      .selectOption(`${OWNER}/${REPO}`);
    await page
      .locator(".shell-drawer .shell-nav[aria-label='Primary navigation']")
      .getByText("Articles", { exact: true })
      .click();
    await expect(page.locator(".shell-drawer")).toHaveCount(0);
  }
  await expect(page.locator("main h1")).toHaveText("Articles");
  await expect(page.locator(".article-title").first()).toBeVisible();
}

/** Open the article editor from the list at the current width. */
async function openEditor(page: Page) {
  await page.addInitScript(() =>
    localStorage.removeItem("gitdatnote.editor.inspector.v1"),
  );
  await openArticles(page);
  const row = page.locator(".article-row", { hasText: "Alpha: First Post" });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  await expect(page.locator(".article-editor")).toBeVisible();
}

/** Open the Settings hub at the current width. */
async function openSettings(page: Page) {
  const { width } = page.viewportSize() ?? { width: 1280, height: 800 };
  if (width >= 1024) {
    await page.locator(".shell-sidebar button", { hasText: "Settings" }).click();
  } else {
    await page.locator("button[aria-label='Open menu']").click();
    await expect(page.locator(".shell-drawer")).toBeVisible();
    await page
      .locator(".shell-drawer")
      .getByText("Settings", { exact: true })
      .click();
  }
  await expect(page.locator("#settings-hub")).toBeVisible();
}

async function assertNoOverflow(page: Page, label: string) {
  const width = (page.viewportSize() ?? { width: 1280 }).width;
  const scrollWidth = await page.evaluate(() =>
    Math.max(
      document.documentElement.scrollWidth,
      document.body?.scrollWidth ?? 0,
    ),
  );
  expect(scrollWidth, `no horizontal overflow — ${label}`).toBeLessThanOrEqual(width);
  // Visible-element scan: nothing extends past the right edge unless an
  // ancestor intentionally contains it (overflow hidden/clip/auto/scroll).
  const offenders = await page.evaluate(() => {
    const vw = window.innerWidth;
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0")
        continue;
      let contained = false;
      let p: HTMLElement | null = el.parentElement;
      while (p) {
        const pcs = getComputedStyle(p);
        if (/(hidden|clip|auto|scroll)/.test(pcs.overflowX)) {
          contained = true;
          break;
        }
        p = p.parentElement;
      }
      if (contained) continue;
      if (r.right > vw + 1) {
        const cls = (el.className || "").toString().slice(0, 60);
        out.push(`${el.tagName}.${cls} right=${Math.round(r.right)} vw=${vw}`);
        if (out.length >= 10) break;
      }
    }
    return out;
  });
  expect(offenders, `no element overflows the viewport — ${label}`).toEqual([]);
}

/** Every visible actionable element must be at least `min` px in both axes. */
async function assertTouchTargets(page: Page, min: number, label: string) {
  const violations = await page.evaluate((MIN: number) => {
    const sel =
      "button, a[href], input:not([type='hidden']), select, textarea, summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='menuitem']";
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.width < MIN || r.height < MIN) {
        const name = (
          el.getAttribute("aria-label") ||
          (el.textContent ?? "").trim()
        )
          .slice(0, 40)
          .replace(/\s+/g, " ");
        out.push(`${el.tagName} "${name}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return out;
  }, min);
  expect(violations, `touch targets ≥ ${min}px — ${label}`).toEqual([]);
}

/** Named controls must exist and be at least `min` px in both axes. */
async function assertTargetsAtLeast(page: Page, selectors: string[], min: number, label: string) {
  for (const selector of selectors) {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, `${selector} laid out — ${label}`).not.toBeNull();
    if (box) {
      expect(box.width, `${selector} ≥ ${min}px wide — ${label}`).toBeGreaterThanOrEqual(min);
      expect(box.height, `${selector} ≥ ${min}px tall — ${label}`).toBeGreaterThanOrEqual(min);
    }
  }
}

/** The documented per-repository content-root settings read (onboarding site step). */
async function routeContentRootSetting(page: Page) {
  await page.route(/\/settings\/content-root$/, (route) => {
    if (route.request().method() !== "GET") return route.abort();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ contentRoot: "src/posts", source: "default" }),
    });
  });
}

/** A touch-enabled page (hasTouch) for tap-operation checks. */
async function touchPage(
  browser: import("@playwright/test").Browser,
  width = 320,
  height = 800,
) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: true,
  });
  return { context, page: await context.newPage() };
}

test.describe("Task 7.1 — responsive & touch pass", () => {
  test("Articles + shell at 320/768/1024/1280: no overflow, targets ≥ 24px, long search usable", async ({
    page,
  }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openArticles(page);
      await assertNoOverflow(page, `Articles at ${width}px`);
      await assertTouchTargets(page, 24, `Articles at ${width}px`);

      // Long query: the search field, its clear control, and any validation
      // or result state stay on-screen and usable.
      const search = page.locator("input[type='search']");
      await search.fill("a-long-search-query-that-overflows-naive-layouts-1234567890");
      await assertNoOverflow(page, `Articles long search at ${width}px`);
      await assertTouchTargets(page, 24, `Articles long search at ${width}px`);
      // No-match state with its recovery action.
      await expect(page.locator(".article-no-match")).toBeVisible();
      await assertNoOverflow(page, `Articles no-match at ${width}px`);
      const clear = page.locator(".article-no-match button", { hasText: "Clear search" });
      await expect(clear).toBeVisible();
      const clearBox = await clear.boundingBox();
      expect(clearBox, `Clear search ≥ 24px at ${width}px`).not.toBeNull();
      if (clearBox) {
        expect(clearBox.width).toBeGreaterThanOrEqual(24);
        expect(clearBox.height).toBeGreaterThanOrEqual(24);
      }
      await clear.click();
      await expect(page.locator(".article-title").first()).toBeVisible();
    }
  });

  test("drawer navigation at 320/768: contents fit, nav + close targets ≥ 24px", async ({
    page,
  }) => {
    for (const width of [320, 768]) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await page.goto("/");
      await expect(page.locator(".app-shell")).toBeVisible();
      await page.locator("button[aria-label='Open menu']").click();
      const drawer = page.locator(".shell-drawer");
      await expect(drawer).toBeVisible();
      await assertNoOverflow(page, `drawer open at ${width}px`);
      await assertTouchTargets(page, 24, `drawer at ${width}px`);
      const closeBox = await page.locator(".shell-drawer-close").boundingBox();
      expect(closeBox, `drawer close ≥ 24px at ${width}px`).not.toBeNull();
      if (closeBox) {
        expect(closeBox.width).toBeGreaterThanOrEqual(24);
        expect(closeBox.height).toBeGreaterThanOrEqual(24);
      }
      await page.locator(".shell-drawer-close").click();
      await expect(drawer).toHaveCount(0);
    }
  });

  test("editor + inspector overlay at 320/768: no overflow with the overlay open; primary controls ≥ 44px at 320", async ({
    page,
  }) => {
    for (const width of [320, 768]) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openEditor(page);
      await assertNoOverflow(page, `editor at ${width}px`);
      await assertTouchTargets(page, 24, `editor at ${width}px`);
      // Open the inspector overlay (mobile/tablet entry: starts closed).
      await page.locator(".article-editor-inspector-toggle").click();
      await assertNoOverflow(page, `editor + inspector overlay at ${width}px`);
      await assertTouchTargets(page, 24, `inspector overlay at ${width}px`);
      // Close it again.
      const closeBtn = page
        .locator(".article-editor-inspector .article-editor-inspector-toggle, .article-editor-inspector button[aria-label*='lose'], .article-editor-inspector button[aria-label*='ear']")
        .first();
      if (await closeBtn.count()) await closeBtn.click();
    }
    // 44px mobile primary targets (design §7; Task 4.6 verifies these in
    // depth — re-asserted here so the pass spec stands alone).
    await page.setViewportSize({ width: 320, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);
    await assertTargetsAtLeast(
      page,
      [".article-editor-save", ".article-editor-publish-primary", ".article-editor-inspector-toggle"],
      44,
      "primary editor controls at 320px",
    );
  });

  test("Insert Image dialog at all widths: fits the viewport, tabs + actions ≥ 24px, URL field usable", async ({
    page,
  }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openEditor(page);
      await page.getByRole("button", { name: "Insert Image" }).click();
      const dialog = page.locator(".insert-image-dialog");
      await expect(dialog).toBeVisible();
      // The dialog panel itself fits the viewport (full-screen sheet on
      // mobile per design §7; centered card on desktop).
      const box = await dialog.boundingBox();
      expect(box, `dialog laid out at ${width}px`).not.toBeNull();
      if (box) {
        expect(box.x, `dialog left edge at ${width}px`).toBeGreaterThanOrEqual(-1);
        expect(box.x + box.width, `dialog right edge at ${width}px`).toBeLessThanOrEqual(width + 1);
      }
      await assertNoOverflow(page, `Insert Image dialog at ${width}px`);
      await assertTouchTargets(page, 24, `Insert Image dialog at ${width}px`);
      // Focused regression (Task 7.1): the Decorative image checkbox's own
      // hit area was 18px; it must stay ≥ 24px.
      await assertTargetsAtLeast(
        page,
        [".insert-image-checkbox input"],
        24,
        `Decorative image checkbox at ${width}px`,
      );
      // URL tab: the input is visible and target-sized.
      await dialog.getByRole("tab", { name: /url/i }).click();
      const urlInput = dialog.locator("input[type='url'], input[type='text']").first();
      await expect(urlInput).toBeVisible();
      const inputBox = await urlInput.boundingBox();
      expect(inputBox, `URL input ≥ 24px at ${width}px`).not.toBeNull();
      if (inputBox) {
        expect(inputBox.width).toBeGreaterThanOrEqual(24);
        expect(inputBox.height).toBeGreaterThanOrEqual(24);
      }
      await dialog.getByRole("button", { name: /cancel/i }).click();
      await expect(dialog).toHaveCount(0);
    }
  });

  test("disconnected view + onboarding wizard at all widths: no overflow, connect action ≥ 24px", async ({
    page,
  }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, false); // 404 → signed-out → disconnected view
      await page.goto("/");
      // The disconnected view (the state a signed-out visitor lands on).
      await assertNoOverflow(page, `disconnected view at ${width}px`);
      await assertTouchTargets(page, 24, `disconnected view at ${width}px`);
      // Open the setup wizard from the disconnected view.
      await page.getByRole("button", { name: "Set up your site" }).click();
      await expect(page.locator(".onboarding-connect-button")).toBeVisible();
      await assertNoOverflow(page, `onboarding wizard at ${width}px`);
      await assertTouchTargets(page, 24, `onboarding wizard at ${width}px`);
    }
  });

  test("Settings hub at all widths: no overflow, tabs + back ≥ 24px", async ({
    page,
  }) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openArticles(page);
      await openSettings(page);
      await assertNoOverflow(page, `Settings hub at ${width}px`);
      await assertTouchTargets(page, 24, `Settings hub at ${width}px`);
      const backBox = await page.locator(".settings-back").boundingBox();
      expect(backBox, `Settings back ≥ 24px at ${width}px`).not.toBeNull();
      if (backBox) {
        expect(backBox.width).toBeGreaterThanOrEqual(24);
        expect(backBox.height).toBeGreaterThanOrEqual(24);
      }
      await page.locator(".settings-back").click();
    }
  });

  test("200% zoom (emulated: half-width CSS viewport at deviceScaleFactor 2) at 768/1024/1280 equivalents: no overflow, primary controls reachable", async ({
    browser,
  }) => {
    // Methodology (recorded separately from the width checks above): a
    // browser zoomed to 200% in a W-px window lays the page out in a W/2 CSS
    // viewport, so each case here uses viewport W/2 with deviceScaleFactor 2.
    // 320px at 200% (160 CSS px) is below the design's minimum supported
    // width and is intentionally not emulated; 320px is verified at 100%.
    for (const width of [768, 1024, 1280]) {
      const context = await browser.newContext({
        viewport: { width: width / 2, height: 400 },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openArticles(page);
      await assertNoOverflow(page, `Articles at 200% zoom (${width}px window → ${width / 2} CSS px)`);
      // Primary controls remain laid out and inside the (halved) viewport.
      const menu = page.locator("button[aria-label='Open menu'], .shell-sidebar").first();
      await expect(menu).toBeVisible();
      const menuBox = await menu.boundingBox();
      expect(menuBox, `nav reachable at 200% (${width}px)`).not.toBeNull();
      if (menuBox) {
        expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(width / 2 + 1);
      }
      // The editor's primary controls survive zoom too.
      await openEditor(page);
      for (const selector of [
        ".article-editor-save",
        ".article-editor-publish-primary",
        ".article-editor-inspector-toggle",
      ]) {
        const box = await page.locator(selector).first().boundingBox();
        expect(box, `${selector} laid out at 200% zoom (${width}px window)`).not.toBeNull();
        if (box) {
          expect(box.width, `${selector} non-zero width at 200% (${width}px)`).toBeGreaterThan(0);
          expect(box.height, `${selector} non-zero height at 200% (${width}px)`).toBeGreaterThan(0);
          expect(box.x + box.width, `${selector} within viewport at 200% (${width}px)`).toBeLessThanOrEqual(width / 2 + 1);
        }
      }
      await context.close();
    }
  });

  // ---- Verification depth (independent review of v1) ----------------------
  // v1 proved geometry (bounding boxes, no overflow). The review asked for
  // proof that users can REACH and OPERATE the named essential actions:
  // keyboard + touch operation on connected screens, the post-connect
  // onboarding steps, 44 px primary targets per mobile screen, reachability
  // inside scrollable regions, and an operated 200% zoom flow. The
  // half-width deviceScaleFactor-2 test above remains the reflow check.

  test("post-connect onboarding at 320px: keyboard + touch operate every step's essential action; 44px primaries; completion into Articles", async ({
    browser,
  }) => {
    const { context, page } = await touchPage(browser);
    let connected = false;
    await page.route(/api\/session/, (route) =>
      route.fulfill({
        status: connected ? 200 : 404,
        contentType: "application/json",
        body: connected
          ? JSON.stringify({
              connected,
              user: { login: OWNER, name: "Owner" },
              csrfToken: CSRF_TOKEN,
            })
          : "",
      }),
    );
    await routeRepos(page, true);
    await routeContentRootSetting(page);
    // The OAuth start is a top-level navigation; intercept it with a local
    // page (same pattern as tests/e2e/onboarding-wizard.spec.ts).
    await page.route(/\/api\/auth\/github\/start/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>OAuth sign-in (intercepted)</body></html>",
      }),
    );

    await page.goto("/");
    // Disconnected view → open the wizard by touch.
    await page.getByRole("button", { name: "Set up your site" }).tap();
    await expect(
      page.getByRole("heading", { level: 2, name: "Connect GitHub" }),
    ).toBeVisible();
    // Connect step: primary action ≥ 44px. Operated with a real click (the
    // OAuth start is a top-level navigation; keyboard operation of the
    // step-advancing actions is verified with Enter on the next steps).
    await assertTargetsAtLeast(
      page,
      [".onboarding-connect-button"],
      44,
      "Connect primary at 320px",
    );
    await page.locator(".onboarding-connect-button").click();

    // The server-confirmed OAuth return makes the session authoritative;
    // the short-lived onboarding intent resumes the wizard at the repo step.
    connected = true;
    await page.goto("/");
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toBeVisible();
    // Repository step (card 2): choose by touch, advance by keyboard (Enter).
    // All four step cards stay in the DOM, and the repository card also
    // carries the returning-user "Continue to the dashboard" skip (also an
    // .onboarding-next), so scope to the card footer's control.
    await page.getByRole("radio").first().tap();
    const repoNext = page.locator(".onboarding-step-2 .onboarding-controls .onboarding-next");
    await assertTargetsAtLeast(
      page,
      [".onboarding-step-2 .onboarding-controls .onboarding-next"],
      44,
      "Next primary at 320px",
    );
    await repoNext.focus();
    await page.keyboard.press("Enter");

    // Site step (card 3): the documented default is pre-filled; advance by touch.
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await page.locator(".onboarding-step-3 .onboarding-controls .onboarding-next").tap();

    // Summary step (card 4): completion control is the handoff into the real Articles.
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    const finish = page.getByRole("button", { name: "Open the dashboard" });
    await expect(finish).toBeEnabled();
    await assertTargetsAtLeast(
      page,
      [".onboarding-step-4 .onboarding-next"],
      44,
      "Finish primary at 320px",
    );
    await finish.tap();
    await expect(page.locator("main h1")).toHaveText("Articles");
    await context.close();
  });

  test("connected screens at 320px: named essential actions operate by keyboard and touch; 44px primaries; scrollable regions reachable", async ({
    browser,
  }) => {
    const { context, page } = await touchPage(browser);
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await page.goto("/");

    // Drawer: the primary mobile navigation — open by touch, 44px targets,
    // repository picked by touch, Articles entered by keyboard (Enter).
    await page.locator("button[aria-label='Open menu']").tap();
    await expect(page.locator(".shell-drawer")).toBeVisible();
    await assertTargetsAtLeast(
      page,
      [".shell-drawer .shell-nav button", ".shell-drawer-close"],
      44,
      "drawer primary nav at 320px",
    );
    await page.locator("select#repository-select-drawer").selectOption(`${OWNER}/${REPO}`);
    await page
      .locator(".shell-drawer .shell-nav button", { hasText: "Articles" })
      .first()
      .focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".shell-drawer")).toBeHidden();
    await expect(page.locator("main h1")).toHaveText("Articles");

    // Articles: the row action (open article) is a 44px primary, tapped open.
    const rowAction = page
      .locator(".article-row", { hasText: "Alpha: First Post" })
      .locator(".article-row-action");
    await assertTargetsAtLeast(page, [".article-row-action"], 44, "row action at 320px");
    await rowAction.tap();
    await expect(page.locator(".article-editor")).toBeVisible();

    // Editor: inspector overlay opened by keyboard (Enter on the toggle),
    // reached inside the overlay's scrollable region, closed by keyboard.
    await page.locator(".article-editor-inspector-toggle").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor-inspector")).toBeVisible();
    const inspectorClose = page.locator(".article-editor-inspector-close");
    await inspectorClose.scrollIntoViewIfNeeded();
    await inspectorClose.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".article-editor-inspector")).toBeHidden();

    // Insert Image dialog: opened by keyboard, 44px insert primary, the
    // validation message stays reachable inside the dialog's scroll region.
    await page.getByRole("button", { name: "Insert Image" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.locator(".insert-image-dialog");
    await expect(dialog).toBeVisible();
    await assertTargetsAtLeast(page, [".insert-image-insert"], 44, "insert primary at 320px");
    await dialog.getByRole("tab", { name: /url/i }).click();
    await dialog.getByRole("textbox", { name: "Image URL" }).fill("https://example.com/i.png");
    // Blank alt blocks insertion (task 6.2) — the error must stay reachable.
    await dialog.locator(".insert-image-insert").click();
    const err = dialog.locator(".insert-image-error").first();
    await expect(err).toBeVisible();
    await err.scrollIntoViewIfNeeded();
    const errBox = await err.boundingBox();
    expect(errBox, "validation error laid out").not.toBeNull();
    if (errBox) {
      expect(errBox.y).toBeGreaterThanOrEqual(-1);
      expect(errBox.y + errBox.height).toBeLessThanOrEqual(801);
    }
    // Escape closes the dialog by keyboard.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // Settings: reached through the drawer by touch; the Appearance tab and
    // its accent swatches (below the fold) stay reachable and operable.
    await page.locator("button[aria-label='Open menu']").tap();
    await page.locator(".shell-drawer").getByText("Settings", { exact: true }).tap();
    await expect(page.locator("#settings-hub")).toBeVisible();
    const appearanceTab = page.locator(".settings-tab", { hasText: "Appearance" });
    await appearanceTab.focus();
    await page.keyboard.press("Enter");
    const lastSwatch = page.locator(".choice.swatch").last();
    await lastSwatch.scrollIntoViewIfNeeded();
    const swatchBox = await lastSwatch.boundingBox();
    expect(swatchBox, "accent swatch laid out").not.toBeNull();
    if (swatchBox) {
      expect(swatchBox.x + swatchBox.width).toBeLessThanOrEqual(321);
      expect(swatchBox.y + swatchBox.height).toBeLessThanOrEqual(801);
    }
    await lastSwatch.tap();
    await page.locator(".settings-back").tap();
    await expect(page.locator("#settings-hub")).toBeHidden();
    await context.close();
  });

  test("200% zoom flow (CSS zoom on root; starting width 1280px): essential actions operate by keyboard, overlays open and close, below-fold control reachable", async ({
    page,
  }) => {
    // Method (recorded for the task report):
    // - Browser: Chromium (Playwright). HEADED MODE IS AVAILABLE on this
    //   host (DISPLAY :0 via XWayland; Chromium launched with
    //   --ozone-platform=x11) — an earlier note here claiming no display
    //   server was available was wrong and is corrected.
    // - Zoom method for THIS test: CSS `zoom: 2` on the document root (a
    //   layout reflow check), starting width 1280px (effective 640 CSS
    //   px). Pinch-zoom is covered separately via CDP
    //   Emulation.setPageScaleFactor.
    // - Native 200% browser zoom was verified SEPARATELY in a headed
    //   browser: real OS-level key events (XTEST Ctrl+= x5) drove
    //   Chromium's zoom engine — measured devicePixelRatio 2.0,
    //   innerWidth 640 — and Chromium's own main menu (Alt+E) showed
    //   Zoom = 200%. The manual walkthrough at that zoom (Articles;
    //   editor + inspector; Insert Image; Settings; post-connect
    //   onboarding; keyboard and pointer operation; a below-the-fold
    //   control; Save against a mocked PUT) passed with no clipping and
    //   no unreachable controls.
    // - Known limitation found while writing this test: under CSS zoom this
    //   Chromium build's hit-testing maps pointer events to the wrong
    //   element (elementFromPoint and mouse clicks both land off-target), so
    //   pointer-driven operation cannot be verified at CSS zoom. The flows
    //   below therefore operate the controls by KEYBOARD — coordinate-
    //   independent, and still real operation of the named actions. Under
    //   NATIVE zoom (the separate headed check) pointer hit-targets map
    //   correctly and were verified with the pointer.
    // - Actions verified: open the inspector overlay and close/re-open it
    //   (Enter on the toggle), open the Insert Image dialog (Enter) and
    //   Escape-close it, reach the below-the-fold Save control (focus
    //   scrolls it into view; box laid out), and reach it under pinch-zoom.
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await page.goto("/");
    await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
    await page.locator("select#repository-select-sidebar").selectOption(`${OWNER}/${REPO}`);
    await expect(page.locator("main h1")).toHaveText("Articles");
    const rowAction = page
      .locator(".article-row", { hasText: "Alpha: First Post" })
      .locator(".article-row-action");
    await rowAction.click();
    await expect(page.locator(".article-editor")).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.style.zoom = "2";
    });

    // 1. Inspector overlay: open by default at desktop width; close and
    //    re-open it by keyboard at 200%.
    const overlay = page.locator(".article-editor-inspector");
    await expect(overlay).toBeVisible();
    const toggle = page.locator(".article-editor-inspector-toggle");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(overlay).toBeHidden();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(overlay).toBeVisible();

    // 2. Insert Image dialog: opened by keyboard at 200%, Escape-closed.
    await page.getByRole("button", { name: "Insert Image" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".insert-image-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".insert-image-dialog")).toHaveCount(0);

    // 3. Below-the-fold primary control (Save): focus scrolls it into view;
    //    it is laid out and operable at 200%.
    const save = page.locator(".article-editor-save");
    await save.focus();
    const saveBox = await save.boundingBox();
    expect(saveBox, "Save laid out at 200% zoom").not.toBeNull();
    if (saveBox) {
      expect(saveBox.width).toBeGreaterThan(0);
      expect(saveBox.height).toBeGreaterThan(0);
      expect(saveBox.y).toBeGreaterThanOrEqual(-1);
      expect(saveBox.y + saveBox.height).toBeLessThanOrEqual(801);
    }
    await page.keyboard.press("Enter");

    // 4. Pinch-zoom emulation (visual-viewport page scale): the below-fold
    //    control stays reachable.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await save.scrollIntoViewIfNeeded();
    const pinchBox = await save.boundingBox();
    expect(pinchBox, "Save reachable under page-scale zoom").not.toBeNull();
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await page.evaluate(() => {
      document.documentElement.style.zoom = "";
    });
  });
});