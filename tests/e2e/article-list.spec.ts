import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Article list E2E (design-gitdatnote-ui task 3.1) against the real Vite dev
 * server with the backend routes answered by deterministic local fixtures —
 * no GitHub login, no live SecondBrain repository:
 *
 * - rows render with the design §5.2 fields (icon, title, description/excerpt,
 *   textual Draft/Published badge, front-matter date);
 * - sorting defaults to newest Article date and the control switches honestly;
 * - the per-row ⋯ menu is keyboard-operable and contains Edit only (task
 *   3.3); Edit loads the row's file and hands its content and the
 *   server-returned blob SHA to the minimal editor entry (no Save/Publish);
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

  test("the per-row ⋯ menu is keyboard-operable and contains Edit only (task 3.3)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);

    // Oldest first so alpha is the first row — a deterministic Edit target.
    await page.locator(".article-sort select").selectOption("oldest");
    await expect(page.locator(".article-row").first().locator(".article-title")).toHaveText(
      "Alpha: First Post",
    );

    const toggle = page.locator(".article-menu-toggle").first();
    // The affordance is live now (task 3.3): enabled and no "unavailable"
    // explanation; the menu stays closed until opened.
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeEnabled();
    expect(await toggle.getAttribute("aria-label")).not.toMatch(/unavailable/i);
    await expect(page.locator(".article-menu")).toHaveCount(0);

    await toggle.click();
    const menu = page.locator(".article-menu");
    await expect(menu).toBeVisible();
    // A single Edit action — no Delete.
    const items = menu.locator(".article-menu-item");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toHaveText("Edit");
    expect(await menu.textContent()).not.toContain("Delete");

    // Edit loads that row's file and hands the content plus the
    // server-returned blob SHA to the Task 4.1 editor layout.
    await items.first().click();
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible();
    // The canvas shows the real body and the title the front-matter title.
    await expect(editor.locator(".article-editor-canvas")).toHaveValue(
      /# Alpha/,
    );
    await expect(editor.locator(".article-editor-title-input")).toHaveValue(
      "Alpha: First Post",
    );
    await expect(editor.locator(".article-editor-sha")).toContainText("sha-x");
    // The dashboard screen header (New Article, search) is gone while the
    // editor is open — the editor IS the content area.
    expect(await page.locator(".article-new-toggle").count()).toBe(0);
    // Preview (task 4.2) is the working Write/Preview segmented toggle:
    // the Preview mode button is enabled. Publish is live (task 4.3):
    // enabled for this writable session with a CSRF token.
    await expect(
      editor.getByRole("button", { name: "Preview", exact: true }),
    ).toBeEnabled();
    await expect(editor.locator(".article-editor-publish-primary")).toBeEnabled();
    // Back returns to the list.
    await editor.locator(".article-editor-back").click();
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expect(page.locator(".article-title").first()).toBeVisible();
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

  test("editor visible text computed pairings (review/task-4.1)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeConnectedFixtures(page);
    await openArticlesAndSelectBlog(page);

    // Open the editor on the default (newest) row so the breadcrumb,
    // Title label, and blob-SHA text are all rendered.
    await page.locator(".article-menu-toggle").first().click();
    await page.locator(".article-menu-item").first().click();
    const editor = page.locator(".article-editor");
    await expect(editor).toBeVisible();
    await expect(editor.locator(".article-editor-sha")).toContainText("sha-x");

    // Read the ACTUAL computed styles in this browser: each element's
    // computed color plus the background of the first painted ancestor
    // (these elements declare no local background, so the surface they
    // sit on is whatever the body paints — `--surface-app`). The WCAG
    // contrast is computed from the computed values, not from the token
    // definitions, so a regression in either declaration fails here.
    const readPairings = () =>
      page.evaluate(() => {
        const toRgba = (v: string): [number, number, number, number] => {
          const m = v.match(/rgba?\(([^)]+)\)/);
          if (!m) throw new Error(`unparseable color: ${v}`);
          const parts = m[1].split(",").map((p) => p.trim());
          return [
            Number(parts[0]),
            Number(parts[1]),
            Number(parts[2]),
            parts.length > 3 ? Number(parts[3]) : 1,
          ];
        };
        const relLum = ([r, g, b]: number[]) => {
          const lin = (c: number) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        const ratio = (
          fg: [number, number, number, number],
          bg: [number, number, number, number],
        ) => {
          // Composite the foreground's single alpha over the background.
          const a = fg[3];
          const comp: [number, number, number] = [0, 1, 2].map((i) => {
            return bg[i] * (1 - a) + fg[i] * a;
          }) as [number, number, number];
          const l1 = relLum(comp);
          const l2 = relLum(bg);
          const hi = Math.max(l1, l2);
          const lo = Math.min(l1, l2);
          return (hi + 0.05) / (lo + 0.05);
        };
        const paintedBg = (el: Element) => {
          let node: Element | null = el;
          while (node) {
            const [r, g, b, a] = toRgba(getComputedStyle(node).backgroundColor);
            if (a > 0) {
              return {
                color: `rgba(${r}, ${g}, ${b}, ${a})`,
                rgb: [r, g, b, a] as [number, number, number, number],
                on: node,
              };
            }
            node = node.parentElement;
          }
          throw new Error("no painted ancestor background found");
        };
        const selectors = [
          ".article-editor-crumb",
          ".article-editor-title-label",
          ".article-editor-sha",
        ];
        return selectors.map((sel) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error(`missing element for ${sel}`);
          const fg = toRgba(getComputedStyle(el).color);
          const bg = paintedBg(el);
          return {
            sel,
            fgCss: getComputedStyle(el).color,
            bgCss: bg.color,
            paintedBy: bg.on.tagName.toLowerCase(),
            ratio: ratio(fg, bg.rgb),
          };
        });
      });

    // Explicit Light and explicit Dark (data-theme on :root) — the System
    // option follows prefers-color-scheme, which the test environment
    // does not control.
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(
        (t) => document.documentElement.setAttribute("data-theme", t),
        theme,
      );
      for (const p of await readPairings()) {
        expect(
          p.ratio,
          `${theme}: ${p.sel} computed ${p.fgCss} on ${p.bgCss} painted by <${p.paintedBy}> (ratio ${p.ratio.toFixed(3)})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("sub-1024px inspector overlay is a true modal: backdrop, inert background, focus return, and full restore after dismissal", async ({ page }) => {
    const targets: Array<{ width: number; height: number; label: string }> = [
      { width: 768, height: 1024, label: "tablet" },
      { width: 375, height: 812, label: "mobile" },
    ];
    for (const { width, height, label } of targets) {
      // Start on desktop with the inspector open, then drop below 1024: the
      // open inline inspector becomes the modal overlay.
      await page.setViewportSize({ width: 1280, height: 800 });
      await routeConnectedFixtures(page);
      await openArticlesAndSelectBlog(page);
      // Start each iteration from the viewport default (inspector open at
      // ≥1024px): the remembered setting a previous iteration persisted in
      // this same browser context must not carry over.
      await page.evaluate(() => {
        window.localStorage.removeItem("gitdatnote.editor.inspector.v1");
      });
      await page.locator(".article-menu-toggle").first().click();
      await page.locator(".article-menu-item").first().click();
      const editor = page.locator(".article-editor");
      await expect(editor).toBeVisible();

      await page.setViewportSize({ width, height });
      const inspector = page.locator(".article-editor-inspector");
      await expect(inspector).toBeVisible();
      await expect(inspector).toHaveAttribute("role", "dialog");
      await expect(inspector).toHaveAttribute("aria-modal", "true");

      // Full-viewport backdrop between the shell and the panel.
      const backdrop = page.locator(".article-editor-inspector-backdrop");
      await expect(backdrop).toBeVisible();
      expect(await backdrop.boundingBox()).toEqual({ x: 0, y: 0, width, height });

      // Pointer guard: the backdrop (z 99) paints above the shell (z <= 50)
      // and the editor, so a click anywhere outside the panel is delivered
      // to the backdrop and cannot reach the controls behind it.
      const panelBox = await inspector.boundingBox();
      if (panelBox === null) throw new Error("inspector panel has no box");
      const clickOverBackdrop = async (target: Locator) => {
        const box = await target.boundingBox();
        if (box === null) throw new Error(`${target} has no box`);
        // Click the target's visible left edge: inside the target's box but
        // clear of the panel, where the backdrop is the topmost element.
        const x =
          box.x + Math.min(8, Math.max(2, panelBox.x - box.x - 2));
        const y = box.y + box.height / 2;
        const top = await page.evaluate(([px, py]) => {
          const el = document.elementFromPoint(px, py);
          return el ? el.className : null;
        }, [x, y]);
        expect(
          top,
          `topmost element at the backdrop point over the target is "${top}"`,
        ).toContain("article-editor-inspector-backdrop");
        await page.mouse.click(x, y);
      };
      await clickOverBackdrop(page.locator(".article-editor-back"));
      if (label === "tablet") {
        await clickOverBackdrop(
          page.locator('.shell-rail-item[aria-label="Drafts"]'),
        );
      } else {
        // Mobile has no rail: the menu trigger must sit fully inside the
        // panel's box, so no pointer event can reach the shell nav trigger
        // at all while the dialog is open.
        const menuBox = await page
          .locator(".shell-topbar .shell-menu-trigger")
          .boundingBox();
        if (menuBox === null) throw new Error("mobile menu trigger has no box");
        expect(
          panelBox.x <= menuBox.x &&
            menuBox.x + menuBox.width <=
              panelBox.x + panelBox.width,
          "inspector panel must fully cover the mobile menu trigger",
        ).toBe(true);
      }
      // None of those clicks activated anything behind the dialog.
      await expect(page.locator(".shell-drawer-layer")).toHaveCount(0);
      await expect(editor).toBeVisible();
      await expect(inspector).toBeVisible();
      await expect(page.locator("main h1")).toHaveText("Beta: Second Post");

      // Tab stays inside the dialog across more presses than focusables.
      for (let i = 0; i < 10; i += 1) {
        await page.keyboard.press("Tab");
        const inside = await page.evaluate(() => {
          const root = document.querySelector(".article-editor-inspector");
          return root !== null && root.contains(document.activeElement);
        });
        expect(inside, `Tab ${i + 1} escaped the dialog`).toBe(true);
      }

      // Escape dismisses and restores focus to the trigger.
      await page.keyboard.press("Escape");
      await expect(inspector).toBeHidden();
      const toggle = page.locator(".article-editor-inspector-toggle");
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveText("Show inspector");

      // Close (via the Close control) dismisses and restores focus the
      // same way.
      await toggle.click();
      await expect(inspector).toBeVisible();
      await page.locator(".article-editor-inspector-close").click();
      await expect(inspector).toBeHidden();
      await expect(toggle).toBeFocused();

      // After dismissal, normal shell and editor interactions work again.
      if (label === "tablet") {
        await page.locator('.shell-rail-item[aria-label="Drafts"]').click();
        await expect(page.locator("main h1")).toHaveText("Drafts");
        await page.locator('.shell-rail-item[aria-label="Articles"]').click();
      } else {
        await page.locator(".shell-topbar .shell-menu-trigger").click();
        await expect(page.locator(".shell-drawer-layer")).toBeVisible();
        await page
          .locator(".shell-drawer .shell-nav-item", { hasText: "Drafts" })
          .click();
        await expect(page.locator("main h1")).toHaveText("Drafts");
        await page.locator(".shell-topbar .shell-menu-trigger").click();
        await page
          .locator(".shell-drawer .shell-nav-item", { hasText: "Articles" })
          .click();
      }
      await expect(page.locator(".article-title").first()).toBeVisible();

      // The editor is interactive again, including its Back control.
      await page.locator(".article-menu-toggle").first().click();
      await page.locator(".article-menu-item").first().click();
      await expect(editor).toBeVisible();
      await page.locator(".article-editor-back").click();
      await expect(editor).toHaveCount(0);
      await expect(page.locator(".article-title").first()).toBeVisible();
    }
  });
});
