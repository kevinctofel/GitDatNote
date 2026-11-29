// @vitest-environment happy-dom
/**
 * Application shell unit tests (design-gitdatnote-ui task 2.1): layout by
 * viewport, navigation states, existing-screen transitions, connected
 * identity and Disconnect, disconnected access, drawer open/close and
 * focus return.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiClient, ErrorDetail, SessionOutcome, SessionState } from "../../src/web/api";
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
  it("renders the branded sidebar with brand, repo slot, nav, and user area", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: CONNECTED_SESSION }));
    try {
      expect(host.querySelector(".app-shell")).not.toBeNull();
      expect(host.querySelector(".shell-sidebar")).not.toBeNull();
      expect(host.querySelector(".shell-rail")).toBeNull();
      expect(host.querySelector(".shell-topbar")).toBeNull();
      expect(host.querySelector(".shell-brand .app-title")?.textContent).toBe("GitDatNote");
      expect(host.querySelector(".shell-repo-slot")).not.toBeNull();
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

  it("navigates to placeholder screens with an accessible active state", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: CONNECTED_SESSION }));
    try {
      const articles = buttonByText(host, "Articles")!;
      await act(async () => {
        articles.click();
      });
      expect(articles.getAttribute("aria-current")).toBe("page");
      expect(headingWith(host, "Articles")).toBe(true);

      // Honest placeholder: no fabricated counts, no editing/publishing claims.
      const mainText = host.textContent ?? "";
      expect(mainText).toMatch(/arrives in a later phase/);
      expect(mainText).not.toMatch(/\d+ articles/i);
      // The repository slot stays a labeled structural placeholder.
      const mainSlots = host.querySelectorAll(".screen .shell-repo-slot");
      expect(mainSlots.length).toBe(1);
      expect(mainSlots[0].textContent).toMatch(/Repository selector/);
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

  it("keeps exactly one Disconnect action (ConnectedView identity is preserved)", async () => {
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
  it("shows 'Not signed in' in the user area and keeps connect reachable", async () => {
    const { host, unmount } = await renderAt(1024, makeClient({ state: DISCONNECTED_SESSION }));
    try {
      expect(host.textContent).toContain("Not signed in");
      expect(host.textContent).not.toContain("Signed in as");
      // The disconnected view still offers GitHub connect.
      expect(buttonByText(host, "Connect GitHub")).toBeDefined();
      // Primary nav is operable: the placeholder offers its own connect action.
      await act(async () => {
        buttonByText(host, "Articles")!.click();
      });
      expect(headingWith(host, "Articles")).toBe(true);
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
    } finally {
      unmount();
    }
  });
});
