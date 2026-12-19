import { test, expect, type Page } from "@playwright/test";

/**
 * Task 5.3 — browser E2E coverage for onboarding completion and the
 * dashboard handoff, now that the wizard persists the per-repository
 * content root.
 *
 * The onboarding wizard's Configure step pre-fills the server's effective
 * content root with its provenance (saved override vs. built-in default),
 * and a changed root is an UNSAVED change until the user saves it through
 * the documented settings endpoint:
 *
 * - `GET /api/repos/{owner}/{repo}/settings/content-root` → 200
 *   `{ contentRoot, source: "saved" | "default" }` (pure server state — no
 *   upstream call);
 * - `PUT /api/repos/{owner}/{repo}/settings/content-root` (X-CSRF-Token
 *   header) → 200 the persisted `{ contentRoot, source: "saved" }`, or 422
 *   `PATH_INVALID` for a rejected value (a failed save never writes).
 *
 * The summary labels the draft by its state — "(saved on the server)",
 * "(server default)", or "(unsaved)" — keeps it visually distinct from the
 * server's active root, and BLOCKS completion ("Open the dashboard") while
 * the draft is unsaved. The image directory remains PROPOSED only — it is
 * never persisted in this version.
 *
 * Coverage:
 *
 * 1. Completion happy path. A connected session with a valid readable
 *    selection reaches the summary ("You're ready"), whose configuration
 *    summary states the saved server root and the image directory's
 *    proposed-only status. The summary offers a dedicated "Open the
 *    dashboard" continuation — distinct from the cancel and from the
 *    returning-user skip — and clicking it opens the REAL Articles
 *    dashboard through the app's guarded navigation path, with the
 *    selected repository retained and its article rows loaded through the
 *    (mocked) content API. A run that performs no explicit save issues no
 *    state-changing /api/* request at all.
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
 * 4. Unsaved change. A content-root edit different from the server's
 *    active root is flagged "(unsaved)" in the summary, completion is
 *    blocked, and no state-changing request is issued until the user
 *    explicitly saves: the save goes out as the documented settings PUT
 *    (and only that), the summary then states the saved root, and the
 *    dashboard opens and loads through the saved configuration — no
 *    content request ever carries the proposed image-directory value.
 *
 * 5. Newly selected repository. A newly selected readable repository with
 *    no saved override opens with the built-in default pre-filled with
 *    "server default" provenance, completes, and loads its rows through
 *    the (mocked) content API.
 *
 * 6. Persistence across reload and repository switching. A saved content
 *    root survives a page reload (the fixture server state lives in the
 *    test module, mirroring server-side persistence), and switching back
 *    to a repository without an override reports the built-in default
 *    instead.
 *
 * Every backend response is intercepted with `page.route` and answered
 * with a deterministic fixture shaped exactly like the production API
 * contract (same convention as `onboarding-wizard.spec.ts`,
 * `onboarding-error-recovery.spec.ts`, and `connection-flow.spec.ts`). The
 * content-root settings fixture is a small STATEFUL mock: saved overrides
 * live in test-module state, the repositories list stamps the effective
 * root on every refresh, and the state survives page.reload() within a
 * test. No production route, authentication bypass, fake editor, or test
 * hook is added; live GitHub credentials are unnecessary. Real layers:
 * browser, Vite dev server, React app, real API client, real
 * interception. Mocked layer: the GitHub-facing backend responses.
 *
 * Every test also installs a hermetic catch-all route that intercepts,
 * blocks, and records ANY /api/* request that none of the intended
 * mocked routes matched; a test fails with the recorded request details
 * if one slipped through — in addition to the per-test assertions that
 * the only state-changing traffic is an explicit, documented save.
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
 * owner-only repository and a writable blog. The `contentRoot` values are
 * placeholders — every repositories-list response is stamped with the
 * fixture server's effective root for each repository. */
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

/**
 * The disposable "server" content-root state behind the mocked settings
 * endpoint. Mirrors the real server contract: a saved override wins, the
 * built-in default fills in otherwise, and the repositories list stamps
 * the effective root into each entry on every refresh. The state lives in
 * the test module, so it survives page.reload() within a test — the same
 * way server-side persistence would preserve it.
 */
const fixtureRoots: Record<string, { contentRoot: string; saved: boolean }> = {};

function fixtureRoot(
  owner: string,
  name: string,
): { contentRoot: string; saved: boolean } {
  const key = `${owner}/${name}`;
  if (!fixtureRoots[key]) {
    // The blog carries a saved override; every other repository in the
    // fixtures has none and reports the built-in default.
    fixtureRoots[key] =
      name === "blog"
        ? { contentRoot: "content/", saved: true }
        : { contentRoot: "src/posts", saved: false };
  }
  return fixtureRoots[key];
}

async function routeRepositories(page: Page, repos: unknown[] = REPOS): Promise<void> {
  await page.route(/\/api\/repositories$/, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const stamped = (repos as Array<Record<string, unknown>>).map((r) => ({
      ...r,
      contentRoot: fixtureRoot(String(r.owner), String(r.name)).contentRoot,
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(stamped),
    });
  });
}

/** The documented per-repository content-root settings endpoint: GET reads
 * the effective root with provenance (`source: "saved" | "default"`); PUT
 * persists a validated override (a rejected value never writes). No
 * upstream call is implied — pure server state. */
async function routeContentRootSetting(page: Page): Promise<void> {
  await page.route(/\/settings\/content-root$/, async (route) => {
    const req = route.request();
    const match = req.url().match(/\/api\/repos\/([^/]+)\/([^/]+)\/settings\/content-root$/);
    if (!match) {
      await route.fallback();
      return;
    }
    const [, owner, name] = match;
    const root = fixtureRoot(owner, name);
    if (req.method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          contentRoot: root.contentRoot,
          source: root.saved ? "saved" : "default",
        }),
      });
      return;
    }
    if (req.method() === "PUT") {
      const parsed = JSON.parse(req.postData() ?? "{}") as { contentRoot?: unknown };
      const next = typeof parsed.contentRoot === "string" ? parsed.contentRoot : "";
      if (next === "" || next.startsWith("/") || next.includes("\u0000")) {
        // Mirrors the real server contract for a locally rejected value:
        // the bare shared `ErrorDetail` body (422) before any persistence.
        await route.fulfill({
          status: 422,
          contentType: "application/json",
          body: JSON.stringify({
            code: "PATH_INVALID",
            message: "The requested path is not valid.",
            retryable: false,
            status: 422,
          }),
        });
        return;
      }
      root.contentRoot = next;
      root.saved = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ contentRoot: next, source: "saved" }),
      });
      return;
    }
    await route.fallback();
  });
}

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

/** A readable read-only repository with NO saved content-root override —
 * for the newly-selected-repository coverage where the summary must report
 * the built-in default provenance. */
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

/** The only configuration-adjacent path the app is allowed to touch: the
 * documented content-root settings endpoint (a read, or an explicit user
 * save). Any other configuration-like path — and any state-changing
 * request beyond the explicitly expected saves — is a failure. */
const SETTINGS_PATH = /\/api\/repos\/[^/]+\/[^/]+\/settings\/content-root$/;

function expectOnlyExpectedPersistenceTraffic(
  state: { requests: { method: string; path: string }[] },
  expectedStateChanging: { method: string; path: string }[] = [],
): void {
  const stateChanging = state.requests.filter((r) => r.method !== "GET");
  expect(
    stateChanging,
    `state-changing /api requests issued: ${JSON.stringify(stateChanging)}`,
  ).toEqual(expectedStateChanging);
  const configLike = state.requests.filter(
    (r) => !SETTINGS_PATH.test(r.path) && /config|content-root|image/i.test(r.path),
  );
  expect(
    configLike,
    `configuration-persistence-like requests issued: ${JSON.stringify(configLike)}`,
  ).toEqual([]);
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
    await routeContentRootSetting(page);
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

    // ...Configure presents the server's saved root for confirmation...
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByLabel("Content root")).toHaveValue("content/");
    await expect(page.getByText("Saved on the server: content/.")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();

    // ...and the summary is the completion step. Its configuration
    // summary labels the root by its state — saved on the server —
    // states the image directory's proposed-only status, and keeps the
    // draft distinct from the active root.
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(summary).toContainText(/proposed/i);
    await expect(
      summary.getByText("is not persisted in this version"),
    ).toBeVisible();
    await expect(summary.locator("dt", { hasText: /^Content root$/ })).toBeVisible();
    await expect(
      summary.locator("dd", { hasText: /^content\/ \(saved on the server\)$/ }),
    ).toBeVisible();
    await expect(
      summary.locator(".onboarding-active-root"),
    ).toContainText("The repository's active content root on the server is");
    await expect(summary.locator(".onboarding-active-root code")).toHaveText("content/");
    // An unedited saved root is not dirty: no save control is offered...
    await expect(
      summary.getByRole("button", { name: "Save content root" }),
    ).toHaveCount(0);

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

    // No explicit save happened: the only configuration-adjacent traffic
    // was the documented settings read — no state-changing request at all
    // for the whole run, and no unexpected /api request.
    expectOnlyExpectedPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("canceling at the summary returns to the shell and implies no successful configuration", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page);
    await routeContentRootSetting(page);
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
    expectOnlyExpectedPersistenceTraffic(api);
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
    expectOnlyExpectedPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("an unsaved content-root change blocks completion: the summary flags it, the save persists through the documented endpoint, and the dashboard opens with the saved configuration", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page);
    await routeContentRootSetting(page);
    await routeBlogContent(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();

    // Configure: the user changes the content root (and the image
    // directory) to values different from the server's active
    // configuration...
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByLabel("Content root")).toHaveValue("content/");
    await page.getByLabel("Content root").fill("draft-articles/");
    await page.getByLabel("Image directory").fill("draft-assets/");
    await page.getByRole("button", { name: "Next" }).click();

    // ...and the summary flags the draft as UNSAVED, keeps it distinct
    // from the server's active root, offers the explicit save, and
    // blocks completion until the change is saved.
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(
      summary.locator("dd", { hasText: /^draft-articles\/ \(unsaved\)$/ }),
    ).toBeVisible();
    await expect(summary.locator("dd", { hasText: /^draft-assets\/$/ })).toBeVisible();
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "The repository's active content root on the server is still",
    );
    await expect(summary.locator(".onboarding-active-root code")).toHaveText("content/");
    await expect(summary.locator(".onboarding-active-root")).toContainText(
      "the change above has not been saved yet",
    );
    await expect(
      summary.getByText("is not persisted in this version"),
    ).toBeVisible();
    await expect(
      summary.getByRole("button", { name: "Save content root" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Open the dashboard" })).toBeDisabled();

    // No state-changing request went out for the unsaved change — only
    // the documented settings read.
    expectOnlyExpectedPersistenceTraffic(api);

    // The user saves: the ONLY state-changing request is the documented
    // settings PUT, and the summary now states the saved root.
    await summary.getByRole("button", { name: "Save content root" }).click();
    await expect(
      summary.locator("dd", { hasText: /^draft-articles\/ \(saved on the server\)$/ }),
    ).toBeVisible();
    await expect(summary.locator(".onboarding-active-root")).not.toContainText("still");
    await expect(
      summary.locator(".onboarding-active-root code"),
    ).toHaveText("draft-articles/");
    await expect(
      summary.getByRole("button", { name: "Save content root" }),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open the dashboard" })).toBeEnabled();

    // Completing opens the real Articles dashboard with the SAME
    // repository selected, and its rows load through the saved
    // configuration...
    await page.getByRole("button", { name: "Open the dashboard" }).click();
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/blog");
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(page.locator(".article-row", { hasText: "Alpha: First Post" })).toBeVisible();
    await expect(page.locator(".article-row", { hasText: "Beta: Second Post" })).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(2);

    // ...and the image directory remained proposed only: no content
    // request ever carried the draft image path.
    expect(api.requests.filter((r) => r.path.includes("draft-assets"))).toEqual([]);

    // The only state-changing traffic for the whole run is the explicit,
    // documented save — and no unexpected /api request at all.
    expectOnlyExpectedPersistenceTraffic(api, [
      {
        method: "PUT",
        path: "/api/repos/octo-tester/blog/settings/content-root",
      },
    ]);
    expectNoUnexpectedApi(blocked);
  });

  test("a newly selected readable repository opens with its server default content root and an honest summary", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page, NOTE_REPOS);
    await routeContentRootSetting(page);
    await routeNotesContent(page);
    const api = trackApiRequests(page);

    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();

    // A newly selected readable (read-only) repository with NO saved
    // content-root override...
    await page.getByRole("radio", { name: "octo-tester/notes" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(
      page.getByRole("heading", { level: 2, name: "Configure the publishing site" }),
    ).toBeVisible();
    await expect(page.getByText("This repository is read-only for your account")).toBeVisible();

    // ...Configure pre-fills the server's effective root with its
    // built-in-default provenance; the user confirms it without editing.
    await expect(page.getByLabel("Content root")).toHaveValue("src/posts");
    await expect(page.getByText("The server is using the built-in default (src/posts) for this repository.")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();

    // The summary labels the root by its state (server default) and
    // states the image directory's proposed-only status.
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(
      summary.locator("dd", { hasText: /^src\/posts \(server default\)$/ }),
    ).toBeVisible();
    await expect(
      summary.locator(".onboarding-active-root"),
    ).toContainText("The repository's active content root on the server is");
    await expect(summary.locator(".onboarding-active-root code")).toHaveText("src/posts");
    await expect(
      summary.getByText("is not persisted in this version"),
    ).toBeVisible();

    // Completing opens the real Articles dashboard with this repository
    // selected, and its rows load through the repository's existing
    // configuration.
    await page.getByRole("button", { name: "Open the dashboard" }).click();
    await expect(page.locator("select#repository-select-sidebar")).toHaveValue("octo-tester/notes");
    await expect(page.locator("#screen-articles-heading")).toHaveText("Articles");
    await expect(page.locator(".article-row", { hasText: "One: Notes Post" })).toBeVisible();
    await expect(page.locator(".article-row:not(.article-row-skeleton)")).toHaveCount(1);

    // No save was needed or issued — and no unexpected /api request at
    // all.
    expectOnlyExpectedPersistenceTraffic(api);
    expectNoUnexpectedApi(blocked);
  });

  test("a saved content root survives reload and switching back to the repository reports the built-in default", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const blocked = await blockUnexpectedApi(page);
    await routeSession(page, true);
    await routeRepositories(page, NOTE_REPOS);
    await routeContentRootSetting(page);
    await routeBlogContent(page);
    const api = trackApiRequests(page);

    // Save "Articles" for the blog on the Configure step: success is
    // confirmed in place...
    await page.goto("/");
    await page.getByRole("button", { name: "Set up your site" }).click();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByLabel("Content root").fill("Articles");
    await page.getByRole("button", { name: "Save content root" }).click();
    await expect(page.getByText("Saved on the server: Articles.")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Save content root" }),
    ).toHaveCount(0);

    // ...and the summary presents the saved state.
    await page.getByRole("button", { name: "Next" }).click();
    const summary = page.locator(".onboarding-step-4");
    await expect(
      page.getByRole("heading", { level: 2, name: "You're ready" }),
    ).toBeVisible();
    await expect(
      summary.locator("dd", { hasText: /^Articles \(saved on the server\)$/ }),
    ).toBeVisible();

    // Reload: the app re-bootstraps from scratch (no selection state is
    // persisted by the app); the fixture server's saved override
    // survives, and the wizard reports it for the same repository.
    await page.reload();
    await expect(
      page
        .getByRole("region", { name: "Repository content" })
        .getByText("Select a repository to view its content."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Set up your site" }).click();
    await page.getByRole("radio", { name: "octo-tester/blog" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByLabel("Content root")).toHaveValue("Articles");
    await expect(page.getByText("Saved on the server: Articles.")).toBeVisible();

    // Switching back to a repository without an override reports the
    // built-in default provenance instead.
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("radio", { name: "octo-tester/notes" }).click();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByLabel("Content root")).toHaveValue("src/posts");
    await expect(page.getByText("The server is using the built-in default (src/posts) for this repository.")).toBeVisible();

    // The only state-changing traffic for the whole run is the explicit
    // save from before the reload — and no unexpected /api request at
    // all (the settings reads after the reload included).
    expectOnlyExpectedPersistenceTraffic(api, [
      {
        method: "PUT",
        path: "/api/repos/octo-tester/blog/settings/content-root",
      },
    ]);
    expectNoUnexpectedApi(blocked);
  });
});
