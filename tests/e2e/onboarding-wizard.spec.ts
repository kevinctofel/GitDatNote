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
 * distinguishable. */
const REPOS = [
  {
    owner: "octo-tester",
    name: "",
    contentRoot: "",
    canRead: true,
    canWrite: false,
    private: false,
  },
  {
    owner: "octo-tester",
    name: "blog",
    contentRoot: "",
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

function trackApiRequests(page: Page): { paths: string[] } {
  const state = { paths: [] as string[] };
  page.on("request", (request) => {
    if (request.url().includes("/api/")) {
      state.paths.push(new URL(request.url()).pathname);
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

  test("invalid content-root and image-directory input blocks progression and issues no persistence request", async ({
    page,
  }) => {
    await routeSession(page, true);
    await routeRepos(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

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

    // No site-configuration persistence request was issued.
    expect(
      api.paths.some((p) => p.includes("content-root") || p.includes("image")),
    ).toBe(false);
  });

  test("the summary distinguishes proposed settings from the active configuration and makes no setup-saved claim", async ({
    page,
  }) => {
    await routeSession(page, true);
    await routeRepos(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await openWizard(page);
    await expectStep(page, "Choose a repository");
    await page.getByRole("radio", { name: /octo-tester/ }).first().check();
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "Configure the publishing site");

    // Valid input (relative content root, default image directory) advances.
    await page.locator('input#onboarding-content-root').fill("content");
    await page.getByRole("button", { name: "Next" }).click();
    await expectStep(page, "You're ready");

    // The summary is honest: proposed settings are distinguished from the
    // active server configuration, and no "saved"/"complete" claim appears.
    const summary = page.locator(".onboarding-step-4");
    await expect(summary).toContainText(/proposed/i);
    await expect(summary).not.toHaveText(/saved|complete/i);

    // No persistence request was sent for the proposed configuration.
    expect(
      api.paths.some((p) => p.includes("content-root") || p.includes("image")),
    ).toBe(false);
  });

  test("the layout stays usable at 320px viewport width", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await routeSession(page, true);
    await routeRepos(page);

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

  test("keyboard focus follows step changes", async ({ page }) => {
    await routeSession(page, true);
    await routeRepos(page);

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
