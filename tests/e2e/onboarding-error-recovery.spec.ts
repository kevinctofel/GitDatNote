import { test, expect, type Page } from "@playwright/test";

/**
 * Task 5.2 — browser E2E coverage for the onboarding error states and safe
 * onboarding UX:
 *
 * 1. The real `/error?reason=` retry path. The backend redirects failed
 *    authorization to `/error?reason=<safe-code>`; the app renders fixed,
 *    safe copy for the known code (raw query values are never shown) and a
 *    working retry that re-enters the connect flow with exactly one
 *    top-level navigation to `/api/auth/github/start`. The single reason
 *    that must NOT offer a retry is `auth_unconfigured` (sign-in is not
 *    configured on this instance, so retrying would only fail again) — the
 *    honest fallback there is the plain "Return to GitDatNote" link.
 *
 * 2. Empty-list recovery. A connected account whose authoritative
 *    repository list is empty lands on the "No repositories are available"
 *    state. The connected empty state offers the setup entry point; the
 *    wizard's repository step explains the possible missing GitHub App
 *    installation (the empty list cannot distinguish it from no repository
 *    granting read access) and offers a retry. Clicking Retry issues
 *    exactly one additional authorized repository fetch; resolving it with
 *    a repository recovers the list.
 *
 * Every backend response is intercepted with `page.route` and answered with
 * a deterministic fixture shaped exactly like the production API contract
 * (same convention as `onboarding-wizard.spec.ts` and
 * `connection-flow.spec.ts`). No production route, authentication bypass,
 * fake editor, or test hook is added; live GitHub credentials are
 * unnecessary. Real layers: browser, Vite dev server, React app, real API
 * client, real interception. Mocked layer: the GitHub-facing backend
 * responses.
 */

const USER = { login: "octo-tester", name: "Octo Tester", avatarUrl: "" };

/** Two deterministic repositories: a read-only one and a writable one, in
 * the exact `Repository` contract shape (same fixture as
 * `onboarding-wizard.spec.ts`). */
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

/** Deterministic session route (404 = signed out). */
async function routeSession(page: Page, connected: boolean): Promise<void> {
  await page.route(/\/api\/session/, (route) =>
    route.fulfill({
      status: connected ? 200 : 404,
      contentType: "application/json",
      body: connected ? JSON.stringify(sessionBody()) : "",
    }),
  );
}

test.describe("onboarding error states and recovery (task 5.2, browser E2E)", () => {
  test("a failed authorization at /error?reason= offers a working retry that re-enters the connect flow", async ({
    page,
  }) => {
    // The /error page renders before any shell, but the app still probes the
    // session (hook order) — answer it deterministically.
    await routeSession(page, false);

    // Count the real connect-flow navigations the retry performs.
    let startCalls = 0;
    await page.route(/\/api\/auth\/github\/start/, (route) => {
      startCalls += 1;
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>OAuth sign-in (intercepted)</body></html>",
      });
    });

    await page.goto("/error?reason=consent_denied");

    // The fixed copy for a canceled/denied authorization is shown — the raw
    // query value is never rendered.
    await expect(
      page.getByRole("heading", { name: "GitHub sign-in problem" }),
    ).toBeVisible();
    await expect(
      page.getByRole("alert"),
    ).toHaveText(
      "GitHub sign-in was not completed. You can try again whenever you are ready.",
    );

    // The retry action replaces the plain return link and starts a fresh
    // sign-in with exactly one top-level navigation.
    const retry = page.getByRole("button", { name: "Try connecting again" });
    await expect(retry).toBeVisible();
    await expect(page.locator('a[href="/"]')).toHaveCount(0);

    await retry.click();
    await page.waitForURL(/\/api\/auth\/github\/start$/);
    expect(startCalls).toBe(1);
  });

  test("an unconfigured sign-in at /error?reason= offers no retry and only the return link", async ({
    page,
  }) => {
    // Retrying an unconfigured sign-in would only fail again, so the honest
    // fallback is the plain return link — no retry action is offered.
    await routeSession(page, false);

    let startCalls = 0;
    await page.route(/\/api\/auth\/github\/start/, (route) => {
      startCalls += 1;
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>OAuth sign-in (intercepted)</body></html>",
      });
    });

    await page.goto("/error?reason=auth_unconfigured");

    await expect(
      page.getByRole("heading", { name: "GitHub sign-in problem" }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveText(
      "GitHub sign-in is not configured for this GitDatNote instance, so it cannot be started right now.",
    );

    // No retry action; only the plain return link.
    await expect(
      page.getByRole("button", { name: "Try connecting again" }),
    ).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Return to GitDatNote" })).toBeVisible();
    expect(startCalls).toBe(0);
  });

  test("an empty repository list offers recovery through the wizard, and Retry re-checks the real list", async ({
    page,
  }) => {
    await routeSession(page, true);

    // The authoritative repository list is empty until the retry re-checks
    // it. Stateful (not index-based) so the dev StrictMode double-mount
    // still sees the empty list, and only the retry resolves it.
    let empty = true;
    let repoCalls = 0;
    await page.route(/\/api\/repositories/, (route) => {
      repoCalls += 1;
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(empty ? [] : REPOS),
      });
    });

    await page.goto("/");

    // Connected, but no repositories: the empty state is shown, and the
    // recovery entry point (the setup wizard) is offered from it. (Scoped to
    // the content region — the shell's sidebar repeats the same sentence in
    // its own empty state.)
    await expect(
      page
        .getByRole("region", { name: "Repository content" })
        .getByText("No repositories are available for your account."),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Set up your site" })
      .click();

    // The wizard's repository step explains the empty list honestly (a
    // missing GitHub App installation and no repository granting read
    // access both produce the same empty list) and offers a retry.
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toBeVisible();
    await expect(
      page.getByText("The GitDatNote GitHub App may not be installed"),
    ).toBeVisible();
    await expect(page.getByText("no repository grants it read access")).toBeVisible();

    const retry = page.getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    const callsBeforeRetry = repoCalls;

    // Retry issues exactly one additional authorized repository fetch...
    empty = false;
    await retry.click();

    // ...and resolving it with a repository recovers the list.
    await expect(page.locator(".onboarding-repo-name")).toHaveCount(2);
    expect(
      await page.locator(".onboarding-repo-name").allTextContents(),
    ).toEqual(["octo-tester", "octo-tester/blog"]);
    expect(repoCalls).toBe(callsBeforeRetry + 1);

    // The recovered list is usable: the access labels state the real
    // capability of each repository.
    await expect(
      page
        .locator("li.onboarding-repo-option")
        .filter({ hasText: /read-only/ })
        .first(),
    ).toBeVisible();
    await expect(
      page
        .locator("li.onboarding-repo-option")
        .filter({ hasText: /read & write|writable/ })
        .first(),
    ).toBeVisible();
  });
});

/** Deterministic repositories for the returning-user skip coverage: a
 * readable configured repository (server-confirmed content root) and a
 * readable unconfigured one (empty content root). */
const RETURNING_REPOS = [
  {
    owner: "octo-tester",
    name: "blog",
    contentRoot: "content/",
    canRead: true,
    canWrite: true,
    private: false,
  },
  {
    owner: "octo-tester",
    name: "unconfigured",
    contentRoot: "",
    canRead: true,
    canWrite: true,
    private: false,
  },
];

test.describe("onboarding returning-user skip (task 5.2, browser E2E)", () => {
  test("a configured readable selection offers the skip, and it opens the real Articles dashboard with the selection kept", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await routeSession(page, true);
    await page.route(/\/api\/repositories/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(RETURNING_REPOS),
      }),
    );
    // The Articles dashboard loads its rows through the (mocked) content
    // API: first the content-root listing, then each immediate Markdown
    // child by its content-root-relative name.
    const files: Record<string, string> = {
      "alpha.md": `---\ntitle: "Alpha: First Post"\ndate: 2026-12-01\n---\n\nBody.`,
      "beta.md": `---\ntitle: "Beta: Second Post"\ndate: 2026-12-02\n---\n\nBody.`,
    };
    await page.route(/\/api\/repos\/octo-tester\/blog\/content\?path=/, async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path") ?? "";
      if (path === "") {
        // Directory listing shape per the shared content API contract.
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "directory",
            path: "",
            children: [
              { name: "alpha.md", type: "file", sha: "sha-alpha", size: 64 },
              { name: "beta.md", type: "file", sha: "sha-beta", size: 64 },
              { name: "images", type: "dir", sha: "sha-images", size: 0 },
            ],
          }),
        });
        return;
      }
      const content = files[path];
      if (content === undefined) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "PATH_NOT_FOUND", message: `No file at ${path}` },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "file",
          path,
          content,
          sha: `sha-${path}`,
          size: content.length,
        }),
      });
    });

    await page.goto("/");

    // Connected with repositories and no selection: the pre-selection state
    // offers the explicit setup entry point.
    await expect(
      page
        .getByRole("region", { name: "Repository content" })
        .getByText("Select a repository to view its content."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Set up your site" }).click();

    // The wizard's repository step offers the skip for the configured
    // readable selection, and keeps explicit setup reachable: the Next
    // control is still offered alongside the skip.
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toBeVisible();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await expect(page.getByText("The server's active content root for this repository is")).toBeVisible();
    const skip = page.getByRole("button", { name: "Continue to the dashboard" });
    await expect(skip).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeVisible();

    // The skip is a dedicated guarded continuation, separate from the
    // cancel: it closes onboarding and activates the real Articles screen
    // through the app's guarded navigation path, with the shared
    // repository selection retained.
    await skip.click();

    // The wizard leaves...
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toHaveCount(0);
    // ...the shell returns with the selected repository retained...
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/blog");
    // ...and the real Articles dashboard is active, with its rows loaded
    // through the mocked content API routes.
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(
      page.locator(".article-row", { hasText: "Alpha: First Post" }),
    ).toBeVisible();
    await expect(
      page.locator(".article-row", { hasText: "Beta: Second Post" }),
    ).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(2);
  });

  test("a readable selection without a confirmed content root offers no skip and continues the normal flow", async ({ page }) => {
    await routeSession(page, true);
    await page.route(/\/api\/repositories/, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(RETURNING_REPOS),
      }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toBeVisible();

    // The unconfigured repository is readable but has no server-confirmed
    // content root, so it is not a returning-user selection: no skip is
    // offered, and the normal setup flow continues (Next advances to
    // Configure with an empty proposed root).
    await page.getByRole("radio", { name: "octo-tester/unconfigured" }).click();
    await expect(
      page.getByRole("button", { name: "Continue to the dashboard" }),
    ).toHaveCount(0);
    await expect(page.getByText("The server's active content root for this repository is")).toHaveCount(0);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByLabel("Content root")).toHaveValue("");
  });
});
