// @vitest-environment happy-dom
/**
 * Application shell unit tests (design-gitdatnote-ui task 2.1): layout by
 * viewport, navigation states, existing-screen transitions, connected
 * identity and Disconnect, disconnected access, drawer open/close and
 * focus return.
 *
 * Review/task-2.1 corrections covered here:
 * - the shell's connected user area owns the (single) Disconnect action,
 *   keeping it available after navigating away from the connected view —
 *   with CSRF-token handling, duplicate-request guard, pending/failure
 *   feedback, session recheck after CSRF_INVALID, and reconciliation after
 *   a confirmed logout; no unprotected logout when the token is absent;
 *   preview mode stays clearly disconnected.
 * - exactly one nav item carries aria-current="page" at a time: only
 *   Settings while the hub is open, and the previous screen regains it
 *   when the user leaves — in the sidebar, rail, and drawer.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/web/api";
import type { ApiClient, ErrorDetail, SessionOutcome, SessionState } from "../../src/web/api";
import { canNavigateTo, PRIVILEGED_SCREENS, type ConnectionState } from "../../src/web/types";
import { App } from "../../src/web/App";
import { ThemeProvider } from "../../src/web/theme/theme-provider";
import { flush, mount } from "./test-utils";

const CONNECTED_SESSION: SessionState = {
  connected: true,
  user: { login: "octo-tester", name: "Octo Tester" },
};

const DISCONNECTED_SESSION: SessionState = { connected: false };

function makeClient(outcome: SessionOutcome) {
  return {
    getSession: () => Promise.resolve(outcome),
    listRepositories: () => Promise.resolve([]),
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
  } as unknown as ApiClient;
}

async function renderAt(width: number, client: ApiClient) {
  window.innerWidth = width;
  const { host, unmount } = await mount(
    <ThemeProvider>
      <App client={client} />
    </ThemeProvider>,
  );
  await flush();
  return { host, unmount };
}

function buttonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === text,
  );
}

function headingWith(host: HTMLElement, text: string): boolean {
  return Array.from(host.querySelectorAll("h1")).some((h) => h.textContent === text);
}

afterEach(() => {
  window.innerWidth = 1024;
  document.body.style.overflow = "";
});

describe("app shell — desktop layout (>= 1024px)", () => {
  it("renders the branded sidebar with brand, repository area, nav, and user area", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: CONNECTED_SESSION }));
    try {
      expect(host.querySelector(".app-shell")).not.toBeNull();
      expect(host.querySelector(".shell-sidebar")).not.toBeNull();
      expect(host.querySelector(".shell-rail")).toBeNull();
      expect(host.querySelector(".shell-topbar")).toBeNull();
      expect(host.querySelector(".shell-brand .app-title")?.textContent).toBe("GitDatNote");
      expect(host.querySelector(".repo-area-empty")).not.toBeNull();
      expect(host.querySelector(".shell-user-area")).not.toBeNull();

      const primary = host.querySelector('nav[aria-label="Primary navigation"]');
      expect(primary).not.toBeNull();
      expect(primary!.textContent).toMatch(/Articles/);
      expect(primary!.textContent).toMatch(/Drafts/);
      expect(primary!.textContent).toMatch(/Published/);

      const secondary = host.querySelector('nav[aria-label="Secondary navigation"]');
      expect(secondary).not.toBeNull();
      expect(secondary!.textContent).toMatch(/Sites/);
      expect(secondary!.textContent).toMatch(/Settings/);
      expect(secondary!.textContent).toMatch(/Help/);
      // The Settings entry keeps the approved settings-entry styling hook.
      expect(secondary!.querySelector(".settings-entry")).not.toBeNull();

      // No fabricated counts: no badge elements anywhere in the shell.
      expect(host.querySelector("[class*='badge']")).toBeNull();

      // Connected identity in the bottom-anchored user area.
      expect(host.textContent).toContain("Signed in as octo-tester");
    } finally {
      unmount();
    }
  });

  it("renders a safe https avatar in the user area when provided", async () => {
    const session: SessionState = {
      connected: true,
      user: {
        login: "octo-tester",
        avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
      },
    };
    const { host, unmount } = await renderAt(1024, makeClient({ state: session }));
    try {
      const img = host.querySelector(".shell-user-area img");
      expect(img).not.toBeNull();
      expect(img!.getAttribute("src")).toBe("https://avatars.githubusercontent.com/u/1?v=4");
      expect(img!.getAttribute("alt")).toBe("Avatar for octo-tester");
    } finally {
      unmount();
    }
  });

  it("renders no unsafe (non-GitHub-host) avatar in the user area", async () => {
    const session: SessionState = {
      connected: true,
      user: { login: "octo-tester", avatarUrl: "https://evil.example.com/a.png" },
    };
    const { host, unmount } = await renderAt(1024, makeClient({ state: session }));
    try {
      expect(host.querySelector(".shell-user-area img")).toBeNull();
    } finally {
      unmount();
    }
  });

  it("shows the loading view inside the shell while the session check is in flight", async () => {
    const client = {
      getSession: () => new Promise<SessionOutcome>(() => {}),
      listRepositories: () => Promise.resolve([]),
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1024, client);
    try {
      expect(host.querySelector(".shell-sidebar")).not.toBeNull();
      expect(host.textContent).toContain("Checking your GitHub connection…");
    } finally {
      unmount();
    }
  });

  it("navigates to the Articles screen with an accessible active state", async () => {
    const contentCalls: string[] = [];
    const client = {
      getSession: () => Promise.resolve({ state: CONNECTED_SESSION }),
      listRepositories: () => Promise.resolve([]),
      connectGithub: () => undefined,
      disconnectGithub: () => Promise.resolve(undefined),
      readContent: (...args: unknown[]) => {
        contentCalls.push(String(args[2]));
        return Promise.reject(new Error("no content request expected"));
      },
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1024, client);
    try {
      const articles = buttonByText(host, "Articles")!;
      await act(async () => {
        articles.click();
      });
      expect(articles.getAttribute("aria-current")).toBe("page");
      expect(headingWith(host, "Articles")).toBe(true);

      // Honest pre-selection state for an empty repository list (task 3.1):
      // no fabricated articles, and no live content request is issued.
      const mainText = host.textContent ?? "";
      expect(mainText).not.toMatch(/\d+ articles/i);
      const mainLabels = host.querySelectorAll(".screen .selected-repo");
      expect(mainLabels.length).toBe(1);
      expect(mainLabels[0].textContent).toMatch(/No repositories available/);
      // Task 3.4: an empty repository list shows the explanatory
      // no-repositories state with the onboarding CTA instead of the
      // bare pre-selection hint.
      expect(host.querySelector(".screen")?.textContent).toMatch(
        /No repositories connected/,
      );
      expect(host.querySelector(".screen")?.textContent).toMatch(
        /Connect your GitHub account to see your repositories here\./,
      );
      const connectCta = host.querySelector(
        ".screen .article-no-repos .article-cta",
      );
      expect(connectCta?.textContent).toBe("Connect GitHub");
      expect(contentCalls).toEqual([]);
    } finally {
      unmount();
    }
  });

  it("links Help to the existing README/setup documentation", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: CONNECTED_SESSION }));
    try {
      await act(async () => {
        buttonByText(host, "Help")!.click();
      });
      expect(buttonByText(host, "Help")!.getAttribute("aria-current")).toBe("page");
      expect(headingWith(host, "Help")).toBe(true);
      const links = Array.from(host.querySelectorAll("a"));
      const readme = links.find((a) => a.textContent === "GitDatNote README (GitHub)");
      expect(readme).toBeDefined();
      expect(readme!.getAttribute("href")).toBe("https://github.com/kevinctofel/GitDatNote");
      const start = links.find((a) => a.textContent === "Getting started (README-START-HERE)");
      expect(start).toBeDefined();
      expect(start!.getAttribute("href")).toContain("README-START-HERE.md");
    } finally {
      unmount();
    }
  });

  it("opens the settings hub from the sidebar and returns to the previous screen", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: CONNECTED_SESSION }));
    try {
      await act(async () => {
        buttonByText(host, "Articles")!.click();
      });
      const settings = buttonByText(host, "Settings")!;
      await act(async () => {
        settings.click();
      });
      expect(settings.getAttribute("aria-expanded")).toBe("true");
      expect(settings.getAttribute("aria-controls")).toBe("settings-hub");
      expect(host.querySelector("#settings-hub")).not.toBeNull();
      // The Appearance screen still works from the hub.
      await act(async () => {
        buttonByText(host, "Appearance")!.click();
      });
      expect(host.textContent).toMatch(/Light/);
      await act(async () => {
        host.querySelector(".settings-back")!.click();
      });
      expect(host.querySelector("#settings-hub")).toBeNull();
      // Back returns to the screen the user was on.
      expect(headingWith(host, "Articles")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("keeps exactly one Disconnect action in the shell's user area (ConnectedView identity is preserved)", async () => {
    const session: SessionState = {
      connected: true,
      user: { login: "octo-tester", name: "Octo Tester" },
      csrfToken: "a".repeat(64),
    };
    const client = {
      getSession: () => Promise.resolve({ state: session }),
      listRepositories: () => Promise.resolve([]),
      disconnectGithub: () => Promise.resolve(undefined),
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1280, client);
    try {
      const disconnects = Array.from(host.querySelectorAll("button")).filter(
        (b) => b.textContent === "Disconnect",
      );
      expect(disconnects.length).toBe(1);
      // The single action lives in the shell's connected user area — it is
      // not owned by the ConnectedView any more.
      expect(disconnects[0].closest(".shell-user-area")).not.toBeNull();
      // The ConnectedView still renders the connected user's identity.
      expect(host.querySelector(".session-identity")?.textContent ?? "").toMatch(
        /octo-tester/,
      );
    } finally {
      unmount();
    }
  });
});

describe("app shell — tablet layout (640-1023px)", () => {
  it("renders an icon rail with a menu trigger and accessible rail labels", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      expect(host.querySelector(".shell-sidebar")).toBeNull();
      expect(host.querySelector(".shell-topbar")).toBeNull();
      expect(host.querySelector(".shell-rail")).not.toBeNull();
      expect(host.querySelector("button[aria-label='Open menu']")).not.toBeNull();
      for (const label of ["Articles", "Drafts", "Published", "Sites", "Settings", "Help"]) {
        expect(host.querySelector(`.shell-rail button[aria-label="${label}"]`)).not.toBeNull();
      }
    } finally {
      unmount();
    }
  });

  it("opens the drawer from the menu trigger and moves focus to the close control", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      const trigger = host.querySelector("button[aria-label='Open menu']")!;
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      await act(async () => {
        trigger.click();
      });
      const drawer = host.querySelector(".shell-drawer");
      expect(drawer).not.toBeNull();
      expect(drawer!.getAttribute("role")).toBe("dialog");
      expect(drawer!.getAttribute("aria-modal")).toBe("true");
      expect(drawer!.textContent).toMatch(/Articles/);
      expect(drawer!.textContent).toMatch(/Help/);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(drawer!.querySelector(".shell-drawer-close"));
    } finally {
      unmount();
    }
  });

  it("closes the drawer with Escape and returns focus to the menu trigger", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      const trigger = host.querySelector("button[aria-label='Open menu']")!;
      await act(async () => {
        trigger.click();
      });
      const drawer = host.querySelector(".shell-drawer")!;
      await act(async () => {
        drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      unmount();
    }
  });

  it("closes the drawer with the close control and returns focus to the menu trigger", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      const trigger = host.querySelector("button[aria-label='Open menu']")!;
      await act(async () => {
        trigger.click();
      });
      await act(async () => {
        host.querySelector(".shell-drawer-close")!.click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      unmount();
    }
  });

  it("keeps focus out of the drawer while it is closed", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      // A closed drawer is not in the DOM, so nothing in it can receive focus.
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(
        host.querySelectorAll(".shell-drawer button, .shell-drawer [tabindex]").length,
      ).toBe(0);
    } finally {
      unmount();
    }
  });

  it("navigates through the drawer and closes it after selection", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      await act(async () => {
        host.querySelector("button[aria-label='Open menu']")!.click();
      });
      const drawer = host.querySelector(".shell-drawer")!;
      const published = Array.from(drawer.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Published",
      )!;
      await act(async () => {
        published.click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(headingWith(host, "Published")).toBe(true);
      // Focus lands on the main content landmark (a sensible visible
      // location) after the drawer closes via selection.
      expect(host.querySelector("main")).toBe(document.activeElement);
      // The rail item reflects the active screen.
      expect(
        host.querySelector('.shell-rail button[aria-label="Published"]')?.getAttribute("aria-current"),
      ).toBe("page");
    } finally {
      unmount();
    }
  });

  it("wraps focus at the drawer edges with Tab and Shift+Tab", async () => {
    const { host, unmount } = await renderAt(768, makeClient({ state: CONNECTED_SESSION }));
    try {
      await act(async () => {
        host.querySelector("button[aria-label='Open menu']")!.click();
      });
      const drawer = host.querySelector(".shell-drawer")!;
      const close = drawer.querySelector(".shell-drawer-close")!;
      const last = Array.from(drawer.querySelectorAll("button")).at(-1)!;
      await act(async () => {
        last.focus();
      });
      await act(async () => {
        drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      });
      expect(document.activeElement).toBe(close);
      await act(async () => {
        close.focus();
      });
      await act(async () => {
        drawer.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
        );
      });
      expect(document.activeElement).toBe(last);
    } finally {
      unmount();
    }
  });
});

describe("app shell — mobile layout (< 640px)", () => {
  it("renders a compact top bar with brand, repo area, and menu button", async () => {
    const { host, unmount } = await renderAt(320, makeClient({ state: CONNECTED_SESSION }));
    try {
      expect(host.querySelector(".shell-sidebar")).toBeNull();
      expect(host.querySelector(".shell-rail")).toBeNull();
      expect(host.querySelector(".shell-topbar")).not.toBeNull();
      expect(host.querySelector(".shell-topbar .app-title")?.textContent).toBe("GitDatNote");
      expect(host.querySelector(".shell-topbar-repo")).not.toBeNull();
      expect(host.querySelector("button[aria-label='Open menu']")).not.toBeNull();
    } finally {
      unmount();
    }
  });

  it("opens the drawer with the full navigation and navigates from it", async () => {
    const { host, unmount } = await renderAt(320, makeClient({ state: CONNECTED_SESSION }));
    try {
      await act(async () => {
        host.querySelector("button[aria-label='Open menu']")!.click();
      });
      const drawer = host.querySelector(".shell-drawer");
      expect(drawer).not.toBeNull();
      // Full labels, not icon rail items.
      expect(drawer!.textContent).toMatch(/Articles/);
      expect(drawer!.textContent).toMatch(/Published/);
      expect(drawer!.querySelector(".shell-rail")).toBeNull();
      const articles = Array.from(drawer!.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Articles",
      )!;
      await act(async () => {
        articles.click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(headingWith(host, "Articles")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("closes the drawer with Escape and returns focus to the menu button", async () => {
    const { host, unmount } = await renderAt(320, makeClient({ state: CONNECTED_SESSION }));
    try {
      const trigger = host.querySelector("button[aria-label='Open menu']")!;
      await act(async () => {
        trigger.click();
      });
      const drawer = host.querySelector(".shell-drawer")!;
      await act(async () => {
        drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      unmount();
    }
  });
});

describe("app shell — disconnected and error states", () => {
  it("a 401/disconnected session exposes no privileged navigation and a prominent Connect action", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: DISCONNECTED_SESSION }));
    try {
      expect(host.textContent).toContain("Not signed in");
      expect(host.textContent).not.toContain("Signed in as");
      // No privileged screens or controls are reachable while signed out.
      for (const label of ["Articles", "Drafts", "Published", "Sites"]) {
        expect(buttonByText(host, label)).toBeUndefined();
      }
      // The prominent, keyboard-accessible Connect GitHub action.
      const connect = host.querySelector(".shell-connect-action")!;
      expect(connect).not.toBeNull();
      expect(connect.textContent).toContain("Connect GitHub");
      // Useful settings access is preserved while signed out.
      expect(buttonByText(host, "Settings")).toBeDefined();
      expect(buttonByText(host, "Help")).toBeDefined();
      // The disconnected view still offers GitHub connect.
      expect(buttonByText(host, "Connect GitHub")).toBeDefined();
    } finally {
      unmount();
    }
  });

  it("keeps the error view inside the shell with retry recovery", async () => {
    const error: ErrorDetail = {
      code: "GITHUB_UNAVAILABLE",
      message: "Server error 500",
      retryable: true,
      status: 500,
    };
    const { host, unmount } = await renderAt(
      1024,
      makeClient({ state: DISCONNECTED_SESSION, error }),
    );
    try {
      expect(host.querySelector(".shell-sidebar")).not.toBeNull();
      expect(host.textContent).toMatch(/Connection problem/);
      // The generic error recovery offers a retry action.
      expect(buttonByText(host, "Retry")).toBeDefined();
      // The same access boundary applies: no privileged screens, and the
      // Connect action is available while the session state is in error.
      for (const label of ["Articles", "Drafts", "Published", "Sites"]) {
        expect(buttonByText(host, label)).toBeUndefined();
      }
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
    } finally {
      unmount();
    }
  });
});

/**
 * Review/task-2.1 correction: the shell's connected user area owns the
 * Disconnect action, so a connected user who navigates away from the
 * connected view (Articles, Drafts, …) keeps a single protected Disconnect
 * with the full failure/recovery behavior.
 */
describe("shell Disconnect after navigating away (review/task-2.1)", () => {
  const SESSION_USER = { login: "octo-tester", name: "Octo Tester" };
  const TOKEN = "a".repeat(64);
  const FRESH_TOKEN = "b".repeat(64);

  /** Mount a connected app at desktop width and navigate to `screen`. */
  async function connectedAppAt(screen: string, client: ApiClient) {
    const { host, unmount } = await renderAt(1280, client);
    await act(async () => {
      buttonByText(host, screen)!.click();
    });
    return { host, unmount };
  }

  function disconnectButton(host: HTMLElement): HTMLButtonElement {
    const button = buttonByText(host, "Disconnect")!;
    expect(button).toBeDefined();
    return button;
  }

  it("stays available after navigation and disconnects with the session token", async () => {
    const logoutTokens: unknown[] = [];
    const client = {
      getSession: () =>
        Promise.resolve({
          state: { connected: true, user: SESSION_USER, csrfToken: TOKEN },
        }),
      listRepositories: () => Promise.resolve([]),
      disconnectGithub: (token?: unknown) => {
        logoutTokens.push(token);
        return Promise.resolve(undefined);
      },
    } as unknown as ApiClient;
    const { host, unmount } = await connectedAppAt("Drafts", client);
    try {
      expect(headingWith(host, "Drafts")).toBe(true);
      // The single action still lives in the shell's connected user area.
      const disconnect = disconnectButton(host);
      expect(disconnect.closest(".shell-user-area")).not.toBeNull();
      await act(async () => {
        disconnect.click();
      });
      expect(logoutTokens).toEqual([TOKEN]);
      // Confirmed logout reconciles: identity gone, user area signed out.
      expect(host.querySelector(".session-identity")).toBeNull();
      expect(host.textContent).toContain("Not signed in");
      expect(buttonByText(host, "Disconnect")).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it("reports a failed Disconnect from another screen, keeps the connection, and recovers when the action is used again", async () => {
    let attempts = 0;
    const client = {
      getSession: () =>
        Promise.resolve({
          state: { connected: true, user: SESSION_USER, csrfToken: TOKEN },
        }),
      listRepositories: () => Promise.resolve([]),
      disconnectGithub: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            new ApiError({
              code: "GITHUB_UNAVAILABLE",
              message: "GitHub is temporarily unavailable.",
              retryable: true,
              status: 502,
            }),
          );
        }
        return Promise.resolve(undefined);
      },
    } as unknown as ApiClient;
    const { host, unmount } = await connectedAppAt("Drafts", client);
    try {
      const userArea = host.querySelector(".shell-user-area")!;
      await act(async () => {
        disconnectButton(host).click();
      });
      // Failure feedback in the user area; the connection is preserved.
      expect(userArea.textContent).toMatch(/Couldn't disconnect/i);
      expect(host.textContent).toContain("Signed in as octo-tester");
      expect(headingWith(host, "Not connected to GitHub")).toBe(false);
      // The action stays available (same behavior as the ConnectedView
      // control): using it again retries the logout.
      const retry = buttonByText(host, "Disconnect")!;
      expect(retry.closest(".shell-user-area")).not.toBeNull();
      await act(async () => {
        retry.click();
      });
      expect(attempts).toBe(2);
      expect(host.querySelector(".session-identity")).toBeNull();
      expect(host.textContent).toContain("Not signed in");
    } finally {
      unmount();
    }
  });

  it("offers a session recheck after a CSRF-rejected Disconnect from another screen, then disconnects with the fresh token", async () => {
    let probeCount = 0;
    const logoutTokens: unknown[] = [];
    const client = {
      getSession: () => {
        probeCount += 1;
        return Promise.resolve({
          state: {
            connected: true,
            user: SESSION_USER,
            csrfToken: probeCount === 1 ? TOKEN : FRESH_TOKEN,
          },
        });
      },
      listRepositories: () => Promise.resolve([]),
      disconnectGithub: (token?: unknown) => {
        logoutTokens.push(token);
        if (logoutTokens.length === 1) {
          return Promise.reject(
            new ApiError({
              code: "CSRF_INVALID",
              message: "Your session token was missing or invalid. Please try again.",
              retryable: false,
              status: 403,
            }),
          );
        }
        return Promise.resolve(undefined);
      },
    } as unknown as ApiClient;
    const { host, unmount } = await connectedAppAt("Drafts", client);
    try {
      const userArea = host.querySelector(".shell-user-area")!;
      await act(async () => {
        disconnectButton(host).click();
      });
      // The rejected logout is not claimed as a disconnect.
      expect(userArea.textContent).toMatch(/Couldn't disconnect/i);
      expect(userArea.textContent).toMatch(/still active/i);
      expect(host.textContent).toContain("Signed in as octo-tester");
      // The recheck re-probes the session (no logout resend).
      const recheck = buttonByText(host, "Recheck session")!;
      expect(recheck.closest(".shell-user-area")).not.toBeNull();
      await act(async () => {
        recheck.click();
      });
      expect(probeCount).toBe(2);
      expect(logoutTokens).toEqual([TOKEN]);
      // The fresh session restores the protected Disconnect in the user area.
      const disconnect = disconnectButton(host);
      expect(disconnect.closest(".shell-user-area")).not.toBeNull();
      expect(userArea.textContent).not.toMatch(/Couldn't disconnect/i);
      await act(async () => {
        disconnect.click();
      });
      expect(logoutTokens).toEqual([TOKEN, FRESH_TOKEN]);
      expect(probeCount).toBe(2); // no extra probe after a confirmed logout
      expect(host.querySelector(".session-identity")).toBeNull();
      expect(host.textContent).toContain("Not signed in");
    } finally {
      unmount();
    }
  });

  it("offers no unprotected logout after navigation when the session has no CSRF token", async () => {
    const client = {
      getSession: () =>
        Promise.resolve({
          state: { connected: true, user: SESSION_USER },
        }),
      listRepositories: () => Promise.resolve([]),
      disconnectGithub: () => Promise.reject(new Error("must never be called")),
    } as unknown as ApiClient;
    const { host, unmount } = await connectedAppAt("Drafts", client);
    try {
      expect(headingWith(host, "Drafts")).toBe(true);
      expect(buttonByText(host, "Disconnect")).toBeUndefined();
      const userArea = host.querySelector(".shell-user-area")!;
      expect(userArea.textContent).toMatch(/Sign-out is unavailable/i);
      expect(userArea.querySelectorAll("button").length).toBe(0);
    } finally {
      unmount();
    }
  });

  it("keeps preview mode clearly disconnected in the shell's user area", async () => {
    const client = makeClient({ state: DISCONNECTED_SESSION });
    const { host, unmount } = await renderAt(1280, client);
    try {
      await act(async () => {
        buttonByText(host, "Preview the connected layout (sample data)")!.click();
      });
      // The labeled preview banner is present in the main content…
      expect(host.textContent).toMatch(/Preview — sample data only/i);
      expect(host.textContent).toMatch(/not a live GitHub connection/i);
      // …and the shell's user area is clearly disconnected: signed out, no
      // Disconnect action anywhere in the document.
      const userArea = host.querySelector(".shell-user-area")!;
      expect(userArea.textContent).toContain("Not signed in");
      expect(userArea.textContent).not.toContain("Signed in as");
      expect(buttonByText(host, "Disconnect")).toBeUndefined();
      expect(host.querySelectorAll(".shell-user-area button").length).toBe(0);
    } finally {
      unmount();
    }
  });
});

/**
 * Review/task-2.1 correction: exactly one nav item carries
 * aria-current="page" at a time. While the Settings hub is open only
 * Settings is current; the previously selected screen regains the state
 * when the user leaves the hub — in every rendered nav layout.
 */
describe("single current nav item around Settings (review/task-2.1)", () => {
  function currentPages(host: HTMLElement, scope?: string): string[] {
    const scopeEl = scope ? host.querySelector(scope)! : host;
    return Array.from(scopeEl.querySelectorAll('[aria-current="page"]')).map(
      (el) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "",
    );
  }

  it("desktop sidebar: Settings takes the current state while open and the previous screen regains it", async () => {
    const { host, unmount } = await renderAt(
      1024,
      makeClient({ state: CONNECTED_SESSION }),
    );
    try {
      const articles = buttonByText(host, "Articles")!;
      const settings = buttonByText(host, "Settings")!;
      await act(async () => {
        articles.click();
      });
      expect(currentPages(host, ".shell-sidebar")).toEqual(["Articles"]);

      await act(async () => {
        settings.click();
      });
      // Only Settings is current while the hub is open.
      expect(currentPages(host, ".shell-sidebar")).toEqual(["Settings"]);

      await act(async () => {
        host.querySelector(".settings-back")!.click();
      });
      // Leaving the hub restores the previous screen's current state.
      expect(currentPages(host, ".shell-sidebar")).toEqual(["Articles"]);
    } finally {
      unmount();
    }
  });

  it("tablet rail: Settings takes the current state while open and the previous screen regains it", async () => {
    const { host, unmount } = await renderAt(
      768,
      makeClient({ state: CONNECTED_SESSION }),
    );
    try {
      const articles = host.querySelector('.shell-rail button[aria-label="Articles"]')!;
      const settings = host.querySelector('.shell-rail button[aria-label="Settings"]')!;
      await act(async () => {
        articles.click();
      });
      expect(currentPages(host, ".shell-rail")).toEqual(["Articles"]);

      await act(async () => {
        settings.click();
      });
      expect(currentPages(host, ".shell-rail")).toEqual(["Settings"]);

      await act(async () => {
        host.querySelector(".settings-back")!.click();
      });
      expect(currentPages(host, ".shell-rail")).toEqual(["Articles"]);
    } finally {
      unmount();
    }
  });

  it("drawer: Settings takes the current state while open and the previous screen regains it", async () => {
    const { host, unmount } = await renderAt(
      320,
      makeClient({ state: CONNECTED_SESSION }),
    );
    try {
      const openDrawer = () =>
        act(async () => {
          host.querySelector("button[aria-label='Open menu']")!.click();
        });
      const drawerButton = (label: string): HTMLButtonElement => {
        const drawer = host.querySelector(".shell-drawer")!;
        return Array.from(drawer.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label,
        )!;
      };

      // Select Articles from the drawer (the drawer closes after selection).
      await openDrawer();
      await act(async () => {
        drawerButton("Articles").click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();

      // Open Settings from the drawer; reopening shows only Settings as current.
      await openDrawer();
      await act(async () => {
        drawerButton("Settings").click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      await openDrawer();
      expect(currentPages(host, ".shell-drawer")).toEqual(["Settings"]);

      // Leaving the hub via the drawer's Settings entry restores Articles.
      await act(async () => {
        drawerButton("Settings").click();
      });
      expect(host.querySelector(".shell-drawer")).toBeNull();
      await openDrawer();
      expect(currentPages(host, ".shell-drawer")).toEqual(["Articles"]);
    } finally {
      unmount();
    }
  });
});

/**
 * Design task 2.3: the shell's access boundary. While the session is not
 * confirmed connected (401/disconnected, loading, or error), no privileged
 * screen or control is reachable; a prominent, keyboard-accessible Connect
 * GitHub action is available at every layout; stale privileged selections
 * clear on logout and session loss; Help and Settings stay reachable; no
 * privileged repository/content request is issued for a signed-out session.
 */
describe("shell access boundary (design task 2.3)", () => {
  const CONNECTED_USER = { login: "octo-tester", name: "Octo Tester" };
  const TOKEN = "a".repeat(64);
  const PRIVILEGED_LABELS = ["Articles", "Drafts", "Published", "Sites"] as const;

  function assertNoPrivilegedNav(host: HTMLElement) {
    for (const label of PRIVILEGED_LABELS) {
      expect(buttonByText(host, label)).toBeUndefined();
    }
  }

  function connectedClient(overrides: Record<string, unknown> = {}) {
    return {
      getSession: () =>
        Promise.resolve({
          state: { connected: true, user: CONNECTED_USER, csrfToken: TOKEN },
        }),
      listRepositories: () => Promise.resolve([]),
      connectGithub: () => undefined,
      disconnectGithub: () => Promise.resolve(undefined),
      ...overrides,
    } as unknown as ApiClient;
  }

  it("the navigation gate denies privileged screens in every non-connected state", () => {
    const states: Record<string, ConnectionState> = {
      loading: { status: "loading" },
      disconnected: { status: "disconnected" },
      error: {
        status: "error",
        detail: {
          code: "GITHUB_UNAVAILABLE",
          message: "Server error 500",
          retryable: true,
          status: 500,
        },
      },
    };
    for (const connection of Object.values(states)) {
      for (const screen of PRIVILEGED_SCREENS) {
        expect(canNavigateTo(screen, connection)).toBe(false);
      }
      expect(canNavigateTo("help", connection)).toBe(true);
      expect(canNavigateTo("settings", connection)).toBe(true);
    }
    const connected: ConnectionState = {
      status: "connected",
      session: { connected: true, user: CONNECTED_USER },
    };
    for (const screen of PRIVILEGED_SCREENS) {
      expect(canNavigateTo(screen, connected)).toBe(true);
    }
  });

  it("a 401 session issues no privileged requests, keeps Help and Settings, and offers a keyboard-reachable Connect", async () => {
    const privilegedCalls: string[] = [];
    const client = connectedClient({
      getSession: () => Promise.resolve({ state: DISCONNECTED_SESSION }),
      listRepositories: () => {
        privilegedCalls.push("listRepositories");
        return Promise.resolve([]);
      },
      readContent: () => {
        privilegedCalls.push("readContent");
        return Promise.reject(new Error("privileged request in a 401 session"));
      },
    });
    const { host, unmount } = await renderAt(1024, client);
    try {
      expect(host.textContent).toContain("Not connected to GitHub");
      assertNoPrivilegedNav(host);
      // Useful settings access stays available while signed out.
      await act(async () => {
        buttonByText(host, "Help")!.click();
      });
      expect(headingWith(host, "Help")).toBe(true);
      await act(async () => {
        buttonByText(host, "Settings")!.click();
      });
      expect(host.querySelector("#settings-hub")).not.toBeNull();
      // The Connect action is a native, focusable button (keyboard reachable).
      const connect = host.querySelector(".shell-connect-action")!;
      expect(connect).not.toBeNull();
      await act(async () => {
        connect.focus();
      });
      expect(document.activeElement).toBe(connect);
      // No privileged repository/content request was issued.
      expect(privilegedCalls).toEqual([]);
    } finally {
      unmount();
    }
  });

  it("a loading session applies the same boundary", async () => {
    const client = {
      getSession: () => new Promise<SessionOutcome>(() => {}),
      listRepositories: () => Promise.resolve([]),
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1024, client);
    try {
      expect(host.textContent).toContain("Checking your GitHub connection…");
      assertNoPrivilegedNav(host);
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
      // Help stays reachable while the session check is in flight.
      await act(async () => {
        buttonByText(host, "Help")!.click();
      });
      expect(headingWith(host, "Help")).toBe(true);
    } finally {
      unmount();
    }
  });

  it("a session-error state applies the same boundary", async () => {
    const client = {
      getSession: () =>
        Promise.resolve({
          state: DISCONNECTED_SESSION,
          error: {
            code: "GITHUB_UNAVAILABLE",
            message: "Server error 500",
            retryable: true,
            status: 500,
          },
        }),
      listRepositories: () => Promise.resolve([]),
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1024, client);
    try {
      expect(host.textContent).toMatch(/Connection problem/);
      assertNoPrivilegedNav(host);
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
      expect(buttonByText(host, "Retry")).toBeDefined();
    } finally {
      unmount();
    }
  });

  it("a confirmed logout clears a stale privileged screen selection", async () => {
    const client = connectedClient();
    const { host, unmount } = await renderAt(1280, client);
    try {
      await act(async () => {
        buttonByText(host, "Articles")!.click();
      });
      expect(headingWith(host, "Articles")).toBe(true);
      await act(async () => {
        buttonByText(host, "Disconnect")!.click();
      });
      // The stale Articles selection must not remain visible after logout.
      expect(headingWith(host, "Articles")).toBe(false);
      expect(host.textContent).toContain("Not connected to GitHub");
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
      assertNoPrivilegedNav(host);
    } finally {
      unmount();
    }
  });

  it("a definitive session loss (401 on logout) clears a stale privileged screen selection", async () => {
    const client = connectedClient({
      disconnectGithub: () =>
        Promise.reject(
          new ApiError({
            code: "UNAUTHORIZED",
            message: "Your session is no longer valid.",
            retryable: false,
            status: 401,
          }),
        ),
    });
    const { host, unmount } = await renderAt(1280, client);
    try {
      await act(async () => {
        buttonByText(host, "Articles")!.click();
      });
      expect(headingWith(host, "Articles")).toBe(true);
      await act(async () => {
        buttonByText(host, "Disconnect")!.click();
      });
      // The definitive session loss reconciles: the stale screen is gone.
      expect(headingWith(host, "Articles")).toBe(false);
      expect(host.textContent).toContain("Not connected to GitHub");
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
      assertNoPrivilegedNav(host);
    } finally {
      unmount();
    }
  });

  it("a session lost on recheck (CSRF-invalid logout, then 401 probe) clears a stale privileged selection", async () => {
    let probeCount = 0;
    const client = {
      getSession: () => {
        probeCount += 1;
        return probeCount === 1
          ? Promise.resolve({
              state: { connected: true, user: CONNECTED_USER, csrfToken: TOKEN },
            })
          : Promise.resolve({ state: DISCONNECTED_SESSION });
      },
      listRepositories: () => Promise.resolve([]),
      connectGithub: () => undefined,
      disconnectGithub: () =>
        Promise.reject(
          new ApiError({
            code: "CSRF_INVALID",
            message: "Your session token was missing or invalid. Please try again.",
            retryable: false,
            status: 403,
          }),
        ),
    } as unknown as ApiClient;
    const { host, unmount } = await renderAt(1280, client);
    try {
      await act(async () => {
        buttonByText(host, "Articles")!.click();
      });
      expect(headingWith(host, "Articles")).toBe(true);
      // The CSRF-invalid logout is not a session loss: the user is offered
      // a session recheck instead of a disconnect.
      await act(async () => {
        buttonByText(host, "Disconnect")!.click();
      });
      expect(host.textContent).toContain("Signed in as octo-tester");
      await act(async () => {
        buttonByText(host, "Recheck session")!.click();
      });
      expect(probeCount).toBe(2);
      // The recheck confirms the session is gone: the stale Articles
      // selection must not remain visible.
      expect(headingWith(host, "Articles")).toBe(false);
      expect(host.textContent).toContain("Not connected to GitHub");
      expect(host.querySelector(".shell-connect-action")).not.toBeNull();
      assertNoPrivilegedNav(host);
    } finally {
      unmount();
    }
  });

  it("the signed-out Connect action is keyboard reachable at every layout", async () => {
    // Desktop: directly in the sidebar.
    let mounted = await renderAt(1024, makeClient({ state: DISCONNECTED_SESSION }));
    try {
      const connect =
        mounted.host.querySelector(".shell-sidebar .shell-connect-action")!;
      expect(connect).not.toBeNull();
      await act(async () => {
        connect.focus();
      });
      expect(document.activeElement).toBe(connect);
    } finally {
      mounted.unmount();
    }

    // Tablet: reachable through the drawer (the rail keeps only Settings/Help).
    mounted = await renderAt(768, makeClient({ state: DISCONNECTED_SESSION }));
    try {
      expect(mounted.host.querySelector(".shell-rail .shell-connect-action")).toBeNull();
      await act(async () => {
        mounted.host.querySelector("button[aria-label='Open menu']")!.click();
      });
      const drawer = mounted.host.querySelector(".shell-drawer")!;
      const connect = drawer.querySelector(".shell-connect-action")!;
      expect(connect).not.toBeNull();
      await act(async () => {
        connect.focus();
      });
      expect(document.activeElement).toBe(connect);
    } finally {
      mounted.unmount();
    }

    // Mobile: reachable through the drawer (the top bar carries no nav).
    mounted = await renderAt(320, makeClient({ state: DISCONNECTED_SESSION }));
    try {
      expect(mounted.host.querySelector(".shell-topbar .shell-connect-action")).toBeNull();
      await act(async () => {
        mounted.host.querySelector("button[aria-label='Open menu']")!.click();
      });
      const drawer = mounted.host.querySelector(".shell-drawer")!;
      const connect = drawer.querySelector(".shell-connect-action")!;
      expect(connect).not.toBeNull();
      await act(async () => {
        connect.focus();
      });
      expect(document.activeElement).toBe(connect);
    } finally {
      mounted.unmount();
    }
  });
});