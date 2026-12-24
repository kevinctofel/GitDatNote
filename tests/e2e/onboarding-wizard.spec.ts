import { test, expect, type Page } from "@playwright/test";

/**
 * Task 5.1 — browser E2E coverage for the four-step GitHub onboarding flow,
 * reached through the app's existing disconnected / no-repository entry
 * points (the "Set up your site" action each view offers).
 *
 * The wizard is a takeover opened from the existing views — the
 * DisconnectedView ("not connected") and the ConnectedView (connected, no
 * repository selected) each offer a "Set up your site" action. These tests
 * drive that real entry point; they do not assume the wizard is the default
 * view. Every backend response is intercepted with `page.route` and answered
 * with a deterministic fixture shaped exactly like the production API
 * contract:
 *
 * - `GET /api/session` → 200 `{ connected: true, user, csrfToken }` (or 404
 *   for the signed-out state);
 * - `GET /api/repositories` → 200 `Repository[]` (owner, name, canRead,
 *   canWrite, …);
 * - `GET /api/repos/{owner}/{repo}/settings/content-root` → 200 the
 *   documented content-root settings read (the fixture has no saved
 *   overrides, so every repository reports the built-in default);
 * - the OAuth start navigation (`/api/auth/github/start`) is answered with a
 *   local, labeled page so no real GitHub network call ever happens.
 *
 * No production route, authentication bypass, fake editor, or test hook is
 * added. Real layers: browser, Vite dev server, React app, real API client,
 * real interception. Mocked layer: the GitHub-facing backend responses.
 */

const USER = { login: "octo-tester", name: "Octo Tester", avatarUrl: "" };

/** Two deterministic repositories: a read-only one and a writable one, in the
 * exact `Repository` contract shape. `name` is empty for the first so the
 * "octo-tester" (owner-only) label and the "octo-tester/blog" label are
 * distinguishable. `contentRoot` is the server-stamped effective root
 * (the built-in default — no saved override exists in this fixture). */
const REPOS = [
  {
    owner: "octo-tester",
    name: "",
    contentRoot: "src/posts",
    canRead: true,
    canWrite: false,
    private: false,
  },
  {
    owner: "octo-tester",
    name: "blog",
    contentRoot: "src/posts",
    canRead: true,
    canWrite: true,
    private: false,
  },
];

function sessionBody(): unknown {
  return { connected: true, user: USER, csrfToken: "e".repeat(64) };
}

async function routeSession(
  page: Page,
  connected: boolean,
): Promise<void> {
  await page.route(/\/api\/session/, (route) =>
    route.fulfill({
      status: connected ? 200 : 404,
      contentType: "application/json",
      body: connected ? JSON.stringify(sessionBody()) : "",
    }),
  );
}

async function routeRepos(page: Page): Promise<void> {
  await page.route(/\/api\/repositories/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(REPOS),
    }),
  );
}

/** The documented per-repository content-root settings read: the fixture
 * has no saved overrides, so every repository reports the built-in default.
 * (The settings endpoint is pure server state — no upstream call implied.) */
async function routeContentRootSetting(page: Page): Promise<void> {
  await page.route(/\/settings\/content-root$/, (route) => {
    if (route.request().method() !== "GET") {
      return route.abort();
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ contentRoot: "src/posts", source: "default" }),
    });
  });
}

function trackApiRequests(page: Page): { calls: { method: string; path: string }[] } {
  const state = { calls: [] as { method: string; path: string }[] };
  page.on("request", (request) => {
    if (request.url().includes("/api/")) {
      state.calls.push({
        method: request.method(),
        path: new URL(request.url()).pathname,
      });
    }
  });
  return state;
}

/** Open the four-step setup wizard from whichever view is shown, via its
 * "Set up your site" entry action. Awaited so the entry point exists. */
async function openWizard(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Set up your site" }).click();
}

/** Assert the current step is the given step (by its step heading). */
async function expectStep(page: Page, title: string): Promise<void> {
  await expect(
    page.getByRole("heading", { level: 2, name: title }),
  ).toBeVisible();
}

test.describe("four-step GitHub onboarding (task 5.1, browser E2E)", () => {
  test("a connected user proceeds from Connect to the repository step after a server-confirmed OAuth return", async ({
    page,
  }) => {
    // The session is authoritative: 404 until the OAuth return completes,
    // 200 after. The repository list is served for the connected state.
    let connected = false;
    await page.route(/\/api\/session/, (route) =>
      route.fulfill({
        status: connected ? 200 : 404,
        contentType: "application/json",
        body: connected ? JSON.stringify(sessionBody()) : "",
      }),
    );
    await routeRepos(page);

    await page.goto("/");
    // Disconnected: open the setup wizard from the disconnected view.
    await openWizard(page);
    await expectStep(page, "Connect GitHub");

    // The OAuth start is a top-level navigation the test intercepts with a
    // local labeled page (no real GitHub call).
    await page.route(/\/api\/auth\/github\/start/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>OAuth sign-in (intercepted)</body></html>",
      }),
    );
    await page.locator(".onboarding-connect-button").click();

    // The OAuth return completes on the origin. The server's next session
    // probe is authoritative — the client does not invent a session. The
    // short-lived onboarding intent (set when Connect started the OAuth
    // navigation) resumes the wizard at "Choose a repository" automatically,
    // so no manual reopen is needed.
    connected = true;
    await page.goto("/");
    await expectStep(page, "Choose a repository");

    // The authoritative repository list drives the step (owner/name labels).
    expect(
      await page.locator(".onboarding-repo-name").allTextContents(),
    ).toEqual(["octo-tester", "octo-tester/blog"]);
  });

  test("a returning connected user starts at the repository step with honest read-only and writable labels", async ({
    page,
  }) => {
    await routeSession(page, true);
    await routeRepos(page);

    await page.goto("/");
    // Connected, no repository selected: the setup entry point is offered.
    await openWizard(page);
    await expectStep(page, "Choose a repository");

    expect(
      await page.locator(".onboarding-repo-name").allTextContents(),
    ).toEqual(["octo-tester", "octo-tester/blog"]);
    await expect(
      page.getByRole("radio", { name: /octo-tester/ }).first(),
    ).toBeVisible();
    // The access labels state the real capability of each repository.
    const readonlyOption = page
      .locator("li.onboarding-repo-option")
      .filter({ hasText: /read-only/ });
    const writableOption = page
      .locator("li.onboarding-repo-option")
      .filter({ hasText: /read & write|writable/ });
    await expect(readonlyOption.first()).toBeVisible();
    await expect(writableOption.first()).toBeVisible();
  });

  test("invalid content-root and image-directory input blocks progression and issues no state-changing request", async ({
    page,
  }) => {
    await routeSession(page, true);
    await routeRepos(page);
    await routeContentRootSetting(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // The server's effective root is pre-filled for confirmation...
    await expect(
      page.locator('input#onboarding-content-root'),
    ).toHaveValue("src/posts");

    // An absolute content root is rejected by the shared path rules.
    await page.locator('input#onboarding-content-root').fill("/");
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeDisabled();
    await expect(
      page.locator("#onboarding-content-root-help"),
    ).toBeVisible();

    // A traversal image directory is rejected too.
    await page.locator('input#onboarding-image-dir').fill("../");
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeDisabled();
    await expect(
      page.locator("#onboarding-image-dir-error"),
    ).toBeVisible();

    // The settings read is the only configuration-adjacent request the
    // wizard issues; with invalid input no state-changing request goes out.
    expect(
      api.calls.filter((c) => c.method !== "GET"),
      `state-changing /api requests issued: ${JSON.stringify(api.calls)}`,
    ).toEqual([]);
  });

  test("the summary flags an unsaved content-root change, keeps it distinct from the active root, and blocks completion until it is saved", async ({
    page,
  }) => {
    await routeSession(page, true);
    await routeRepos(page);
    await routeContentRootSetting(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    // The first radio is the read-only owner-only repository: an edit there
    // can never be saved, which is exactly what the summary must explain.
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // A valid relative root different from the server's active one.
    await page.locator('input#onboarding-content-root').fill("content");
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "You're ready");

    // The summary is honest: the draft is labeled unsaved and kept distinct
    // from the server's active root...
    const summary = page.locator(".onboarding-step-4");
    await expect(summary.locator("dd", { hasText: /^content \(unsaved\)$/ })).toBeVisible();
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "The repository's active content root on the server is still",
    );
    await expect(summary.locator(".onboarding-active-root code")).toHaveText("src/posts");
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "has not been saved yet",
    );
    // ...the read-only repository cannot save it, and the image directory
    // remains proposed only.
    await expect(summary).toContainText(/proposed/i);
    await expect(summary.getByText("You don't have write access to this repository")).toBeVisible();
    // Completion is blocked until the draft is saved or reverted.
    await expect(page.getByRole("button", { name: "Open the dashboard" })).toBeDisabled();

    // No state-changing request was sent for the unsaved change — only the
    // documented settings read.
    expect(
      api.calls.filter((c) => c.method !== "GET"),
      `state-changing /api requests issued: ${JSON.stringify(api.calls)}`,
    ).toEqual([]);
  });

  test("the layout stays usable at 320px viewport width", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await routeSession(page, true);
    await routeRepos(page);
    await routeContentRootSetting(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // The step 3 fields and controls remain reachable at 320px (stacked).
    await expect(
      page.locator('input#onboarding-content-root'),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeVisible();
  });

  test("a repository without read access cannot be used to bypass the authorization prerequisites (task 7.3)", async ({
    page,
  }) => {
    await routeSession(page, true);
    // A deterministic list mixing a readable writable repository with one
    // the account cannot read at all — a valid, nonempty repository
    // identity (v1 review item 1): octo-tester/restricted. The shared
    // fixture has no unreadable repository, so this test routes its own
    // list. The recovery refresh serves the SAME identity with read access
    // restored; a release gate holds that refresh in flight so "Next
    // remains blocked until readable access is confirmed" is observed
    // deterministically — no fixed sleeps.
    const RESTRICTED = {
      owner: "octo-tester",
      name: "restricted",
      contentRoot: "src/posts",
      canRead: false,
      canWrite: false,
      private: false,
    };
    const READABLE = {
      owner: "octo-tester",
      name: "blog",
      contentRoot: "src/posts",
      canRead: true,
      canWrite: true,
      private: false,
    };
    let listCalls = 0;
    let releaseRefresh: () => void = () => {};
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    await page.route(/\/api\/repositories/, async (route) => {
      listCalls += 1;
      const repos =
        listCalls === 1
          ? [RESTRICTED, READABLE]
          : [{ ...RESTRICTED, canRead: true }, READABLE];
      if (listCalls > 1) await refreshGate;
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(repos),
      });
    });
    const api = trackApiRequests(page);
    await routeContentRootSetting(page);
    // v1 review item 3 (task 7.2 fixture-isolation pattern): the awaited
    // catch-all is registered AFTER the fixtures above, so Playwright
    // consults it FIRST (routes match in reverse registration order; these
    // specs register no beforeEach fixtures). The exact fixture paths
    // delegate via route.fallback() to those earlier handlers; every other
    // /api/ request is recorded and blocked, so no unexpected API call can
    // escape detection.
    const unexpected: string[] = [];
    const mutations: string[] = [];
    await page.route(/\/api\//, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const key = `${method} ${url.pathname}${url.search}`;
      if (method !== "GET" && method !== "HEAD") {
        mutations.push(key);
        await route.abort("blockedbyclient");
        return;
      }
      if (
        url.pathname === "/api/session" ||
        url.pathname === "/api/repositories" ||
        /\/settings\/content-root$/.test(url.pathname)
      ) {
        await route.fallback();
        return;
      }
      unexpected.push(key);
      await route.abort("blockedbyclient");
    });

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");

    // The unreadable repository is listed honestly under its real identity
    // with a "no access" badge — never presented as usable.
    const restrictedOption = page
      .locator("li.onboarding-repo-option")
      .filter({ hasText: "octo-tester/restricted" });
    await expect(restrictedOption).toBeVisible();
    await expect(restrictedOption).toContainText("no access");

    // Selecting it explicitly selects the radio, and progression stays
    // gated: Next remains disabled because read access is unavailable
    // (selectedRepoConfirmed requires a confirmed read permission).
    const restrictedRadio = restrictedOption.getByRole("radio");
    await restrictedRadio.check();
    await expect(restrictedRadio).toBeChecked();
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeDisabled();

    // The access-revoked explanation and guidance are displayed with the
    // provider's existing recovery control — the same authorized refresh
    // the load-failure banner uses, issuing exactly one more
    // GET /api/repositories. No new endpoint, no authorization bypass.
    const revoked = page.locator(".onboarding-access-revoked");
    await expect(revoked).toBeVisible();
    await expect(revoked).toContainText("no longer has read access to");
    await expect(revoked).toContainText("octo-tester/restricted");
    await expect(revoked).toContainText("then refresh the list");
    const refreshButton = revoked.getByRole("button", {
      name: "Refresh repository list",
    });

    // Restore read access for the SAME repository identity through the
    // displayed refresh control. While the refreshed list is in flight the
    // selection is unconfirmed (status "loading"), so Next stays blocked.
    await refreshButton.click();
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeDisabled();

    // The refreshed list confirms read access for octo-tester/restricted —
    // the provider adopts changed permissions for the same owner/name —
    // and only then does progression unlock and the alert clear.
    releaseRefresh();
    await expect(
      page.getByRole("button", { name: "Next" }),
    ).toBeEnabled();
    await expect(revoked).toHaveCount(0);
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // Reads only: the initial list plus exactly the one recovery refresh,
    // every observed API call a GET, nothing unexpected, and no
    // state-changing request anywhere. This test stops at the Configure
    // step — Configure is the wizard's step, NOT the Articles dashboard.
    // The actual dashboard handoff and saved content-root configuration
    // are verified by tests/e2e/onboarding-completion.spec.ts ("a valid
    // selection completes ... and opens the real Articles dashboard with
    // the selection retained"; "an unsaved content-root change blocks
    // completion: ... the dashboard opens with the saved configuration") —
    // referenced, not duplicated.
    expect(api.calls.every((call) => call.method === "GET")).toBe(true);
    expect(
      api.calls.filter((call) => call.path === "/api/repositories"),
    ).toHaveLength(2);
    expect(unexpected, "no unexpected API requests").toEqual([]);
    expect(mutations, "no mutations").toEqual([]);
  });

  test("keyboard focus follows step changes", async ({ page }) => {
    await routeSession(page, true);
    await routeRepos(page);
    await routeContentRootSetting(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // Tab to the content-root field, fill it, then tab to Next and submit.
    let contentFocused = false;
    for (let i = 0; i < 30 && !contentFocused; i += 1) {
      await page.keyboard.press("Tab");
      contentFocused = await page.evaluate(
        () =>
          document.activeElement?.id === "onboarding-content-root" ?? false,
      );
    }
    expect(
      contentFocused,
      "tab order must reach the content-root field",
    ).toBe(true);
    // Replace the pre-filled server root with a valid relative one.
    await page.locator('input#onboarding-content-root').press("ControlOrMeta+a");
    await page.keyboard.type("content");

    // Tab once more, repeatedly, to reach the Next control (focus order within
    // the step runs through the fields and actions).
    let nextFocused = false;
    for (let i = 0; i < 30 && !nextFocused; i += 1) {
      await page.keyboard.press("Tab");
      nextFocused = await page.evaluate(() => {
        const el = document.activeElement;
        return el instanceof HTMLButtonElement && el.textContent === "Next";
      });
    }
    expect(nextFocused, "focus should land on the Next control").toBe(true);
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "You're ready");

    // After the step change, focus moves into the new step (its heading).
    const focusInSummary = await page.evaluate(() => {
      const el = document.activeElement;
      return el?.id === "onboarding-step-4" ?? false;
    });
    expect(focusInSummary, "focus should move to the summary step").toBe(true);
  });
});
