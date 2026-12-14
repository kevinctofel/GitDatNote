import { test, expect, type Page } from "@playwright/test";

/**
 * Task 5.3 — browser E2E coverage for onboarding completion and the
 * dashboard handoff.
 *
 * No site-configuration persistence endpoint exists in this codebase (the
 * server's route table 404s every unregistered /api/* route, state-changing
 * included; the API client exposes no configuration-save method; the
 * design-gitdatnote-ui delta spec names persistence "a future backend/API
 * dependency" and defines no contract for it). Task 5.3 therefore ships
 * the specified placeholder completion flow, and this spec verifies its
 * honesty end to end:
 *
 * 1. Completion happy path. A connected session with a valid readable
 *    selection reaches the summary ("You're ready"), whose configuration
 *    summary is a visual placeholder: it distinguishes the PROPOSED
 *    configuration from the repository's server-confirmed active content
 *    root and states that nothing is persisted (no endpoint exists). The
 *    summary offers a dedicated "Open the dashboard" continuation —
 *    distinct from the cancel and from the returning-user skip — and
 *    clicking it opens the REAL Articles dashboard through the app's
 *    guarded navigation path, with the selected repository retained and
 *    its article rows loaded through the (mocked) content API. The whole
 *    run issues no state-changing /api/* request and no request to any
 *    configuration-persistence-like path: no persistence is claimed or
 *    simulated.
 *
 * 2. Cancel at the summary. Canceling at the summary returns to the app
 *    shell with the shared repository selection retained (the selection
 *    is app state, not wizard state) — it never opens the Articles
 *    dashboard, issues no new API request, and implies no successful
 *    configuration.
 *
 * 3. Lost prerequisite. A signed-out session reaches only the Connect
 *    step: no completion control is offered and no state-changing request
 *    is issued. (The stale-selection and session-loss-at-summary guards
 *    are covered by the component tests: they require an authoritative
 *    list refresh mid-flow, which the production app only performs on its
 *    own reconciliation triggers — no test hook is added for it.)
 *
 * Every backend response is intercepted with `page.route` and answered
 * with a deterministic fixture shaped exactly like the production API
 * contract (same convention as `onboarding-wizard.spec.ts`,
 * `onboarding-error-recovery.spec.ts`, and `connection-flow.spec.ts`). No
 * production route, authentication bypass, fake editor, or test hook is
 * added; live GitHub credentials are unnecessary. Real layers: browser,
 * Vite dev server, React app, real API client, real interception. Mocked
 * layer: the GitHub-facing backend responses. The mocked responses are
 * contract-shaped evidence for the UI flow only — they are NOT evidence
 * that live persistence is implemented (no persistence endpoint exists).
 *
 * Every test also installs a hermetic catch-all route that intercepts,
 * blocks, and records ANY /api/* request that none of the intended
 * mocked routes matched; a test fails with the recorded request details
 * if one slipped through — in addition to the zero
 * configuration-persistence / zero state-changing assertions.
 *
 * Isolation is exact: every intended mock route matches the exact
 * expected API path (anchored regex) AND checks the expected method in
 * its handler — a request with a different method is never answered by
 * a mock; it falls through (`route.fallback()`) to the blocking
 * catch-all, which records it as an unexpected request. Route
 * registration and `route.abort()` / `route.fallback()` are awaited.
 */

const USER = { login: "octo-tester", name: "Octo Tester", avatarUrl: "" };

/** Two deterministic repositories in the exact `Repository` contract
 * shape (same fixture convention as the Task 5.1/5.2 specs): a read-only
 * owner-only repository and a writable blog whose content root the
 * server confirms. */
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
    contentRoot: "content/",
    canRead: true,
    canWrite: true,
    private: false,
  },
];

function sessionBody(): unknown {
  return { connected: true, user: USER, csrfToken: "e".repeat(64) };
}

/** Deterministic session route (404 = signed out). Matches the exact
 * expected API path; a non-GET request falls through to the blocking
 * catch-all. */
async function routeSession(page: Page, connected: boolean): Promise<void> {
  await page.route(/\/api\/session$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: connected ? 200 : 404,
      contentType: "application/json",
      body: connected ? JSON.stringify(sessionBody()) : "",
    });
  });
}

async function routeRepositories(page: Page, repos: unknown[] = REPOS): Promise<void> {
  await page.route(/\/api\/repositories$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(repos),
    });
  });
}

/** A readable read-only repository with NO server-confirmed content
 * root (empty) — for the newly-selected-repository coverage where the
 * summary must stay honest about a configuration the server has never
 * confirmed. */
const NOTE_REPOS = [
  ...REPOS,
  {
    owner: "octo-tester",
    name: "notes",
    contentRoot: "",
    canRead: true,
    canWrite: false,
    private: false,
  },
];

/** The Articles dashboard rows for the `notes` repository (same stateful
 * mock shape as `routeBlogContent`). */
async function routeNotesContent(page: Page): Promise<void> {
  const files: Record<string, string> = {
    "one.md": `---\ntitle: "One: Notes Post"\ndate: 2026-12-03\n---\n\nBody.`,
  };
  await page.route(/\/api\/repos\/octo-tester\/notes\/content\?path=.*$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    if (path === "") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          type: "directory",
          path: "",
          children: [{ name: "one.md", type: "file", sha: "sha-one", size: 64 }],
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
}

/** The Articles dashboard loads its rows through the (mocked) content
 * API: first the content-root listing, then each immediate Markdown child
 * by its content-root-relative name (same stateful mock as the Task 5.2
 * skip coverage). */
async function routeBlogContent(page: Page): Promise<void> {
  const files: Record<string, string> = {
    "alpha.md": `---\ntitle: "Alpha: First Post"\ndate: 2026-12-01\n---\n\nBody.`,
    "beta.md": `---\ntitle: "Beta: Second Post"\ndate: 2026-12-02\n---\n\nBody.`,
  };
  await page.route(/\/api\/repos\/octo-tester\/blog\/content\?path=.*$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    if (path === "") {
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
}

/** Records every /api/* request (method + path) the app issues. */
function trackApiRequests(page: Page): { requests: { method: string; path: string }[] } {
  const state = { requests: [] as { method: string; path: string }[] };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      state.requests.push({ method: request.method(), path: url.pathname + url.search });
    }
  });
  return state;
}

/** Assert the run issued no state-changing /api/* request and no request
 * to any configuration-persistence-like path (no endpoint exists, so
 * neither may be invented by the completion flow). */
function expectNoPersistenceTraffic(state: { requests: { method: string; path: string }[] }): void {
  const stateChanging = state.requests.filter((r) => r.method !== "GET");
  expect(stateChanging, `state-changing /api requests issued: ${JSON.stringify(stateChanging)}`).toEqual([]);
  const configLike = state.requests.filter((r) => /config|content-root|image/i.test(r.path));
  expect(configLike, `configuration-persistence-like requests issued: ${JSON.stringify(configLike)}`).toEqual([]);
}

/** Hermetic catch-all: intercepts, blocks, and records any /api/*
 * request that none of the intended mocked routes matched (the mocks
 * match exact method + path, so a wrong method or path lands here). It
 * is registered FIRST (Playwright invokes routes in reverse
 * registration order), so the specific routes always handle their own
 * requests and only truly unexpected ones reach here — with the
 * recorded method and URL as test-failure diagnostics. Registration and
 * `route.abort()` are awaited. */
async function blockUnexpectedApi(page: Page): Promise<{ unexpected: { method: string; url: string }[] }> {
  const state = { unexpected: [] as { method: string; url: string }[] };
  await page.route(/\/api\//, async (route) => {
    const request = route.request();
    state.unexpected.push({ method: request.method(), url: request.url() });
    await route.abort();
  });
  return state;
}

function expectNoUnexpectedApi(state: { unexpected: { method: string; url: string }[] }): void {
  expect(
    state.unexpected,
    `unexpected /api requests (blocked by the hermetic catch-all): ${JSON.stringify(state.unexpected)}`,
  ).toEqual([]);
}

test.describe("onboarding completion and dashboard handoff (task 5.3, browser E2E)", () => {
  test("a valid selection completes through an honest placeholder summary and opens the real Articles dashboard with the selection retained", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page);
    await routeBlogContent(page);
    const api = trackApiRequests(page);

    await page.goto("/");

    // Connected with repositories and no selection: the pre-selection
    // state offers the explicit setup entry point.
    await expect(
      page
        .getByRole("region", { name: "Repository content" })
        .getByText("Select a repository to view its content."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Set up your site" }).click();

    // The wizard's repository step: select the writable blog...
    await expect(
      page.getByRole("heading", { level: 2, name: "Choose a repository" }),
    ).toBeVisible();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();

    // ...Configure presents its server-confirmed root for confirmation...
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByLabel("Content root")).toHaveValue("content/");
    await page.getByRole("button", { name: "Next" }).click();

    // ...and the summary is the placeholder completion step. Its
    // configuration summary distinguishes the PROPOSED settings from the
    // server-confirmed active root and states that nothing is persisted —
    // no endpoint exists — with no saved/complete claim anywhere in the
    // panel.
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(summary).toContainText(/proposed/i);
    await expect(summary).not.toHaveText(/saved|complete/i);
    await expect(
      summary.getByText("no site-configuration persistence endpoint exists yet"),
    ).toBeVisible();
    await expect(summary.getByText("Content root (proposed)")).toBeVisible();
    await expect(summary.locator("dd", { hasText: /^content\/$/ })).toBeVisible();

    // The dedicated completion control is offered (the returning-user
    // skip is not on this step), and it is the only forward control.
    const complete = page.getByRole("button", { name: "Open the dashboard" });
    await expect(complete).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Continue to the dashboard" }),
    ).toHaveCount(0);

    // Completing opens the REAL Articles dashboard through the app's
    // guarded navigation path...
    await complete.click();
    await expect(page.getByRole("heading", { level: 2, name: "You're ready" })).toHaveCount(0);
    // ...with the selected repository retained...
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/blog");
    // ...and its article rows loaded through the (mocked) content API.
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(page.locator(".article-row", { hasText: "Alpha: First Post" })).toBeVisible();
    await expect(page.locator(".article-row", { hasText: "Beta: Second Post" })).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(2);

    // No persistence was claimed or simulated: no state-changing request,
    // no configuration-persistence-like request, for the whole run — and
    // no unexpected /api request at all.
    expectNoPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("canceling at the summary returns to the shell and implies no successful configuration", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();

    const callsBeforeCancel = api.requests.length;

    // Cancel at the summary is a cancel: the wizard closes and the shell
    // returns to its current state — the shared repository selection is
    // retained (selection is app state, not wizard state), but the
    // Articles screen is NOT activated, no content is loaded, and no new
    // API traffic is issued.
    await page.getByRole("button", { name: "Cancel setup" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toHaveCount(0);
    // Selection retained in the shared repository context...
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/blog");
    // ...but the shell shows the selected repository's pre-content state,
    // not the Articles dashboard.
    await expect(
      page
        .getByRole("region", { name: "Repository content" })
        .getByText("Repository content reading is not implemented yet"),
    ).toBeVisible();
    await expect(page.locator("#screen-articles-heading")).toHaveCount(0);
    expect(api.requests.length).toBe(callsBeforeCancel);

    // No completion control lingers, and nothing was written — and no
    // unexpected /api request at all.
    await expect(page.getByRole("button", { name: "Open the dashboard" })).toHaveCount(0);
    expectNoPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("a signed-out session reaches no completion control and issues no state-changing request", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, false);
    await routeRepositories(page);
    const api = trackApiRequests(page);

    await page.goto("/");

    // Signed out: the disconnected state offers the setup entry point and
    // the wizard starts (and stays) at the Connect step.
    await page.getByRole("button", { name: "Set up your site" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "Connect GitHub" }),
    ).toBeVisible();

    // The completion control is not offered for a lost prerequisite; the
    // only forward control is the disabled Next (the Connect button is the
    // action).
    await expect(page.getByRole("button", { name: "Open the dashboard" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();

    // No state-changing request, no configuration-persistence-like
    // request, and no unexpected /api request at all.
    expectNoPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("a proposed configuration different from the server-confirmed one stays a draft: the summary distinguishes the two, claims no persistence, and the dashboard loads through the existing configuration", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page);
    await routeBlogContent(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();

    // Configure: the user changes BOTH proposed values to values
    // different from the server-confirmed configuration...
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByLabel("Content root")).toHaveValue("content/");
    await page.getByLabel("Content root").fill("draft-articles/");
    await page.getByLabel("Image directory").fill("draft-assets/");
    await page.getByRole("button", { name: "Next" }).click();

    // ...and the summary distinguishes the ACTUAL proposed values from
    // the active server configuration and explicitly states that the
    // proposed configuration was not persisted (no endpoint exists).
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(summary.locator("dd", { hasText: /^draft-articles\/$/ })).toBeVisible();
    await expect(summary.locator("dd", { hasText: /^draft-assets\/$/ })).toBeVisible();
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "The repository's active content root on the server is",
    );
    await expect(summary.locator(".onboarding-active-root code")).toHaveText("content/");
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "the proposed settings have not been applied",
    );
    await expect(
      summary.getByText("no site-configuration persistence endpoint exists yet"),
    ).toBeVisible();
    await expect(summary).not.toHaveText(/saved|complete/i);

    // Completing opens the real Articles dashboard with the SAME
    // repository selected, and its rows load through the repository's
    // EXISTING (server-confirmed) configuration...
    await page.getByRole("button", { name: "Open the dashboard" }).click();
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/blog");
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(page.locator(".article-row", { hasText: "Alpha: First Post" })).toBeVisible();
    await expect(page.locator(".article-row", { hasText: "Beta: Second Post" })).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(2);

    // ...and the authoritative configuration remains unchanged: every
    // content request the dashboard issued targets the existing
    // configuration — none of them ever carried the proposed draft
    // values.
    const contentRequests = api.requests.filter((r) => r.path.includes("/content"));
    expect(contentRequests.length, "the dashboard issued no content requests").toBeGreaterThan(0);
    expect(
      contentRequests.filter((r) => /draft-articles|draft-assets/.test(r.path)),
      `content requests carrying the proposed (unpersisted) values: ${JSON.stringify(contentRequests)}`,
    ).toEqual([]);

    expectNoPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("a newly selected readable repository without a server-confirmed content root: the summary stays honest and the dashboard opens through the existing configuration", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page, NOTE_REPOS);
    await routeNotesContent(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();

    // A newly selected readable (read-only) repository whose
    // server-confirmed content root is empty...
    await page.getByRole("radio", { name: "octo-tester/notes" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByText("This repository is read-only for your account")).toBeVisible();

    // ...Configure presents an EMPTY proposed root (nothing
    // server-confirmed to pre-fill) and the shared-path validation gates
    // progression until a valid root is entered.
    await expect(page.getByLabel("Content root")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.getByLabel("Content root").fill("src/");
    await expect(page.getByRole("button", { name: "Next" })).toBeEnabled();
    await page.getByRole("button", { name: "Next" }).click();

    // The summary distinguishes the proposed draft from the (missing)
    // active server configuration and states that nothing has been
    // persisted.
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(summary.locator("dd", { hasText: /^src\/$/ })).toBeVisible();
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "The server has not confirmed a content root for this repository",
    );
    await expect(summary.locator(".onboarding-active-root")).toContainText("draft only");
    await expect(
      summary.getByText("no site-configuration persistence endpoint exists yet"),
    ).toBeVisible();
    await expect(summary).not.toHaveText(/saved|complete/i);

    // Completing opens the real Articles dashboard with this repository
    // selected, and its rows load through the repository's existing
    // configuration.
    await page.getByRole("button", { name: "Open the dashboard" }).click();
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/notes");
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(page.locator(".article-row", { hasText: "One: Notes Post" })).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(1);

    expectNoPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });
});
