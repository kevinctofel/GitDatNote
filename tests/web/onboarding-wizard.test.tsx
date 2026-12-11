// @vitest-environment happy-dom
/**
 * Task 5.1 — OnboardingWizard component coverage.
 *
 * These drive the four-step onboarding wizard against a mocked `ApiClient`
 * and a real `RepositoryProvider`, asserting the server-confirmed
 * progression, the truthful repository listing, the shared-path-rule
 * validation, and the honest proposed-versus-active settings (with no
 * invented persistence). The full app-level flow (OAuth return, returning
 * users, the error-state matrix) is covered by the Playwright spec and
 * Task 5.2.
 */
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryProvider } from "../../src/web/repo-context";
import { OnboardingWizard } from "../../src/web/components/OnboardingWizard";
import { validateContentPath } from "../../src/shared/validate";
import type { ApiClient } from "../../src/web/api";
import type { Repository } from "../../src/shared/types";
import type { SessionState } from "../../src/web/types";
import { flush, mount, rerender } from "./test-utils";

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

      // An empty content root blocks progression with a prompt.
      expect(nextDisabled()).toBe(true);
      expect(rootHelp()).toBe("Enter the folder that holds your Markdown files.");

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
});
