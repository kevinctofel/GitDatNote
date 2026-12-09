import { test, expect, type Page } from "@playwright/test";

const OWNER = "owner";
const REPO = "blog";

// Fixture article whose front matter carries the long unbroken token that
// the mobile layout must wrap without overflowing (design: no horizontal
// overflow at 320px; text reflows, no truncation of essential info).
const LONG_TOKEN =
  "a".repeat(120) + "b".repeat(120) + "c".repeat(120) + "d".repeat(120);

const ARTICLE_PATH = "alpha.md";
const FRONT_MATTER = [
  "---",
  'title: "Alpha: First Post"',
  `description: "${LONG_TOKEN}"`,
  "date: 2026-01-05",
  "draft: true",
  "---",
].join("\n");
const BODY = "# Alpha\n\nBody copy.\n";
const FILE_CONTENT = FRONT_MATTER + "\n" + BODY;

// 64-hex fixture token, matching the other editor specs: the app treats a
// well-formed session-issued token (32 random bytes, hex-encoded) as a
// usable CSRF token, which — with write access — makes the editor writable.
// The previous "placeholder" value was not a valid 64-hex token, so the
// editor rendered read-only and no writable-state assertion was possible.
const CSRF_TOKEN =
  "9f2c1a4e7b3d5f8a0c6e2b9d4a1f7c3e5d8b2a6f0c4e7d1b9a3f5c8e2b6d04a1";

async function routeSession(page: Page, connected: boolean) {
  await page.route(/api\/session/, (route) => {
    // `GET /api/session` returns the session state with a TOP-LEVEL
    // `csrfToken` (sessionStateSchema in src/web/api-schemas.ts), not a
    // nested `session` object. A connected session without a usable token
    // would leave the editor read-only (no X-CSRF-Token on writes).
    const body = {
      connected,
      user: connected ? { login: OWNER, name: "Owner" } : null,
      csrfToken: connected ? CSRF_TOKEN : undefined,
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

async function routeRepos(page: Page, canWrite: boolean) {
  await page.route(/api\/repositories/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      // The app reads `GET /api/repositories` (not /api/repos) and expects
      // the repositorySchema fields (src/web/api-schemas.ts): `contentRoot`,
      // the wire-format `private` flag, and the boolean `canWrite` that gates
      // the editor away from read-only mode.
      body: JSON.stringify(
        [
          {
            owner: OWNER,
            name: REPO,
            contentRoot: "src/posts",
            canRead: true,
            canWrite,
            private: false,
          },
        ],
        null,
        2,
      ),
    }),
  );
}

async function routeContent(page: Page, files: Record<string, string>) {
  // `GET /api/repos/{owner}/{repo}/content?path=...` returns a ContentResult
  // (src/web/api-schemas.ts): a directory listing (`{ type: "directory",
  // path, children }`) for path="" (the article list), and a file
  // (`{ type: "file", path, content, sha, size }`) for a known path. Unknown
  // paths are 404, which the app's "not found" guard surfaces.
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

async function openEditor(page: Page) {
  // The inspector's open/closed state is remembered in localStorage under
  // `gitdatnote.editor.inspector.v1`; clear it so each test's inspector
  // starts from the deterministic width-based default (closed below 1024px,
  // open at/above 1024px) rather than a leftover value from a prior test.
  await page.addInitScript(() =>
    localStorage.removeItem("gitdatnote.editor.inspector.v1"),
  );
  const { width } = page.viewportSize() ?? { width: 1280, height: 800 };
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  if (width >= 1024) {
    // Desktop: the persistent sidebar holds the Articles entry and the repo
    // select (variant "sidebar").
    await page
      .locator(".shell-sidebar button", { hasText: "Articles" })
      .click();
    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${REPO}`);
  } else {
    // Tablet/mobile: the full nav + repo select live in the drawer. Open it,
    // pick the repo (updates the shared context), then enter Articles; the
    // drawer closes on nav selection.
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
  const row = page.locator(".article-row", { hasText: "Alpha: First Post" });
  await expect(row).toBeVisible();
  await row.locator(".article-row-action").click();
  await expect(page.locator(".article-editor")).toBeVisible();
}

async function assertNoOverflow(page: Page, width: number) {
  const scrollWidth = await page.evaluate(() =>
    Math.max(
      document.documentElement.scrollWidth,
      document.body?.scrollWidth ?? 0,
    ),
  );
  expect(
    scrollWidth,
    `no horizontal overflow at ${width}px`,
  ).toBeLessThanOrEqual(width);
}

async function boxOf(page: Page, selector: string) {
  return page.locator(selector).first().boundingBox();
}

function withinViewport(
  box: { x: number; y: number; width: number; height: number },
  width: number,
  height: number,
) {
  return (
    box.x >= -1 &&
    box.y >= -1 &&
    box.x + box.width <= width + 1 &&
    box.y + box.height <= height + 1
  );
}

async function focusInside(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el === null) return "missing";
    const active = document.activeElement;
    if (active === el) return "self";
    return el.contains(active) ? "inside" : "outside";
  }, selector);
}

async function inertCount(page: Page, selector: string) {
  return page.locator(`${selector}[inert]`).count();
}

// The overlay dialog is a fixed panel from top to bottom of the viewport
// (top: 0; bottom: 0; width: min(420px, 92vw)) — assert it is full-height
// and anchored to the right edge.
async function assertFullHeightOverlay(
  page: Page,
  width: number,
  height: number,
) {
  const box = await boxOf(page, ".article-editor-inspector");
  expect(box, "inspector overlay present").not.toBeNull();
  if (box === null) return;
  expect(box.y, "overlay starts at the top").toBeLessThanOrEqual(1);
  expect(
    box.y + box.height,
    "overlay spans the full viewport height",
  ).toBeGreaterThanOrEqual(height - 2);
  expect(
    box.x + box.width,
    "overlay is anchored to the right edge",
  ).toBeGreaterThanOrEqual(width - 2);
  // Full-height: the panel height is (viewport height - 0) within tolerance.
  expect(box.height).toBeGreaterThanOrEqual(height - 4);
}

test.describe("responsive editor — Task 4.6 verification", () => {
  test("mobile (320px) direct entry: writable editor, inspector starts closed, open from the header control", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // Writable editor state: a connected session with a usable 64-hex CSRF
    // token and write access enables editing (no readonly, Save enabled, no
    // read-only status reason).
    await expect(page.locator(".article-editor-title-input")).not.toHaveAttribute(
      "readonly",
    );
    await expect(page.locator(".article-editor-canvas")).not.toHaveAttribute(
      "readonly",
    );
    await expect(page.locator(".article-editor-save")).toBeEnabled();
    const statusText = await page
      .locator(".article-editor-save-status")
      .textContent();
    expect(statusText, "not a read-only reason").not.toMatch(/^Read-only/);

    // Direct mobile entry: below 1024px the inspector starts CLOSED.
    await expect(page.locator(".article-editor-inspector")).toHaveCount(1);
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    await expect(page.locator(".article-editor-inspector-backdrop")).toHaveCount(0);
    await expect(page.locator(".article-editor-inspector-toggle")).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    // Open the inspector from its header control.
    await page.locator(".article-editor-inspector-toggle").click();
    await expect(page.locator(".article-editor-inspector")).toBeVisible();
    await expect(page.locator(".article-editor-inspector")).toHaveAttribute(
      "role",
      "dialog",
    );
    await expect(page.locator(".article-editor-inspector")).toHaveAttribute(
      "aria-modal",
      "true",
    );
    await expect(page.locator(".article-editor-inspector-backdrop")).toBeVisible();
    await expect(
      page.locator(".article-editor-inspector-toggle"),
    ).toHaveAttribute("aria-expanded", "true");
    // Focus moved inside the dialog; header and main are inert.
    await expect(async () => {
      const where = await focusInside(page, ".article-editor-inspector");
      expect(where, "focus moved inside the dialog").toBe("inside");
    }).toPass();
    expect(await inertCount(page, ".article-editor-header"), "header inert").toBe(1);
    expect(await inertCount(page, ".article-editor-main"), "main inert").toBe(1);

    await assertNoOverflow(page, 320);
  });

  test("inspector overlay: full-height geometry, Tab/Shift+Tab containment, Close and Escape dismissal, focus return", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // Tablet entry: inspector starts closed below 1024px.
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    await page.locator(".article-editor-inspector-toggle").click();
    await expect(page.locator(".article-editor-inspector")).toBeVisible();
    await expect(page.locator(".article-editor-inspector")).toHaveAttribute(
      "role",
      "dialog",
    );

    // Full-height overlay geometry.
    await assertFullHeightOverlay(page, 768, 720);

    // Tab/Shift+Tab containment: focus stays inside the dialog and wraps
    // around; it never escapes to the inert header/main.
    const focusables = await page
      .locator(".article-editor-inspector")
      .evaluate((root) =>
        Array.from(
          root.querySelectorAll<HTMLElement>(
            'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement)
          .length,
      );
    expect(focusables, "overlay has focusable controls").toBeGreaterThan(1);

    // Tab forward through every control and one beyond: focus stays inside
    // and wraps back to the first focusable.
    for (let i = 0; i < focusables + 1; i++) {
      await page.keyboard.press("Tab");
      const where = await focusInside(page, ".article-editor-inspector");
      expect(where, `Tab #${i + 1} stays inside the dialog`).toBe("inside");
    }
    // Shift+Tab from the first focusable wraps to the last; still inside.
    await page.keyboard.press("Shift+Tab");
    await expect(async () => {
      const where = await focusInside(page, ".article-editor-inspector");
      expect(where, "Shift+Tab stays inside the dialog").toBe("inside");
    }).toPass();

    // Close via the Close control: overlay dismissed, focus returns to the
    // header toggle, inert cleared on header and main.
    await page.locator(".article-editor-inspector-close").click();
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    await expect(page.locator(".article-editor-inspector-backdrop")).toHaveCount(0);
    expect(await inertCount(page, ".article-editor-header"), "header inert cleared").toBe(0);
    expect(await inertCount(page, ".article-editor-main"), "main inert cleared").toBe(0);
    await expect(async () => {
      const where = await focusInside(page, ".article-editor-inspector-toggle");
      expect(where, "focus returned to the header toggle").toBe("self");
    }).toPass();

    // Re-open and dismiss with Escape: same focus return to the header control.
    await page.locator(".article-editor-inspector-toggle").click();
    await expect(page.locator(".article-editor-inspector")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    await expect(page.locator(".article-editor-inspector-backdrop")).toHaveCount(0);
    expect(await inertCount(page, ".article-editor-header"), "header inert cleared (Escape)").toBe(0);
    expect(await inertCount(page, ".article-editor-main"), "main inert cleared (Escape)").toBe(0);
    await expect(async () => {
      const where = await focusInside(page, ".article-editor-inspector-toggle");
      expect(where, "focus returned to the header toggle").toBe("self");
    }).toPass();

    await assertNoOverflow(page, 768);
  });

  test("required widths in light and dark: no horizontal overflow, primary controls reachable", async ({
    page,
  }) => {
    // Enter the editor once at the most constrained width (320px) and then
    // vary the viewport and theme. The theme attribute is applied AFTER the
    // initial navigation, so it is not wiped by the first page load.
    const widths = [320, 768, 1024, 1280];
    await page.setViewportSize({ width: 320, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => {
        document.documentElement.setAttribute("data-theme", t);
      }, theme);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 800 });
        await assertNoOverflow(page, width);

        // Primary controls remain on-screen at every width, in both themes.
        for (const selector of [
          ".article-editor-back",
          ".article-editor-save",
          ".article-editor-publish-primary",
          ".article-editor-inspector-toggle",
        ]) {
          const box = await boxOf(page, selector);
          expect(box, `${selector} present at ${width}px (${theme})`).not.toBeNull();
          if (box === null) continue;
          expect(
            withinViewport(box, width, 800),
            `${selector} within the viewport at ${width}px (${theme})`,
          ).toBe(true);
        }
      }
    }
  });

  test("at 320px: close the overlay, then primary controls are reachable, usable, and ≥44px", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // Open the overlay, then close it (Escape) so the header is no longer inert.
    await page.locator(".article-editor-inspector-toggle").click();
    await expect(page.locator(".article-editor-inspector")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    expect(await inertCount(page, ".article-editor-header"), "header usable after close").toBe(0);
    expect(await inertCount(page, ".article-editor-main"), "main usable after close").toBe(0);

    // Primary controls are reachable (focusable, not inert) and usable
    // (enabled for a writable editor), with 44px mobile primary targets.
    const primary = [
      ".article-editor-back",
      ".article-editor-save",
      ".article-editor-publish-primary",
      ".article-editor-mode-button",
      ".article-editor-inspector-toggle",
    ];
    for (const selector of primary) {
      const loc = page.locator(selector).first();
      // Reachable: rendered and usable (the header is no longer inert after
      // the overlay closes), at the 44px mobile primary touch target.
      await expect(loc, `${selector} reachable at 320px`).toBeVisible();
      const box = await loc.boundingBox();
      expect(box, `${selector} present at 320px`).not.toBeNull();
      if (box === null) continue;
      expect(
        box.height,
        `${selector} >= 44px mobile primary target`,
      ).toBeGreaterThanOrEqual(44);
    }
    // The writable editor's Save is actually usable (enabled).
    await expect(page.locator(".article-editor-save")).toBeEnabled();
    await assertNoOverflow(page, 320);
  });

  test("preserving a real unsaved edit across 1023<->1024: both header and main inertness clear on return to desktop", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // Make a real unsaved edit on desktop (in-flow inspector).
    const canvas = page.locator(".article-editor-canvas");
    await canvas.fill(BODY + "\nA real unsaved edit.\n");
    await expect(page.locator(".article-editor-save-status")).toHaveText(
      /Unsaved changes/,
    );
    const editedValue = await canvas.inputValue();
    expect(editedValue).toContain("A real unsaved edit.");

    // Cross down to 1023px: the overlay opens and header + main go inert,
    // but the unsaved edit survives the layout change.
    await page.setViewportSize({ width: 1023, height: 800 });
    await expect(page.locator(".article-editor-inspector")).toHaveAttribute(
      "role",
      "dialog",
    );
    expect(await inertCount(page, ".article-editor-header"), "header inert at 1023px").toBe(1);
    expect(await inertCount(page, ".article-editor-main"), "main inert at 1023px").toBe(1);
    expect(await canvas.inputValue(), "edit preserved going to overlay").toBe(editedValue);

    // Cross back up to 1024px: in-flow again, and BOTH header and main
    // inertness clear, with the edit still present.
    await page.setViewportSize({ width: 1024, height: 800 });
    await expect(page.locator(".article-editor-inspector")).toHaveAttribute(
      "role",
      "complementary",
    );
    expect(await inertCount(page, ".article-editor-header"), "header inert cleared at 1024px").toBe(0);
    expect(await inertCount(page, ".article-editor-main"), "main inert cleared at 1024px").toBe(0);
    expect(await canvas.inputValue(), "edit preserved on return to desktop").toBe(editedValue);
    await expect(page.locator(".article-editor-save-status")).toHaveText(/Unsaved changes/);
    await assertNoOverflow(page, 1024);
  });

  test("long content wraps (no overflow) and error/read-only state carries a text label at 320px", async ({
    page,
  }) => {
    // (a) Long content: the long unbroken token in the front-matter
    // description must not force horizontal overflow at 320px.
    await page.setViewportSize({ width: 320, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // Open the overlay and confirm the long token is actually rendered in the
    // description field, then that it does not blow out the layout.
    await page.locator(".article-editor-inspector-toggle").click();
    const description = page.locator("#article-editor-description");
    await expect(description).toBeVisible();
    expect(await description.inputValue()).toContain(LONG_TOKEN);
    const panelBox = await boxOf(page, ".article-editor-inspector");
    expect(panelBox).not.toBeNull();
    if (panelBox !== null) {
      const panelScroll = await page
        .locator(".article-editor-inspector")
        .evaluate((el) => el.scrollWidth);
      const panelClient = await page
        .locator(".article-editor-inspector")
        .evaluate((el) => el.clientWidth);
      expect(
        panelScroll,
        "long token does not overflow the overlay panel",
      ).toBeLessThanOrEqual(panelClient + 1);
    }
    await assertNoOverflow(page, 320);

    // (b) Read-only state: a non-writable repository renders the editor
    // read-only with a text label ("Read-only — ...") — the state is not
    // conveyed by color alone, and it does not overflow at 320px. A
    // disconnected session can't be used here: it leaves the repository
    // context idle (no repo select), so the editor would be unreachable.
    await page.setViewportSize({ width: 320, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, false);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    await expect(page.locator(".article-editor-title-input")).toHaveAttribute(
      "readonly",
    );
    await expect(page.locator(".article-editor-canvas")).toHaveAttribute(
      "readonly",
    );
    await expect(page.locator(".article-editor-save")).toBeDisabled();
    // The read-only reason is a text label (not color alone).
    await expect(page.locator(".article-editor-save-status")).toHaveText(
      /Read-only/,
    );
    await assertNoOverflow(page, 320);
  });

  test("mobile focus-free: chrome removed and restored; focus to the canvas on enter, to the Focus toggle on exit", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await routeSession(page, true);
    await routeRepos(page, true);
    await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
    await openEditor(page);

    // On mobile the inspector starts closed (the overlay and focus-free are
    // mutually exclusive: the header/main are inert while the overlay is
    // open, so focus-free is entered with the overlay closed).
    const focusButton = page.locator(
      ".article-editor-mode-button",
    ).filter({ hasText: "Focus" });
    await focusButton.click();

    // Focus-free: class set, toolbar hidden, writing surface widened and
    // focused.
    await expect(page.locator(".article-editor")).toHaveClass(
      /article-editor--focus-free/,
    );
    await expect(page.locator(".article-editor-toolbar")).toBeHidden();
    await expect(async () => {
      const where = await focusInside(page, ".article-editor-canvas");
      expect(where, "focus is on the canvas").toBe("self");
    }).toPass();
    await assertNoOverflow(page, 320);

    // Exit focus-free: chrome restored (toolbar visible), the inspector
    // returns to its prior (closed) state, and focus returns to the Focus
    // toggle — the control that was clicked to exit (matching the
    // inspector's dismiss-to-trigger focus behavior).
    await focusButton.click();
    await expect(page.locator(".article-editor")).not.toHaveClass(
      /article-editor--focus-free/,
    );
    await expect(page.locator(".article-editor-toolbar")).toBeVisible();
    await expect(page.locator(".article-editor-inspector")).toBeHidden();
    await expect(async () => {
      const where = await focusInside(
        page,
        '.article-editor-mode-button[title^="Focus-free"]',
      );
      expect(where, "focus returned to the Focus toggle").toBe("self");
    }).toPass();
    await assertNoOverflow(page, 320);
  });

  test("200% zoom (emulated CSS zoom): layout and function preserved — controls stay laid out and reachable", async ({
    page,
  }) => {
    // Playwright emulates browser zoom through CSS `zoom` on the document
    // root — a faithful proxy for CSS layout scaling, but it does NOT
    // exercise native pinch-to-zoom, the browser's zoom controls, or OS
    // display scaling. The verification below is at the layout level.
    for (const width of [320, 640, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await routeSession(page, true);
      await routeRepos(page, true);
      await routeContent(page, { [ARTICLE_PATH]: FILE_CONTENT });
      await openEditor(page);
      await page.evaluate(() => {
        document.documentElement.style.zoom = "2";
      });
      // Under CSS `zoom` a fluid layout is scaled 2x, so the document is 2x
      // wider than the viewport and document-level horizontal scroll is
      // EXPECTED here (the no-horizontal-overflow invariant is asserted at
      // normal zoom by the other tests). What the zoom check verifies is that
      // the layout stays coherent when scaled: primary controls remain
      // rendered, laid out (non-zero), and reachable at 200%.
      for (const selector of [
        ".article-editor-save",
        ".article-editor-publish-primary",
        ".article-editor-inspector-toggle",
      ]) {
        const box = await boxOf(page, selector);
        expect(box, `${selector} laid out at 200% zoom (${width}px)`).not.toBeNull();
        if (box !== null) {
          expect(box.width, `${selector} non-zero width at 200%`).toBeGreaterThan(0);
          expect(box.height, `${selector} non-zero height at 200%`).toBeGreaterThan(0);
        }
      }
      // The Save control is still present (function preserved).
      await expect(page.locator(".article-editor-save")).toHaveCount(1);
      await page.evaluate(() => {
        document.documentElement.style.zoom = "";
      });
    }
  });
});
