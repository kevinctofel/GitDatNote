// @vitest-environment happy-dom
/**
 * Task 5.1 — OnboardingWizard component coverage.
 *
 * These drive the four-step onboarding wizard against a mocked `ApiClient`
 * and a real `RepositoryProvider`, asserting the server-confirmed
 * progression, the truthful repository listing, the shared-path-rule
 * validation, and the honest proposed-versus-active settings (with no
 * invented persistence). The app-level flow (OAuth return, the
 * /error?reason= retry path, empty-list recovery) is covered by the
 * Playwright specs.
 */
import { useEffect } from "react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryProvider, useRepository } from "../../src/web/repo-context";
import { OnboardingWizard } from "../../src/web/components/OnboardingWizard";
import { validateContentPath } from "../../src/shared/validate";
import { ApiError } from "../../src/web/api";
import type { ApiClient } from "../../src/web/api";
import { errorDetail } from "../../src/shared/errors";
import type { ContentRootSetting, Repository } from "../../src/shared/types";
import type { SessionState } from "../../src/web/types";
import { flush, mount, rerender, type Mounted } from "./test-utils";

/** Loose seed of the `ApiClient` methods the wizard exercises. */
type ClientSeed = {
  getSession?: () => Promise<SessionState>;
  connectGithub?: () => string;
  listRepositories?: () => Promise<Repository[]>;
  getContentRoot?: (owner: string, repo: string) => Promise<ContentRootSetting>;
  saveContentRoot?: (
    owner: string,
    repo: string,
    contentRoot: string,
    csrfToken: string,
  ) => Promise<ContentRootSetting>;
  createContent?: (owner: string, path: string, content: string) => Promise<{ sha: string }>;
  updateContent?: (owner: string, path: string, content: string, sha: string) => Promise<{ sha: string }>;
  renameContent?: (owner: string, from: string, to: string, sha: string) => Promise<{ sha: string }>;
};

function makeClient(seed: ClientSeed): ApiClient {
  const getSession = vi.fn(seed.getSession ?? (() => Promise.resolve({ connected: false, user: null })));
  const connectGithub = vi.fn(seed.connectGithub ?? (() => "about:blank"));
  const listRepositories = vi.fn(seed.listRepositories ?? (() => Promise.resolve([])));
  const getContentRoot = vi.fn(seed.getContentRoot ?? (() => Promise.reject(new Error("getContentRoot not seeded"))));
  const saveContentRoot = vi.fn(seed.saveContentRoot ?? (() => Promise.reject(new Error("saveContentRoot not seeded"))));
  const createContent = vi.fn(seed.createContent ?? (() => Promise.resolve({ sha: "" })));
  const updateContent = vi.fn(seed.updateContent ?? (() => Promise.resolve({ sha: "" })));
  const renameContent = vi.fn(seed.renameContent ?? (() => Promise.resolve({ sha: "" })));
  return {
    getSession,
    connectGithub,
    listRepositories,
    getContentRoot,
    saveContentRoot,
    createContent,
    updateContent,
    renameContent,
  } as unknown as ApiClient;
}

const noop = () => undefined;

/** Test probe: captures the provider's `retry` callback so a refresh can be
 * triggered from the test (the same re-fetch the wizard's Retry buttons use). */
function RetryProbe({ onRetry }: { onRetry: (retry: () => void) => void }) {
  const { retry } = useRepository();
  useEffect(() => {
    onRetry(retry);
  }, [onRetry, retry]);
  return null;
}

const CONNECTED_SESSION: SessionState = {
  connected: true,
  user: { login: "octo-tester", name: "Octo Tester" },
  csrfToken: "csrf-1",
};

const WRITABLE: Repository = {
  owner: "octo-tester",
  name: "writable-repo",
  contentRoot: "content/",
  canRead: true,
  canWrite: true,
  private: false,
};

const READONLY: Repository = {
  owner: "octo-tester",
  name: "read-only-repo",
  contentRoot: "docs",
  canRead: true,
  canWrite: false,
  private: true,
};

function connectedClient(repositories: Repository[], extra: ClientSeed = {}) {
  return makeClient({
    getSession: () => Promise.resolve(CONNECTED_SESSION),
    connectGithub: () => "https://github.com/login/oauth/authorize/x",
    listRepositories: () => Promise.resolve(repositories),
    // Faithful setting mock: the server's effective root is the list's
    // server-stamped root, with provenance "saved" for an override and
    // "default" for the built-in fallback.
    getContentRoot: (owner, name) => {
      const repo = repositories.find((r) => r.owner === owner && r.name === name);
      if (repo === undefined) {
        return Promise.reject(new ApiError(errorDetail("REPO_NOT_ALLOWED")));
      }
      return Promise.resolve({
        contentRoot: repo.contentRoot,
        source: repo.contentRoot === "src/posts" ? "default" : "saved",
      });
    },
    ...extra,
  });
}

/** A connected wizard inside a live (active) RepositoryProvider. */
function connectedElement(client: ApiClient): ReactElement {
  return (
    <RepositoryProvider client={client} active={true} onDisconnected={noop}>
      <OnboardingWizard client={client} connection={{ status: "connected", session: CONNECTED_SESSION }} />
    </RepositoryProvider>
  );
}

function h2(host: HTMLElement, text: string): boolean {
  return Array.from(host.querySelectorAll("h2")).some((h) => h.textContent === text);
}
function button(host: HTMLElement, matcher: string | RegExp): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b) => {
    const label = b.textContent?.trim() ?? "";
    return matcher instanceof RegExp ? matcher.test(label) : label === matcher;
  });
}
function byText(host: HTMLElement, text: string): boolean {
  return (host.textContent ?? "").includes(text);
}
/** Drive a controlled text input through React's onChange.
 *
 * React installs a value tracker on controlled inputs; assigning `.value`
 * directly updates the tracker, so React sees no change and `onChange`
 * never fires. Set the value through the native prototype setter (which
 * bypasses the tracker) before dispatching `input`.
 */
function typeInto(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  if (descriptor?.set) {
    descriptor.set.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
function selectRadio(host: HTMLElement, value: string): void {
  const radio = host.querySelector<HTMLInputElement>(
    `input[name="onboarding-repository"][value="${value}"]`,
  );
  if (radio) radio.click();
}

/** Drive the wizard from the repository step to the summary with the
 * writable selection (its server-confirmed content root pre-fills the
 * Configure step, so Next is enabled throughout). */
async function reachSummary(mounted: Mounted): Promise<void> {
  selectRadio(mounted.host, "octo-tester/writable-repo");
  await flush();
  button(mounted.host, "Next")!.click();
  await flush();
  expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
  button(mounted.host, "Next")!.click();
  await flush();
  expect(h2(mounted.host, "You're ready")).toBe(true);
}

afterEach(() => {
  // happy-dom window resets are handled per-test via unmount in each body.
});

describe("OnboardingWizard (task 5.1)", () => {
  it("advances only when the server confirms a connected session", async () => {
    const disconnected = makeClient({ getSession: () => Promise.resolve({ connected: false, user: null }) });
    const connected = connectedClient([]);
    const mounted = await mount(
      <RepositoryProvider client={disconnected} active={false} onDisconnected={noop}>
        <OnboardingWizard client={disconnected} connection={{ status: "disconnected" }} />
      </RepositoryProvider>,
    );
    try {
      await flush();
      // Disconnected: the first step is "Connect GitHub".
      expect(h2(mounted.host, "Connect GitHub")).toBe(true);
      expect(button(mounted.host, /Connect GitHub/)?.disabled).toBe(false);

      // The server confirms a connected session -> the wizard advances to step 2.
      await rerender(mounted, connectedElement(connected));
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(h2(mounted.host, "Connect GitHub")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("lists repositories with truthful access labels, requires a selection, and supports Back/Next", async () => {
    const client = connectedClient([WRITABLE, READONLY]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      // Both readable repositories are listed with truthful access badges.
      expect(byText(mounted.host, "octo-tester/writable-repo")).toBe(true);
      expect(byText(mounted.host, "octo-tester/read-only-repo")).toBe(true);
      expect(byText(mounted.host, "read & write")).toBe(true);
      expect(byText(mounted.host, "read-only")).toBe(true);

      // No selection yet -> Next is disabled.
      expect(button(mounted.host, "Next")?.disabled).toBe(true);

      // Select the writable repository -> Next becomes enabled.
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      expect(button(mounted.host, "Next")?.disabled).toBe(false);

      // Next advances to step 3; Back returns to step 2.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      button(mounted.host, "Back")!.click();
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("validates the content root and image directory through the shared path rules", async () => {
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      const imageInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-image-dir")!;
      const nextDisabled = () => button(mounted.host, "Next")?.disabled;
      const rootHelp = () => mounted.host.querySelector("#onboarding-content-root-help")?.textContent ?? "";

      // The image directory defaults to "Images/" (a valid relative path).
      expect(imageInput.value).toBe("Images/");

      // The content root is pre-filled with the repository's server-confirmed
      // active content root (returning-user pre-fill, Task 5.2), so the
      // existing configuration is presented for confirmation or editing.
      // The fetched setting's provenance (a user-saved override) is shown.
      expect(rootInput.value).toBe(WRITABLE.contentRoot);
      expect(rootHelp()).toBe("Saved on the server: content/.");
      expect(nextDisabled()).toBe(false);

      // An absolute path is rejected by the shared rules.
      typeInto(rootInput, "/etc");
      await flush();
      expect(byText(mounted.host, validateContentPath("", "/etc", "directory").error.message)).toBe(true);
      expect(nextDisabled()).toBe(true);

      // A traversal escape is rejected.
      typeInto(rootInput, "../escape");
      await flush();
      expect(byText(mounted.host, validateContentPath("", "../escape", "directory").error.message)).toBe(true);
      expect(nextDisabled()).toBe(true);

      // A null byte is rejected.
      typeInto(rootInput, "a\u0000b");
      await flush();
      expect(byText(mounted.host, validateContentPath(WRITABLE.contentRoot, "a\u0000b", "directory").error.message)).toBe(true);
      expect(nextDisabled()).toBe(true);

      // A valid relative path re-enables progression and is flagged as an
      // unsaved change (the draft differs from the server's effective root).
      typeInto(rootInput, "src/posts");
      await flush();
      expect(nextDisabled()).toBe(false);
      expect(rootHelp()).toBe(
        "Unsaved change — the server is still using content/. Save to make src/posts active for this repository.",
      );

      // An invalid image directory is also rejected.
      typeInto(imageInput, "../x");
      await flush();
      expect(nextDisabled()).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("distinguishes unsaved changes from the active root and blocks completion until saved", async () => {
    const client = connectedClient([WRITABLE], {
      createContent: () => Promise.resolve({ sha: "x" }),
      updateContent: () => Promise.resolve({ sha: "x" }),
      renameContent: () => Promise.resolve({ sha: "x" }),
      saveContentRoot: () => Promise.reject(new Error("save must not happen in this test")),
    });
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      typeInto(mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!, "src/posts");
      await flush();
      expect(button(mounted.host, "Next")?.disabled).toBe(false);
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);

      // Honest unsaved-versus-active presentation: the draft is labeled
      // unsaved, and the server's still-active root is shown separately.
      expect(byText(mounted.host, "Site configuration")).toBe(true);
      expect(byText(mounted.host, "src/posts (unsaved)")).toBe(true);
      expect(byText(mounted.host, "octo-tester/writable-repo")).toBe(true);
      expect(byText(mounted.host, "Octo Tester (@octo-tester)")).toBe(true);
      expect(byText(mounted.host, WRITABLE.contentRoot)).toBe(true);
      expect(byText(mounted.host, "the change above has not been saved yet")).toBe(true);

      // No "saved" / "complete" claim is shown.
      expect(byText(mounted.host, "setup complete")).toBe(false);
      expect(byText(mounted.host, "saved to your repository")).toBe(false);

      // Completion is blocked while the change is unsaved.
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(true);

      // No persistence request was invented.
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
      expect(client.saveContentRoot).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("returns to the Connect step when the session is lost during Configure", async () => {
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      // The app reports a lost session (disconnected): the wizard reconciles
      // back to the Connect step and never fabricates a connected state.
      await rerender(
        mounted,
        <RepositoryProvider client={client} active={false} onDisconnected={noop}>
          <OnboardingWizard client={client} connection={{ status: "disconnected" }} />
        </RepositoryProvider>,
      );
      await flush();
      expect(h2(mounted.host, "Connect GitHub")).toBe(true);
      expect(h2(mounted.host, "Choose a repository")).toBe(false);
      expect(h2(mounted.host, "Configure the publishing site")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("clears an unavailable/cleared repository before Configure and blocks summary progression", async () => {
    const repos: Repository[] = [WRITABLE];
    const client = makeClient({
      getSession: () => Promise.resolve(CONNECTED_SESSION),
      connectGithub: () => "https://github.com/login/oauth/authorize/x",
      listRepositories: () => Promise.resolve(repos),
    });
    const el = (active: boolean) => (
      <RepositoryProvider client={client} active={active} onDisconnected={noop}>
        <OnboardingWizard client={client} connection={{ status: "connected", session: CONNECTED_SESSION }} />
      </RepositoryProvider>
    );
    const mounted = await mount(el(true));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      // The selected repository is no longer available: the authoritative
      // list no longer contains it, so the provider's selection
      // reconciliation clears the selection on the next refresh.
      repos.length = 0;
      await rerender(mounted, el(false));
      await flush();
      await rerender(mounted, el(true));
      await flush();

      // The wizard reconciles to Choose a repository; with no valid
      // selection it cannot reach Configure/summary and Next is disabled.
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(h2(mounted.host, "Configure the publishing site")).toBe(false);
      expect(h2(mounted.host, "You're ready")).toBe(false);
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("explains an empty repository list and offers a retry (possible missing installation)", async () => {
    // A connected user with an empty authoritative repository list lands on
    // the repository step. The empty list cannot distinguish a missing
    // GitHub App installation from no repository granting read access, so
    // the state says so and offers a retry to re-check (Task 5.2).
    const mounted = await mount(connectedElement(connectedClient([])));
    try {
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(byText(mounted.host, "No repositories are available for your account.")).toBe(true);
      expect(byText(mounted.host, "The GitDatNote GitHub App may not be installed")).toBe(true);
      expect(byText(mounted.host, "no repository grants it read access")).toBe(true);
      const retry = button(mounted.host, "Retry");
      expect(retry).toBeDefined();
      expect(retry!.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("retries an empty repository list without a duplicate fetch, then recovers", async () => {
    // Strengthened empty-list recovery (Task 5.2): clicking Retry must issue
    // exactly one additional authorized repository fetch; while that fetch
    // is pending the step shows loading and offers no second retry control
    // (no duplicate fetch); resolving with a repository recovers the list.
    let fetchCalls = 0;
    let resolveEmpty: (repos: Repository[]) => void = () => undefined;
    const held = new Promise<Repository[]>((resolve) => {
      resolveEmpty = resolve;
    });
    const client = connectedClient([], {
      listRepositories: () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return Promise.resolve([]);
        return held; // hold the retry's fetch pending
      },
    });
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(byText(mounted.host, "No repositories are available for your account.")).toBe(true);
      const retry = button(mounted.host, "Retry");
      expect(retry).toBeDefined();
      expect(fetchCalls).toBe(1);

      // Click Retry: exactly one additional authorized repository fetch is
      // issued.
      retry!.click();
      await flush();
      expect(fetchCalls).toBe(2);

      // While that fetch is still pending the step shows loading and offers
      // no second retry control (no duplicate fetch is triggered).
      expect(byText(mounted.host, "Loading repositories…")).toBe(true);
      expect(button(mounted.host, "Retry")).toBeUndefined();
      expect(byText(mounted.host, "No repositories are available for your account.")).toBe(false);

      // Resolve the held fetch with a repository: the list recovers.
      resolveEmpty([WRITABLE]);
      await flush();
      expect(fetchCalls).toBe(2);
      expect(byText(mounted.host, "octo-tester/writable-repo")).toBe(true);
      expect(byText(mounted.host, "Select a repository to continue.")).toBe(true);
      expect(byText(mounted.host, "No repositories are available for your account.")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("prefills the content root from the server-confirmed active root and lets the user's edit win", async () => {
    // Task 5.2 (returning users / previously configured sites): the existing
    // server-confirmed configuration is presented for confirmation or
    // editing instead of re-entry, and the pre-fill never overrides typed
    // user input.
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootInput.value).toBe(WRITABLE.contentRoot);

      // The user's edit wins over the pre-fill.
      typeInto(rootInput, "src/blog");
      await flush();
      expect(rootInput.value).toBe("src/blog");

      // Going back and re-selecting the same repository never clobbers the
      // typed value (the pre-fill does not overwrite user input).
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      expect(rootInput.value).toBe("src/blog");
    } finally {
      mounted.unmount();
    }
  });

  it("proceeds with read-only expectations when a read-only repository is selected", async () => {
    // Task 5.2 (read-only access): onboarding proceeds with read-only
    // expectations — the limitation is stated in the Configure step and the
    // summary, and no write capability is implied. A writable selection
    // carries no such note.
    const client = connectedClient([WRITABLE, READONLY]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/read-only-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      expect(
        byText(
          mounted.host,
          "This repository is read-only for your account: GitDatNote can browse its contents, but it cannot write or publish to it until GitHub grants write access.",
        ),
      ).toBe(true);

      // The summary repeats the expectation and still makes no success claim.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(true);
      expect(byText(mounted.host, "saved to your repository")).toBe(false);

      // A writable selection carries no such note.
      button(mounted.host, "Back")!.click();
      await flush();
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("updates read-only expectations when write permission is revoked during onboarding", async () => {
    // Task 5.2 (revoked permissions): a refreshed list reports the selected
    // repository as read-only (e.g. GitHub App permissions were revoked). The
    // selection is retained, the read-only expectation updates in place, and
    // the summary never claims the write permission was granted.
    let repos: Repository[] = [WRITABLE];
    let retryFn: (() => void) | null = null;
    const client = connectedClient([], {
      listRepositories: () => Promise.resolve(repos),
    });
    const mounted = await mount(
      <RepositoryProvider client={client} active={true} onDisconnected={noop}>
        <RetryProbe onRetry={(fn) => { retryFn = fn; }} />
        <OnboardingWizard client={client} connection={{ status: "connected", session: CONNECTED_SESSION }} />
      </RepositoryProvider>,
    );
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(false);

      // GitHub revokes write access: the server's refreshed list reports the
      // same repository as read-only. A refresh re-reconciles the selection.
      repos = [{ ...WRITABLE, canWrite: false }];
      expect(retryFn).not.toBeNull();
      retryFn!();
      await flush();

      // The expectation updates in place; the selection is retained.
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(true);
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      // The summary still distinguishes proposed from active: no success
      // claim for the revoked write permission.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(byText(mounted.host, "octo-tester/writable-repo")).toBe(true);
      expect(byText(mounted.host, "saved to your repository")).toBe(false);
      expect(byText(mounted.host, "setup complete")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });
});

describe("OnboardingWizard (task 5.2 — returning user and repository-scoped configuration)", () => {
  /** A connected wizard with the app's guarded paths wired in: the cancel
   * (onClose) and the dedicated dashboard continuation
   * (onSkipToDashboard). */
  function connectedElementWithClose(
    client: ApiClient,
    close: () => void,
    skipToDashboard: () => void,
  ): ReactElement {
    return (
      <RepositoryProvider client={client} active={true} onDisconnected={noop}>
        <OnboardingWizard
          client={client}
          connection={{ status: "connected", session: CONNECTED_SESSION }}
          onClose={close}
          onSkipToDashboard={skipToDashboard}
        />
      </RepositoryProvider>
    );
  }

  it("offers a returning user a guarded skip to the dashboard and keeps explicit setup reachable", async () => {
    // The session is server-confirmed and the selection is readable and
    // already carries a server-confirmed content root, so the wizard offers
    // a skip. The skip is the app's dedicated guarded dashboard
    // continuation (onSkipToDashboard — separate from the cancel,
    // onClose); no persistence endpoint is called and no persistence is
    // claimed.
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(
      connectedElementWithClose(client, close, skipToDashboard),
    );
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();

      // The skip is offered for the configured readable selection.
      expect(byText(mounted.host, "The server's active content root for this repository is")).toBe(true);
      expect(byText(mounted.host, "its saved override or the built-in default.")).toBe(true);
      const skip = button(mounted.host, "Continue to the dashboard");
      expect(skip).toBeDefined();
      expect(skip!.disabled).toBe(false);

      // Explicit setup stays reachable: Next is still offered.
      expect(button(mounted.host, "Next")?.disabled).toBe(false);

      // The skip opens the real Articles dashboard through the dedicated
      // continuation: it invokes onSkipToDashboard exactly once and never
      // the cancel path — and calls no persistence endpoint and claims
      // nothing is saved.
      skip!.click();
      await flush();
      expect(skipToDashboard).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
      expect(byText(mounted.host, "saved to your repository")).toBe(false);
      expect(byText(mounted.host, "setup complete")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("does not offer the dashboard skip for a readable selection without a confirmed content root", async () => {
    // Invalid-selection boundary: a readable selection whose server-
    // confirmed content root is empty is not a returning user — no skip is
    // offered, the normal setup flow continues, and nothing is prefilled.
    const UNCONFIGURED: Repository = {
      owner: "octo-tester",
      name: "unconfigured-repo",
      contentRoot: "",
      canRead: true,
      canWrite: true,
      private: false,
    };
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const client = connectedClient([UNCONFIGURED]);
    const mounted = await mount(
      connectedElementWithClose(client, close, skipToDashboard),
    );
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/unconfigured-repo");
      await flush();
      expect(button(mounted.host, "Continue to the dashboard")).toBeUndefined();
      expect(byText(mounted.host, "The server's active content root for this repository is")).toBe(false);

      // The normal setup flow continues with an empty proposed root.
      expect(button(mounted.host, "Next")?.disabled).toBe(false);
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootInput.value).toBe("");
      expect(close).not.toHaveBeenCalled();
      expect(skipToDashboard).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("does not offer the dashboard skip for a selection without read access", async () => {
    // Invalid-selection boundary: without read access the selection cannot
    // be the dashboard's content source, so no skip is offered.
    const NO_ACCESS: Repository = {
      owner: "octo-tester",
      name: "locked-repo",
      contentRoot: "content/",
      canRead: false,
      canWrite: false,
      private: true,
    };
    const client = connectedClient([NO_ACCESS]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/locked-repo");
      await flush();
      expect(button(mounted.host, "Continue to the dashboard")).toBeUndefined();
      expect(byText(mounted.host, "The server's active content root for this repository is")).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("scopes the proposed content root to repository identity (repo A's edit never appears as repo B's)", async () => {
    // Regression for the repository-identity scoping: the user edits repo
    // A's content root, returns to selection, and chooses repo B. B's
    // configuration must be B's own server-confirmed root — never A's
    // draft — and returning to A restores A's draft.
    const client = connectedClient([WRITABLE, READONLY]);
    const mounted = await mount(connectedElement(client));
    try {
      await flush();
      // Repo A: replace its server-confirmed root with an edit.
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      const rootA = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootA.value).toBe(WRITABLE.contentRoot);
      typeInto(rootA, "custom/");
      await flush();
      expect(rootA.value).toBe("custom/");

      // Back to selection and choose repo B.
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/read-only-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      // Repo B's configuration is B's own server-confirmed root — never
      // A's "custom/" draft.
      const rootB = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootB.value).toBe(READONLY.contentRoot);
      expect(byText(mounted.host, "Saved on the server: docs.")).toBe(true);
      expect(rootB.value).not.toBe("custom/");

      // Returning to A restores A's own draft.
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      expect(mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!.value).toBe("custom/");
    } finally {
      mounted.unmount();
    }
  });

  it("drops the dashboard skip when a refresh removes the selected repository from the authoritative list", async () => {
    // Invalid-selection boundary: the selection is readable and configured
    // (the skip is offered), then a refreshed authoritative list no longer
    // contains the repository. The provider's reconciliation clears the
    // selection and the skip disappears; the wizard returns to the
    // select-a-repository prompt and progression is blocked.
    let repos: Repository[] = [WRITABLE];
    let retryFn: (() => void) | null = null;
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const client = connectedClient([], {
      listRepositories: () => Promise.resolve(repos),
    });
    const mounted = await mount(
      <RepositoryProvider client={client} active={true} onDisconnected={noop}>
        <RetryProbe onRetry={(fn) => { retryFn = fn; }} />
        <OnboardingWizard
          client={client}
          connection={{ status: "connected", session: CONNECTED_SESSION }}
          onClose={close}
          onSkipToDashboard={skipToDashboard}
        />
      </RepositoryProvider>,
    );
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      expect(button(mounted.host, "Continue to the dashboard")).toBeDefined();

      // The refreshed authoritative list no longer contains the selection
      // (a different repository remains, so the list is not empty).
      repos = [READONLY];
      expect(retryFn).not.toBeNull();
      retryFn!();
      await flush();

      // The selection is cleared: the skip disappears, the selection prompt
      // returns, and progression is blocked until a new selection is made.
      expect(button(mounted.host, "Continue to the dashboard")).toBeUndefined();
      expect(byText(mounted.host, "Select a repository to continue.")).toBe(true);
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
      expect(close).not.toHaveBeenCalled();
      expect(skipToDashboard).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });
});

describe("OnboardingWizard (task 5.3 — completion and dashboard handoff)", () => {
  /** A connected wizard with all three app-level paths wired in: the
   * cancel (onClose), the returning-user skip (onSkipToDashboard), and
   * the summary-step completion (onComplete). */
  function connectedElementWithCompletion(
    client: ApiClient,
    close: () => void,
    skipToDashboard: () => void,
    onComplete: () => void,
  ): ReactElement {
    return (
      <RepositoryProvider client={client} active={true} preview={false} onDisconnected={noop}>
        <OnboardingWizard
          client={client}
          connection={{ status: "connected", session: CONNECTED_SESSION }}
          onClose={close}
          onSkipToDashboard={skipToDashboard}
          onComplete={onComplete}
        />
      </RepositoryProvider>
    );
  }

  it("completes setup from the summary through the dedicated continuation, with no persistence claim or write", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(
      connectedElementWithCompletion(client, close, skipToDashboard, onComplete),
    );
    try {
      await flush();
      await reachSummary(mounted);

      // The honest summary: the server-saved root is labeled with its
      // provenance, and the note covers the proposed-only image directory.
      expect(byText(mounted.host, "Site configuration")).toBe(true);
      expect(byText(mounted.host, "content/ (saved on the server)")).toBe(true);
      expect(byText(mounted.host, WRITABLE.contentRoot)).toBe(true);
      expect(byText(mounted.host, "is not persisted in this version")).toBe(true);
      expect(byText(mounted.host, "saved to your repository")).toBe(false);
      expect(byText(mounted.host, "setup complete")).toBe(false);

      // The completion control is offered — a dedicated continuation,
      // distinct from the cancel (onClose) and the returning-user skip
      // (onSkipToDashboard, which lives on the repository step).
      const complete = button(mounted.host, "Open the dashboard");
      expect(complete).toBeDefined();
      expect(complete!.disabled).toBe(false);
      expect(button(mounted.host, "Continue to the dashboard")).toBeUndefined();

      // A duplicate activation (a double-click before the app closes the
      // wizard) fires the continuation exactly once — and never the
      // cancel, never the skip, and no persistence call of any kind.
      complete!.click();
      complete!.click();
      await flush();
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(skipToDashboard).not.toHaveBeenCalled();
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("blocks completion when the session is lost at the summary", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(
      connectedElementWithCompletion(client, close, skipToDashboard, onComplete),
    );
    try {
      await flush();
      await reachSummary(mounted);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);

      // A lost session at the summary reconciles the wizard back to the
      // Connect step: the lost prerequisite blocks an incorrect
      // completion.
      await rerender(
        mounted,
        <RepositoryProvider client={client} active={false} preview={false} onDisconnected={noop}>
          <OnboardingWizard
            client={client}
            connection={{ status: "disconnected" }}
            onClose={close}
            onSkipToDashboard={skipToDashboard}
            onComplete={onComplete}
          />
        </RepositoryProvider>,
      );
      await flush();
      expect(h2(mounted.host, "Connect GitHub")).toBe(true);
      expect(h2(mounted.host, "You're ready")).toBe(false);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(onComplete).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("blocks completion when a refresh removes the selected repository", async () => {
    let repos: Repository[] = [WRITABLE];
    let retryFn: (() => void) | null = null;
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([], {
      listRepositories: () => Promise.resolve(repos),
    });
    const mounted = await mount(
      <RepositoryProvider client={client} active={true} preview={false} onDisconnected={noop}>
        <RetryProbe onRetry={(fn) => { retryFn = fn; }} />
        <OnboardingWizard
          client={client}
          connection={{ status: "connected", session: CONNECTED_SESSION }}
          onClose={close}
          onSkipToDashboard={skipToDashboard}
          onComplete={onComplete}
        />
      </RepositoryProvider>,
    );
    try {
      await flush();
      await reachSummary(mounted);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);

      // The refreshed authoritative list no longer contains the selected
      // repository: the provider's reconciliation clears the selection,
      // the wizard returns to the repository step, and the stale
      // selection cannot be completed.
      repos = [READONLY];
      expect(retryFn).not.toBeNull();
      retryFn!();
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(h2(mounted.host, "You're ready")).toBe(false);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("completes setup for a read-only selection with the expectation retained and no write implied", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([READONLY]);
    const mounted = await mount(
      connectedElementWithCompletion(client, close, skipToDashboard, onComplete),
    );
    try {
      await flush();
      // A readable read-only selection is a valid completion: the
      // dashboard is browsable. The read-only expectation is carried to
      // the summary, and completion claims no write capability.
      selectRadio(mounted.host, "octo-tester/read-only-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(true);
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(byText(mounted.host, "This repository is read-only for your account")).toBe(true);

      const complete = button(mounted.host, "Open the dashboard");
      expect(complete).toBeDefined();
      expect(complete!.disabled).toBe(false);
      complete!.click();
      await flush();
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("keeps the cancel distinct from completion at the summary", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE]);
    const mounted = await mount(
      connectedElementWithCompletion(client, close, skipToDashboard, onComplete),
    );
    try {
      await flush();
      await reachSummary(mounted);

      // Canceling at the summary is a cancel: it returns to the shell and
      // never performs (or implies) the completion.
      button(mounted.host, "Cancel setup")!.click();
      await flush();
      expect(close).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();
      expect(skipToDashboard).not.toHaveBeenCalled();
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });
});

describe("OnboardingWizard (task 5.3 — corrected completion prerequisite)", () => {
  /** A connected client whose first `listRepositories` call resolves with
   * WRITABLE and whose later calls are held until the test resolves (or
   * fails) them — so a refresh can be driven from the test and the
   * wizard's reaction to each intermediate provider state (a held
   * "loading" refresh, a failed "error" refresh, a refreshed list with
   * revoked or restored permissions) can be asserted. */
  function controlledListClient() {
    let calls = 0;
    let resolveNext: ((repos: Repository[]) => void) | null = null;
    let rejectNext: ((error: Error) => void) | null = null;
    const client = connectedClient([], {
      listRepositories: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve([WRITABLE]);
        return new Promise<Repository[]>((resolve, reject) => {
          resolveNext = resolve;
          rejectNext = reject;
        });
      },
    });
    return {
      client,
      respond: (repos: Repository[]) => {
        resolveNext?.(repos);
        resolveNext = null;
        rejectNext = null;
      },
      fail: (message: string) => {
        rejectNext?.(new Error(message));
        resolveNext = null;
        rejectNext = null;
      },
    };
  }

  /** Mount a connected wizard (with the completion wiring) inside a live
   * provider, capturing the provider's retry callback through the
   * RetryProbe. */
  function makeMount(retryRef: { current: (() => void) | null }) {
    return (
      client: ApiClient,
      close: () => void,
      skipToDashboard: () => void,
      onComplete: () => void,
    ) =>
      mount(
        <RepositoryProvider client={client} active={true} preview={false} onDisconnected={noop}>
          <RetryProbe onRetry={(fn) => { retryRef.current = fn; }} />
          <OnboardingWizard
            client={client}
            connection={{ status: "connected", session: CONNECTED_SESSION }}
            onClose={close}
            onSkipToDashboard={skipToDashboard}
            onComplete={onComplete}
          />
        </RepositoryProvider>,
      );
  }

  it("blocks completion and reconciles to the repository step while a refresh is held at the summary", async () => {
    const retryRef: { current: (() => void) | null } = { current: null };
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const ctl = controlledListClient();
    const mounted = await makeMount(retryRef)(ctl.client, close, skipToDashboard, onComplete);
    try {
      await flush();
      await reachSummary(mounted);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);

      // A refresh is in flight at the summary: the provider retains the
      // last loaded list and selection, but the list is no longer
      // authoritative — access is unconfirmed, so the wizard reconciles
      // to the repository step (which truthfully reports the in-flight
      // load) and the completion control is gone.
      expect(retryRef.current).not.toBeNull();
      retryRef.current!();
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(h2(mounted.host, "You're ready")).toBe(false);
      expect(byText(mounted.host, "Loading repositories…")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
      expect(onComplete).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("blocks completion after a failed refresh at the summary, and re-confirms eligibility when the retry succeeds", async () => {
    const retryRef: { current: (() => void) | null } = { current: null };
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const ctl = controlledListClient();
    const mounted = await makeMount(retryRef)(ctl.client, close, skipToDashboard, onComplete);
    try {
      await flush();
      await reachSummary(mounted);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);

      // The refresh fails: the provider keeps the stale list and
      // selection (status "error"), so access is unconfirmed — the
      // wizard reconciles to the repository step, which reports the
      // failure, and the completion callback cannot fire.
      retryRef.current!();
      ctl.fail("GitHub API failure");
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(byText(mounted.host, "Could not load repositories")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
      expect(onComplete).not.toHaveBeenCalled();

      // The retry succeeds and the same repository is readable again:
      // the provider re-confirms the selection and progression becomes
      // available again.
      retryRef.current!();
      ctl.respond([WRITABLE]);
      await flush();
      expect(button(mounted.host, "Next")?.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("blocks completion when a refresh returns the selected repository with no read access, and re-confirms when read access is restored", async () => {
    const retryRef: { current: (() => void) | null } = { current: null };
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const ctl = controlledListClient();
    const mounted = await makeMount(retryRef)(ctl.client, close, skipToDashboard, onComplete);
    try {
      await flush();
      await reachSummary(mounted);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);

      // The same owner/name comes back in the refreshed list with its
      // read permission revoked: the provider retains the selection,
      // adopting the revoked permission. Read access is now denied (not
      // merely unconfirmed), so the wizard reconciles to the repository
      // step, where the selection is reported as "no access" and
      // progression is blocked.
      retryRef.current!();
      ctl.respond([{ ...WRITABLE, canRead: false }]);
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(byText(mounted.host, "no access")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
      expect(onComplete).not.toHaveBeenCalled();

      // The step now shows the access-revoked explanation and a working
      // recovery control wired to the provider's existing supported
      // refresh flow (the same `retry` the load-failure and empty-list
      // banners use) — no authorization bypass, no new endpoint.
      expect(byText(mounted.host, "GitDatNote no longer has read access to")).toBe(true);
      expect(byText(mounted.host, "repository owner to grant it")).toBe(true);
      const refresh = button(mounted.host, "Refresh repository list");
      expect(refresh).toBeDefined();
      expect(refresh!.disabled).toBe(false);

      // Exercise the ACTUAL displayed recovery control (not the
      // provider's retry callback directly): it starts a refresh. While
      // the refresh is in flight the list is not authoritative, so
      // progression stays blocked — read access is unconfirmed, not
      // merely stale.
      refresh!.click();
      await flush();
      expect(h2(mounted.host, "Choose a repository")).toBe(true);
      expect(byText(mounted.host, "Loading repositories…")).toBe(true);
      expect(button(mounted.host, "Next")?.disabled).toBe(true);
      expect(button(mounted.host, "Open the dashboard")).toBeUndefined();
      expect(onComplete).not.toHaveBeenCalled();

      // GitHub restores read access and the refresh confirms it: the
      // provider adopts the restored permission, and the full progression
      // to a guarded completion works again.
      ctl.respond([WRITABLE]);
      await flush();
      expect(button(mounted.host, "Next")?.disabled).toBe(false);
      button(mounted.host, "Next")!.click();
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      const complete = button(mounted.host, "Open the dashboard");
      expect(complete).toBeDefined();
      expect(complete!.disabled).toBe(false);
      complete!.click();
      await flush();
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      mounted.unmount();
    }
  });
});

describe("OnboardingWizard (content root setting — persisted)", () => {
  function elementWithCompletion(
    client: ApiClient,
    close: () => void,
    skipToDashboard: () => void,
    onComplete: () => void,
  ): ReactElement {
    return (
      <RepositoryProvider client={client} active={true} preview={false} onDisconnected={noop}>
        <OnboardingWizard
          client={client}
          connection={{ status: "connected", session: CONNECTED_SESSION }}
          onClose={close}
          onSkipToDashboard={skipToDashboard}
          onComplete={onComplete}
        />
      </RepositoryProvider>
    );
  }

  const savedSetting = (contentRoot: string): ContentRootSetting => ({
    contentRoot,
    source: "saved",
  });

  it("saves a changed content root and claims success only after the server confirms", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE], {
      saveContentRoot: (owner, repo, root) => Promise.resolve(savedSetting(root)),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      const rootHelp = () =>
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent ?? "";

      // Pre-filled with the server's effective root; not dirty, so no save.
      expect(rootInput.value).toBe(WRITABLE.contentRoot);
      expect(rootHelp()).toBe("Saved on the server: content/.");
      expect(button(mounted.host, "Save content root")).toBeUndefined();

      // An edit is flagged as an unsaved change and offers the save.
      typeInto(rootInput, "Articles");
      await flush();
      expect(rootHelp()).toBe(
        "Unsaved change — the server is still using content/. Save to make Articles active for this repository.",
      );
      expect(button(mounted.host, "Save content root")?.disabled).toBe(false);

      // Save: the request carries the session CSRF token, and success is
      // shown only after the server confirms the persisted value.
      button(mounted.host, "Save content root")!.click();
      await flush();
      expect(client.saveContentRoot).toHaveBeenCalledTimes(1);
      expect(client.saveContentRoot).toHaveBeenCalledWith(
        "octo-tester",
        "writable-repo",
        "Articles",
        "csrf-1",
      );
      expect(rootInput.value).toBe("Articles");
      expect(rootHelp()).toBe("Saved on the server: Articles.");
      expect(button(mounted.host, "Save content root")).toBeUndefined();
      expect(byText(mounted.host, "Something went wrong")).toBe(false);

      // The summary presents the saved state and offers completion.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(byText(mounted.host, "Articles (saved on the server)")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("preserves the typed draft and offers a retry when the save fails", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    let saveCalls = 0;
    const client = connectedClient([WRITABLE], {
      saveContentRoot: (owner, repo, root) => {
        saveCalls += 1;
        if (saveCalls === 1) {
          return Promise.reject(new ApiError(errorDetail("GITHUB_UNAVAILABLE")));
        }
        return Promise.resolve(savedSetting(root));
      },
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();

      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      const rootHelp = () =>
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent ?? "";
      typeInto(rootInput, "Articles");
      await flush();
      button(mounted.host, "Save content root")!.click();
      await flush();

      // The failed save: the shared error contract is offered, the draft
      // input is preserved exactly as typed, and the change is still
      // unsaved (the save control stays offered).
      expect(client.saveContentRoot).toHaveBeenCalledTimes(1);
      expect(byText(mounted.host, "GitHub is unreachable — check your connection and retry.")).toBe(true);
      expect(rootInput.value).toBe("Articles");
      expect(rootHelp()).toBe(
        "Unsaved change — the server is still using content/. Save to make Articles active for this repository.",
      );
      expect(button(mounted.host, "Save content root")).toBeDefined();

      // The recovery control retries the exact failed operation.
      button(mounted.host, "Retry")!.click();
      await flush();
      expect(client.saveContentRoot).toHaveBeenCalledTimes(2);
      expect(rootInput.value).toBe("Articles");
      expect(rootHelp()).toBe("Saved on the server: Articles.");
      expect(button(mounted.host, "Save content root")).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });

  it("keeps the draft and offers no retry for a non-retryable rejection", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE], {
      saveContentRoot: () =>
        Promise.reject(new ApiError(errorDetail("PATH_INVALID"))),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();

      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      typeInto(rootInput, "Articles");
      await flush();
      button(mounted.host, "Save content root")!.click();
      await flush();

      expect(byText(mounted.host, "Something went wrong. Please go back and try again.")).toBe(true);
      expect(button(mounted.host, "Retry")).toBeUndefined();
      expect(rootInput.value).toBe("Articles");
      expect(button(mounted.host, "Save content root")).toBeDefined();
    } finally {
      mounted.unmount();
    }
  });

  it("blocks completion at the summary while dirty and unblocks after saving there", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE], {
      saveContentRoot: (owner, repo, root) => Promise.resolve(savedSetting(root)),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      typeInto(rootInput, "Articles");
      await flush();
      // Site → summary is allowed with a dirty draft (the user can save
      // from the summary); completion is what is blocked.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(byText(mounted.host, "Articles (unsaved)")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(true);
      expect(
        byText(
          mounted.host,
          "Save the content root above before opening the dashboard, so the site uses the root you chose.",
        ),
      ).toBe(true);

      // Saving from the summary makes the server's active root match the
      // chosen root, and completion is offered.
      button(mounted.host, "Save content root")!.click();
      await flush();
      expect(client.saveContentRoot).toHaveBeenCalledTimes(1);
      expect(byText(mounted.host, "Articles (saved on the server)")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(false);
      button(mounted.host, "Open the dashboard")!.click();
      await flush();
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      mounted.unmount();
    }
  });

  it("offers no save for a read-only repository and explains why completion is blocked", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([READONLY]);
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/read-only-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootInput.value).toBe(READONLY.contentRoot);
      typeInto(rootInput, "custom");
      await flush();
      // No write access: no save control on the Configure step.
      expect(button(mounted.host, "Save content root")).toBeUndefined();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "You're ready")).toBe(true);
      expect(button(mounted.host, "Save content root")).toBeUndefined();
      expect(byText(mounted.host, "You don't have write access to this repository")).toBe(true);
      expect(button(mounted.host, "Open the dashboard")?.disabled).toBe(true);
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it("shows the built-in default provenance for a repository without an override", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const DEFAULTED: Repository = {
      owner: "octo-tester",
      name: "defaulted-repo",
      contentRoot: "src/posts",
      canRead: true,
      canWrite: true,
      private: false,
    };
    const client = connectedClient([DEFAULTED]);
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/defaulted-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootInput.value).toBe("src/posts");
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("The server is using the built-in default (src/posts) for this repository.");
      // No override saved: no save control while the draft matches.
      expect(button(mounted.host, "Save content root")).toBeUndefined();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(byText(mounted.host, "src/posts (server default)")).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("keeps the input usable when the setting read fails (provenance unknown)", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const client = connectedClient([WRITABLE], {
      getContentRoot: () => Promise.reject(new ApiError(errorDetail("INTERNAL_ERROR"))),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootInput.value).toBe(WRITABLE.contentRoot);
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("The server is using content/ for this repository.");
      expect(byText(mounted.host, "We could not confirm whether this value was saved by you:")).toBe(true);
      // Not dirty and valid: progression is unaffected by the failed read.
      expect(button(mounted.host, "Next")?.disabled).toBe(false);
    } finally {
      mounted.unmount();
    }
  });

  it("re-issues a canceled settings read when returning to the site step (the read is retryable)", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const calls: Array<[string, string]> = [];
    let held: (setting: ContentRootSetting) => void = () => undefined;
    const client = connectedClient([WRITABLE], {
      getContentRoot: (owner: string, repo: string) => {
        calls.push([owner, repo]);
        // The first read for the repository is held; a re-issued read
        // resolves, so a torn-down read can never wedge the step.
        if (calls.length === 1) {
          return new Promise<ContentRootSetting>((resolve) => {
            held = resolve;
          });
        }
        return Promise.resolve(savedSetting("Articles"));
      },
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      // The read is in flight: the input is pre-filled from the list stamp
      // and the provenance line is not yet confirmed.
      expect(calls).toEqual([["octo-tester", "writable-repo"]]);
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("The server is using content/ for this repository.");

      // Leaving the step tears the read down (the effect cleanup marks it
      // canceled and clears the in-flight marker).
      button(mounted.host, "Back")!.click();
      await flush();
      expect(mounted.host.querySelector("h2")?.textContent).toBe("Choose a repository");

      // Returning re-issues the read — the pre-fix behavior skipped the
      // read forever because the torn-down call still held the in-flight
      // marker, leaving the step without its saved-settings provenance.
      button(mounted.host, "Next")!.click();
      await flush();
      expect(calls).toEqual([
        ["octo-tester", "writable-repo"],
        ["octo-tester", "writable-repo"],
      ]);
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("Saved on the server: Articles.");

      // The held first read is discarded even if it settles later.
      held({ contentRoot: "Stale", source: "saved", revision: 9 });
      await flush();
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("Saved on the server: Articles.");
    } finally {
      mounted.unmount();
    }
  });

  it("re-issues a canceled settings read when switching away and back to the repository", async () => {
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    const WRITABLE_B: Repository = {
      owner: "octo-tester",
      name: "second-repo",
      contentRoot: "src/posts",
      canRead: true,
      canWrite: true,
      private: false,
    };
    const calls: Array<[string, string]> = [];
    let heldA: (setting: ContentRootSetting) => void = () => undefined;
    const client = connectedClient([WRITABLE, WRITABLE_B], {
      getContentRoot: (owner: string, repo: string) => {
        calls.push([owner, repo]);
        // Only the first read for the writable repository is held.
        if (
          repo === "writable-repo" &&
          calls.filter(([, r]) => r === "writable-repo").length === 1
        ) {
          return new Promise<ContentRootSetting>((resolve) => {
            heldA = resolve;
          });
        }
        return Promise.resolve(
          repo === "writable-repo"
            ? savedSetting("Articles")
            : { contentRoot: "src/posts", source: "default", revision: 0 },
        );
      },
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      // First visit: the read for the writable repository is held.
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      // Switch to the other repository: the held read is torn down and a
      // fresh read for the new repository resolves with its default.
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/second-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("The server is using the built-in default (src/posts) for this repository.");
      // Return to the original repository: its read must be re-issued, not
      // skipped behind the torn-down in-flight marker.
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(calls).toEqual([
        ["octo-tester", "writable-repo"],
        ["octo-tester", "second-repo"],
        ["octo-tester", "writable-repo"],
      ]);
      heldA(savedSetting("Articles"));
      await flush();
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("Saved on the server: Articles.");
    } finally {
      mounted.unmount();
    }
  });

  it("a held save that resolves after newer text is typed preserves the newer text (no draft clobber)", async () => {
    // Regression for the held-save clobber: the user issues a save, then
    // types newer text while the save is still in flight. When the held
    // response resolves, the server's confirmed value updates the
    // provenance (the saved-settings line) but must NOT reset the draft to
    // the stale value — the user's newer text is preserved and the change
    // is dirty again.
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    let heldResolve: (setting: ContentRootSetting) => void = () => undefined;
    const client = connectedClient([WRITABLE], {
      saveContentRoot: (_owner, _repo, root) =>
        new Promise<ContentRootSetting>((resolve) => {
          heldResolve = () => resolve(savedSetting(root));
        }),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);

      const rootInput = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      const rootHelp = () =>
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent ?? "";

      // Edit the content root and issue the save (held pending).
      typeInto(rootInput, "Articles");
      await flush();
      button(mounted.host, "Save content root")!.click();
      await flush();
      expect(client.saveContentRoot).toHaveBeenCalledTimes(1);
      expect(client.saveContentRoot).toHaveBeenCalledWith(
        "octo-tester",
        "writable-repo",
        "Articles",
        "csrf-1",
      );

      // While the save is still in flight, type newer text.
      typeInto(rootInput, "src/blog");
      await flush();
      expect(rootInput.value).toBe("src/blog");

      // Resolve the held save (it confirms the stale "Articles" value).
      heldResolve({ contentRoot: "Articles", source: "saved" });
      await flush();

      // The server state is updated (the saved value is now the
      // server-confirmed root), but the draft is NOT reset to the stale
      // value — the user's newer "src/blog" text is preserved and the
      // change is dirty again (the save is offered again).
      expect(rootInput.value).toBe("src/blog");
      expect(rootHelp()).toBe(
        "Unsaved change — the server is still using Articles. Save to make src/blog active for this repository.",
      );
      expect(button(mounted.host, "Save content root")).toBeDefined();
    } finally {
      mounted.unmount();
    }
  });

  it("a pending save settles in the original repository when the selection switches away (no cross-repo bleed)", async () => {
    // Regression for the cross-repository bleed: the user issues a save for
    // repo A, then switches to repo B while the save is still in flight.
    // When the held response resolves, it updates repo A's server state and
    // draft — never repo B's. Repo B's draft is untouched by repo A's late
    // save, and returning to repo A shows the settled value.
    const close = vi.fn();
    const skipToDashboard = vi.fn();
    const onComplete = vi.fn();
    let heldResolve: (setting: ContentRootSetting) => void = () => undefined;
    const client = connectedClient([WRITABLE, READONLY], {
      saveContentRoot: (_owner, _repo, root) =>
        new Promise<ContentRootSetting>((resolve) => {
          heldResolve = () => resolve(savedSetting(root));
        }),
    });
    const mounted = await mount(elementWithCompletion(client, close, skipToDashboard, onComplete));
    try {
      await flush();
      // Repo A: edit and issue the save (held pending).
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      const rootA = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      typeInto(rootA, "Articles");
      await flush();
      button(mounted.host, "Save content root")!.click();
      await flush();
      expect(client.saveContentRoot).toHaveBeenCalledTimes(1);
      expect(client.saveContentRoot).toHaveBeenCalledWith(
        "octo-tester",
        "writable-repo",
        "Articles",
        "csrf-1",
      );

      // Switch to repo B while the save is still in flight.
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/read-only-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      expect(h2(mounted.host, "Configure the publishing site")).toBe(true);
      // Repo B's draft is its own server-confirmed root, untouched by
      // repo A's pending save.
      const rootB = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootB.value).toBe(READONLY.contentRoot);

      // Resolve repo A's held save. It settles in repo A, not repo B.
      heldResolve({ contentRoot: "Articles", source: "saved" });
      await flush();

      // Repo B's draft is still its own server-confirmed root — repo A's
      // late save did not bleed into it.
      expect(rootB.value).toBe(READONLY.contentRoot);
      expect(rootB.value).not.toBe("Articles");

      // Return to repo A: its draft is now the saved "Articles" value
      // (the held save settled in repo A).
      button(mounted.host, "Back")!.click();
      await flush();
      selectRadio(mounted.host, "octo-tester/writable-repo");
      await flush();
      button(mounted.host, "Next")!.click();
      await flush();
      const rootA2 = mounted.host.querySelector<HTMLInputElement>("#onboarding-content-root")!;
      expect(rootA2.value).toBe("Articles");
      expect(
        mounted.host.querySelector("#onboarding-content-root-help")?.textContent,
      ).toBe("Saved on the server: Articles.");
    } finally {
      mounted.unmount();
    }
  });
});
