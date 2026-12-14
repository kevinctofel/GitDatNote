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
import type { ApiClient } from "../../src/web/api";
import type { Repository } from "../../src/shared/types";
import type { SessionState } from "../../src/web/types";
import { flush, mount, rerender, type Mounted } from "./test-utils";

/** Loose seed of the `ApiClient` methods the wizard exercises. */
type ClientSeed = {
  getSession?: () => Promise<SessionState>;
  connectGithub?: () => string;
  listRepositories?: () => Promise<Repository[]>;
  createContent?: (owner: string, path: string, content: string) => Promise<{ sha: string }>;
  updateContent?: (owner: string, path: string, content: string, sha: string) => Promise<{ sha: string }>;
  renameContent?: (owner: string, from: string, to: string, sha: string) => Promise<{ sha: string }>;
};

function makeClient(seed: ClientSeed): ApiClient {
  const getSession = vi.fn(seed.getSession ?? (() => Promise.resolve({ connected: false, user: null })));
  const connectGithub = vi.fn(seed.connectGithub ?? (() => "about:blank"));
  const listRepositories = vi.fn(seed.listRepositories ?? (() => Promise.resolve([])));
  const createContent = vi.fn(seed.createContent ?? (() => Promise.resolve({ sha: "" })));
  const updateContent = vi.fn(seed.updateContent ?? (() => Promise.resolve({ sha: "" })));
  const renameContent = vi.fn(seed.renameContent ?? (() => Promise.resolve({ sha: "" })));
  return {
    getSession,
    connectGithub,
    listRepositories,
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
      expect(rootInput.value).toBe(WRITABLE.contentRoot);
      expect(rootHelp()).toBe("This is the repository's current content root on the server.");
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

      // A valid relative path re-enables progression.
      typeInto(rootInput, "src/posts");
      await flush();
      expect(nextDisabled()).toBe(false);
      expect(rootHelp()).toBe("A path relative to the repository root.");

      // An invalid image directory is also rejected.
      typeInto(imageInput, "../x");
      await flush();
      expect(nextDisabled()).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("distinguishes proposed from active settings and never invents persistence", async () => {
    const client = connectedClient([WRITABLE], {
      createContent: () => Promise.resolve({ sha: "x" }),
      updateContent: () => Promise.resolve({ sha: "x" }),
      renameContent: () => Promise.resolve({ sha: "x" }),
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

      // Honest proposed-versus-active presentation.
      expect(byText(mounted.host, "Proposed configuration")).toBe(true);
      expect(byText(mounted.host, "Content root (proposed)")).toBe(true);
      expect(byText(mounted.host, "octo-tester/writable-repo")).toBe(true);
      expect(byText(mounted.host, "Octo Tester (@octo-tester)")).toBe(true);
      // The repository's actual active content root is shown separately.
      expect(byText(mounted.host, WRITABLE.contentRoot)).toBe(true);

      // No "saved" / "complete" claim is shown.
      expect(byText(mounted.host, "setup complete")).toBe(false);
      expect(byText(mounted.host, "saved to your repository")).toBe(false);

      // No persistence request was invented.
      expect(client.createContent).not.toHaveBeenCalled();
      expect(client.updateContent).not.toHaveBeenCalled();
      expect(client.renameContent).not.toHaveBeenCalled();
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
      expect(byText(mounted.host, "This repository already has a content root of")).toBe(true);
      expect(byText(mounted.host, "confirmed on the server.")).toBe(true);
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
      expect(byText(mounted.host, "confirmed on the server.")).toBe(false);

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
      expect(byText(mounted.host, "confirmed on the server.")).toBe(false);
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
      expect(byText(mounted.host, "This is the repository's current content root on the server.")).toBe(true);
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

      // The honest placeholder summary: proposed settings are
      // distinguished from the server-confirmed active root, and the note
      // states that nothing is persisted because no persistence endpoint
      // exists (the conditional endpoint-dependent happy path is not
      // claimed).
      expect(byText(mounted.host, "Proposed configuration")).toBe(true);
      expect(byText(mounted.host, "Content root (proposed)")).toBe(true);
      expect(byText(mounted.host, WRITABLE.contentRoot)).toBe(true);
      expect(byText(mounted.host, "no site-configuration persistence endpoint exists yet")).toBe(true);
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
