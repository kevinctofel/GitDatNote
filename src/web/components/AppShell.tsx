import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { ApiClient } from "../api";
import { PRIVILEGED_SCREENS } from "../types";
import type { ConnectionState, NavScreen } from "../types";
import { useShellLayout } from "../shell-layout";
import { useDisconnect } from "./use-disconnect";
import { RepositoryArea, SelectedRepositoryLabel } from "./RepositoryArea";
import type { ShellIconProps } from "./ShellIcons";
import {
  ArticlesIcon,
  CloseIcon,
  DraftsIcon,
  ExternalLinkIcon,
  GearIcon,
  HelpIcon,
  MenuIcon,
  PenNibIcon,
  PublishedIcon,
  SitesIcon,
} from "./ShellIcons";

/**
 * Branded application shell (design-gitdatnote-ui task 2.1).
 *
 * - desktop (>= 1024px): persistent 248px sidebar.
 * - tablet (640-1023px): icon rail; full navigation in an overlay drawer.
 * - mobile (< 640px): compact top bar; full-height drawer.
 *
 * Navigation is honest: only screens that exist are operable, future
 * screens render labeled placeholders (see Screens.tsx), and no counts are
 * fabricated. Repository fetching/switching is task 2.2 — the selector
 * position is a clearly labeled structural placeholder.
 */

export type NavTarget = NavScreen | "settings";

interface AppShellProps {
  connection: ConnectionState;
  /** Content screen the user is on; null shows the connection-state view. */
  activeScreen: NavScreen | null;
  settingsOpen: boolean;
  onNavigate: (target: NavTarget) => void;
  /** API client backing the shell's Disconnect action (task 3.6 flow). */
  client: ApiClient;
  /** Called when the session is definitively lost. */
  onDisconnected: () => void;
  /** Re-probe the session after a CSRF-rejected logout. */
  onRecheckSession: () => void;
  children: ReactNode;
}

interface NavEntry {
  id: NavTarget;
  label: string;
  Icon: (props: ShellIconProps) => JSX.Element;
}

const PRIMARY_NAV: NavEntry[] = [
  { id: "articles", label: "Articles", Icon: ArticlesIcon },
  { id: "drafts", label: "Drafts", Icon: DraftsIcon },
  { id: "published", label: "Published", Icon: PublishedIcon },
];

const SECONDARY_NAV: NavEntry[] = [
  { id: "sites", label: "Sites", Icon: SitesIcon },
  { id: "settings", label: "Settings", Icon: GearIcon },
  { id: "help", label: "Help", Icon: HelpIcon },
];

/**
 * Prominent Connect GitHub action (design task 2.3, §5.1 "Not connected"):
 * shown in the sidebar and drawer navigation while the session is not
 * connected (loading, disconnected, or error). It runs the existing
 * working OAuth start flow (`/api/auth/github/start`) — never a dead link
 * or a premature onboarding promise.
 */
function ConnectAction({ client }: { client: ApiClient }): JSX.Element {
  return (
    <button
      type="button"
      className="shell-connect-action"
      onClick={() => client.connectGithub()}
    >
      <ExternalLinkIcon size={16} />
      <span>Connect GitHub</span>
    </button>
  );
}

const DRAWER_FOCUSABLE_SELECTOR =
  "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

/**
 * The only avatar source the UI renders: an https URL on GitHub's own
 * avatar host (mirrors ConnectedView). Anything else is omitted.
 */
function safeAvatarUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "avatars.githubusercontent.com"
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className={compact ? "shell-brand shell-brand-compact" : "shell-brand"}>
      <PenNibIcon size={compact ? 20 : 24} className="shell-brand-mark" />
      <span className="app-title">GitDatNote</span>
    </span>
  );
}

/**
 * Bottom-anchored user area: identity plus the shared Disconnect action
 * when connected, honest copy otherwise. The shell (not any single screen)
 * owns the Disconnect control, so it stays reachable on every screen and
 * there is exactly one such action per app (design §5.1).
 */
function UserArea({
  connection,
  disconnect,
}: {
  connection: ConnectionState;
  disconnect: ReturnType<typeof useDisconnect>;
}) {
  if (connection.status === "connected" && connection.session.connected) {
    const { user } = connection.session;
    const avatar = safeAvatarUrl(user.avatarUrl);
    const { state, canDisconnect, disconnect: runDisconnect, recheckSession } =
      disconnect;
    return (
      <div className="shell-user-area">
        <div className="shell-user-row">
          {avatar ? (
            <img
              className="avatar"
              src={avatar}
              alt={`Avatar for ${user.login}`}
              width={32}
              height={32}
            />
          ) : null}
          <p className="session-user">Signed in as {user.login}</p>
        </div>
        <div className="shell-user-actions">
          {state.status === "pending" ? (
            <p className="logout-status" role="status">
              Disconnecting…
            </p>
          ) : null}
          {state.status === "failed" ? (
            <p className="logout-error" role="alert">
              {`Couldn't disconnect: ${state.detail?.message ?? "Unknown error."}`}
            </p>
          ) : null}
          {state.status === "failed" && state.detail?.code === "CSRF_INVALID" ? (
            <>
              <p className="logout-recovery-note">
                Your GitHub connection is still active.
              </p>
              <button
                type="button"
                className="btn-secondary shell-user-actions-recheck"
                onClick={recheckSession}
              >
                Recheck session
              </button>
            </>
          ) : canDisconnect ? (
            <button
              type="button"
              className="btn-secondary shell-user-actions-disconnect"
              disabled={state.status === "pending"}
              onClick={runDisconnect}
            >
              Disconnect
            </button>
          ) : (
            <p className="logout-recovery-note">
              Sign-out is unavailable for this session.
            </p>
          )}
        </div>
      </div>
    );
  }
  if (connection.status === "loading") {
    // Nothing to claim while the session check is in flight.
    return <div className="shell-user-area" aria-hidden="true" />;
  }
  return (
    <div className="shell-user-area">
      <p className="session-user">Not signed in</p>
    </div>
  );
}

export function AppShell({
  connection,
  activeScreen,
  settingsOpen,
  onNavigate,
  client,
  onDisconnected,
  onRecheckSession,
  children,
}: AppShellProps) {
  const layout = useShellLayout();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const drawerCloseRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  // After a drawer item is selected, focus lands on the main content
  // landmark (a sensible visible place, per the shell spec) instead of
  // staying on the menu trigger behind the closed drawer.
  const mainRef = useRef<HTMLElement | null>(null);
  const focusMainAfterCloseRef = useRef(false);

  // The shell's user area owns the CSRF-protected Disconnect action
  // (design §5.1): it stays reachable on every screen, and there is
  // exactly one such action per app.
  const disconnect = useDisconnect({
    client,
    session: connection.status === "connected" ? connection.session : null,
    onDisconnected,
    onRecheckSession,
  });

  // Task 2.3 (§5.1 "Not connected"): while the session is not connected
  // (loading, disconnected, or error), the navigation exposes only the
  // non-privileged entries plus the prominent Connect GitHub action.
  const signedIn = connection.status === "connected";
  const primaryNav = signedIn ? PRIMARY_NAV : [];
  const secondaryNav = signedIn
    ? SECONDARY_NAV
    : SECONDARY_NAV.filter(
        (entry) =>
          entry.id === "settings" || !PRIVILEGED_SCREENS.has(entry.id),
      );
  const connectAction = signedIn ? null : <ConnectAction client={client} />;

  const openDrawer = useCallback(() => setDrawerOpen(true), []);

  /** Closes the drawer and returns focus to the menu trigger. */
  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    menuTriggerRef.current?.focus();
  }, []);

  // Move focus into the open drawer and keep page scroll pinned behind it.
  useEffect(() => {
    if (!drawerOpen) return;
    drawerCloseRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [drawerOpen]);

  // When the drawer closes because a nav item was selected (rather than
  // Escape or the close control), move focus to the main content landmark
  // so the user lands on a sensible visible location.
  useEffect(() => {
    if (drawerOpen || !focusMainAfterCloseRef.current) return;
    focusMainAfterCloseRef.current = false;
    mainRef.current?.focus({ preventScroll: true });
  }, [drawerOpen]);

  // Escape closes the drawer (focus returns to the trigger); Tab cycles
  // within the drawer so focus never escapes into the closed page behind.
  const handleDrawerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (event.key !== "Tab" || !drawerRef.current) return;
      const focusable = Array.from(
        drawerRef.current.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE_SELECTOR),
      ).filter((el) => !el.hasAttribute("disabled"));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !drawerRef.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !drawerRef.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    },
    [closeDrawer],
  );

  const renderNavItem = (entry: NavEntry, inDrawer: boolean) => {
    const isSettings = entry.id === "settings";
    // The open hub temporarily takes the active slot: while Settings is
    // open only it carries aria-current, and the previous screen regains
    // it when the hub closes.
    const current = isSettings
      ? settingsOpen
      : !settingsOpen && activeScreen === entry.id;
    const activate = () => {
      onNavigate(entry.id);
      if (inDrawer) {
        focusMainAfterCloseRef.current = true;
        closeDrawer();
      }
    };
    const { Icon, label } = entry;
    return (
      <button
        key={entry.id}
        type="button"
        className={isSettings ? "shell-nav-item settings-entry" : "shell-nav-item"}
        aria-current={current ? "page" : undefined}
        aria-expanded={isSettings ? settingsOpen : undefined}
        aria-controls={isSettings && settingsOpen ? "settings-hub" : undefined}
        onClick={activate}
      >
        <Icon />
        <span>{label}</span>
      </button>
    );
  };

  const renderRailItem = (entry: NavEntry) => {
    const current =
      entry.id === "settings"
        ? settingsOpen
        : !settingsOpen && activeScreen === entry.id;
    const { Icon, label } = entry;
    return (
      <button
        key={entry.id}
        type="button"
        className="shell-rail-item"
        aria-label={label}
        aria-current={current ? "page" : undefined}
        onClick={() => onNavigate(entry.id)}
      >
        <Icon size={22} />
        <span className="shell-rail-tooltip" aria-hidden="true">
          {label}
        </span>
      </button>
    );
  };

  const drawer = drawerOpen ? (
    <div className="shell-drawer-layer">
      <div className="shell-drawer-backdrop" aria-hidden="true" onClick={closeDrawer} />
      <div
        ref={drawerRef}
        className="shell-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Navigation menu"
        onKeyDown={handleDrawerKeyDown}
      >
        <div className="shell-drawer-header">
          <Brand />
          <button
            ref={drawerCloseRef}
            type="button"
            className="shell-icon-button shell-drawer-close"
            aria-label="Close menu"
            onClick={closeDrawer}
          >
            <CloseIcon size={20} />
          </button>
        </div>
        <RepositoryArea variant="drawer" />
        <nav className="shell-nav" aria-label="Primary navigation">
          {connectAction}
          {primaryNav.map((entry) => renderNavItem(entry, true))}
        </nav>
        <nav className="shell-nav" aria-label="Secondary navigation">
          {secondaryNav.map((entry) => renderNavItem(entry, true))}
        </nav>
        <UserArea connection={connection} disconnect={disconnect} />
      </div>
    </div>
  ) : null;

  if (layout === "desktop") {
    return (
      <div className="app-shell">
        <aside className="shell-sidebar" aria-label="GitDatNote sidebar">
          <Brand />
          <RepositoryArea />
          <nav className="shell-nav" aria-label="Primary navigation">
            {connectAction}
            {primaryNav.map((entry) => renderNavItem(entry, false))}
          </nav>
          <nav className="shell-nav" aria-label="Secondary navigation">
            {secondaryNav.map((entry) => renderNavItem(entry, false))}
          </nav>
          <UserArea connection={connection} disconnect={disconnect} />
        </aside>
        <div className="shell-main">
          <main ref={mainRef} tabIndex={-1}>{children}</main>
        </div>
      </div>
    );
  }

  if (layout === "tablet") {
    return (
      <div className="app-shell">
        <aside className="shell-rail" aria-label="GitDatNote navigation rail">
          <button
            ref={menuTriggerRef}
            type="button"
            className="shell-rail-item shell-menu-trigger"
            aria-label="Open menu"
            aria-expanded={drawerOpen}
            onClick={() => (drawerOpen ? closeDrawer() : openDrawer())}
          >
            <MenuIcon size={22} />
            <span className="shell-rail-tooltip" aria-hidden="true">Menu</span>
          </button>
          <div className="shell-rail-sep" aria-hidden="true" />
          <nav className="shell-rail-nav" aria-label="Primary navigation">
            {primaryNav.map(renderRailItem)}
          </nav>
          <nav className="shell-rail-nav" aria-label="Secondary navigation">
            {secondaryNav.map(renderRailItem)}
          </nav>
        </aside>
        <div className="shell-main">
          <main ref={mainRef} tabIndex={-1}>{children}</main>
        </div>
        {drawer}
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="shell-topbar">
        <Brand compact />
        <span className="shell-topbar-repo">
          <SelectedRepositoryLabel />
        </span>
        <button
          ref={menuTriggerRef}
          type="button"
          className="shell-icon-button shell-menu-trigger"
          aria-label="Open menu"
          aria-expanded={drawerOpen}
          onClick={() => (drawerOpen ? closeDrawer() : openDrawer())}
        >
          <MenuIcon size={22} />
        </button>
      </header>
      <div className="shell-main">
        <main ref={mainRef} tabIndex={-1}>{children}</main>
      </div>
      {drawer}
    </div>
  );
}
