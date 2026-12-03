import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClient } from "./api";
import { PRIVILEGED_SCREENS, canNavigateTo } from "./types";
import type { ConnectionState, NavScreen } from "./types";
import type { NavTarget } from "./components/AppShell";
import { AppShell } from "./components/AppShell";
import { ApiErrorRecovery } from "./components/ApiErrorRecovery";
import { ArticleList } from "./components/ArticleList";
import { ConnectedView } from "./components/ConnectedView";
import { DisconnectedView } from "./components/DisconnectedView";
import { ErrorView } from "./components/ErrorView";
import { HelpScreen, PlaceholderScreen } from "./components/Screens";
import { SettingsHub } from "./components/settings/SettingsHub";
import { RepositoryProvider } from "./repo-context";

interface AppProps {
  /** Injectable API client (defaults to a real client in production). */
  client?: ApiClient;
}

/**
 * Branded application shell (design tasks 2.1 / 1.4).
 *
 * Probes `GET /api/session` (foundation tasks 3.2/3.4/3.6) to decide
 * between connected / disconnected / loading / error, and hosts the
 * navigation shell: desktop sidebar, tablet icon rail, mobile top bar,
 * and the overlay drawer (task 2.1). Settings (task 1.4) renders in place
 * of the active screen; its entry lives in the shell's secondary
 * navigation.
 *
 * Session loading is guarded by a request-generation counter so that stale
 * responses (out-of-order retries, or a response that lands after the
 * component unmounts) cannot overwrite the current connection state —
 * including after a successful disconnect.
 */
export function App({ client: clientProp }: AppProps = {}) {
  const defaultClient = useMemo(() => new ApiClient(), []);
  const client = clientProp ?? defaultClient;
  const [connection, setConnection] = useState<ConnectionState>({
    status: "loading",
  });
  const [preview, setPreview] = useState(false);
  // Shell content screen (task 2.1); null shows the connection-state view.
  const [activeScreen, setActiveScreen] = useState<NavScreen | null>(null);
  // Settings hub (UI Task 1.4): the hub replaces the main content while
  // open; leaving the hub returns to the view the user came from.
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Request-generation guard: each load increments the generation; a stale
  // completion (an older load, or a response after unmount) is dropped so
  // only the latest load wins.
  const generationRef = useRef(0);

  const loadConnection = useCallback(() => {
    const generation = ++generationRef.current;
    setConnection({ status: "loading" });
    client
      .getSession()
      .then((outcome) => {
        if (generation !== generationRef.current) return;
        if (outcome.state.connected) {
          setConnection({ status: "connected", session: outcome.state });
        } else if (outcome.error) {
          setConnection({ status: "error", detail: outcome.error });
        } else {
          setConnection({ status: "disconnected" });
        }
      })
      .catch(() => {
        // An unexpected session-probe exception is a generic, retryable
        // connection error — never silently "disconnected", and never
        // exposing raw exception details.
        if (generation !== generationRef.current) return;
        setConnection({
          status: "error",
          detail: {
            code: "GITHUB_UNAVAILABLE",
            message: "A connection problem occurred. Please try again.",
            retryable: true,
            status: 502,
          },
        });
      });
  }, [client]);

  /**
   * Task 3.6: called by ConnectedView when the connection is definitively
   * gone (a confirmed logout, or a definitive 401/404). Invalidates any
   * in-flight session or repository responses and transitions to the
   * disconnected view.
   */
  const handleDisconnected = useCallback(() => {
    generationRef.current += 1;
    setConnection({ status: "disconnected" });
    setActiveScreen(null);
  }, []);

  useEffect(() => {
    loadConnection();
    // Invalidate any in-flight load on unmount so a late response cannot
    // trigger a state update on an unmounted component.
    return () => {
      generationRef.current += 1;
    };
  }, [loadConnection]);

  // Shell navigation (task 2.1): content screens replace the active view;
  // Settings toggles the hub, which renders in place of the active screen.
  // Task 2.3: privileged screens are reachable only with a live connected
  // session — navigation attempts while loading, disconnected, or in error
  // are no-ops, and Help/Settings stay reachable.
  const handleNavigate = useCallback(
    (target: NavTarget) => {
      if (target === "settings") {
        setSettingsOpen((open) => !open);
        return;
      }
      if (!canNavigateTo(target, connection)) return;
      setSettingsOpen(false);
      setActiveScreen(target);
    },
    [connection],
  );

  // Task 2.3: a stale privileged selection must not survive a session
  // transition. Whenever the session is not connected (loading,
  // disconnected, or error), reconcile the active screen back to the
  // non-privileged set so no stale content screen remains visible.
  useEffect(() => {
    if (connection.status === "connected") return;
    setActiveScreen((current) =>
      current !== null && PRIVILEGED_SCREENS.has(current) ? null : current,
    );
  }, [connection.status]);

  // Backend auth failures redirect the browser to
  // `/error?reason=<safe-code>`; render that path with fixed, safe copy
  // (never raw query values). Deliberately NOT the application shell — a
  // labeled error state with a path back to the app.
  const [location] = useState(() => window.location);
  if (location.pathname === "/error") {
    return (
      <div className="app">
        <header className="app-header">
          <span className="app-title">GitDatNote</span>
        </header>
        <main>
          <ErrorView search={location.search} />
        </main>
      </div>
    );
  }

  let content: JSX.Element;
  if (settingsOpen) {
    content = <SettingsHub onBack={() => setSettingsOpen(false)} />;
  } else if (activeScreen === "help") {
    content = <HelpScreen />;
  } else if (activeScreen !== null && connection.status === "connected") {
    // Task 2.3: privileged content screens render only with a live
    // connected session (the navigation gate above prevents reaching them
    // while signed out; this is the render-level boundary).
    // Task 3.1: Articles is the first real content screen; the other three
    // stay honest placeholders until tasks 3.2–3.4.
    content =
      activeScreen === "articles" ? (
        // Task 3.3: the live session (with its session-specific CSRF token,
        // when present) authorizes the New Article create flow. The token
        // travels only in the X-CSRF-Token header — never persisted,
        // logged, displayed, or placed in a URL.
        <ArticleList client={client} session={connection.session} />
      ) : (
        <PlaceholderScreen
          screen={activeScreen}
          connected={connection.status === "connected"}
          onConnect={() => client.connectGithub()}
        />
      );
  } else if (connection.status === "loading") {
    content = (
      <section aria-busy="true">
        <p role="status">Checking your GitHub connection…</p>
      </section>
    );
  } else if (connection.status === "error") {
    content = (
      <section aria-label="Connection problem">
        <h1>Connection problem</h1>
        <p>
          GitHub sign-in and note access are unavailable until the
          connection is restored.
        </p>
        <ApiErrorRecovery detail={connection.detail} onRetry={loadConnection} />
      </section>
    );
  } else if (connection.status === "disconnected") {
    content = (
      <>
        <DisconnectedView client={client} />
        <section aria-label="Connected layout preview">
          <p>
            <button
              type="button"
              onClick={() => setPreview((value) => !value)}
            >
              {preview
                ? "Hide preview"
                : "Preview the connected layout (sample data)"}
            </button>
          </p>
        </section>
        {preview && <ConnectedView preview />}
      </>
    );
  } else {
    content = <ConnectedView session={connection.session} />;
  }

  return (
    <RepositoryProvider
      client={client}
      active={connection.status === "connected" || preview}
      preview={preview}
      onDisconnected={handleDisconnected}
    >
      <AppShell
        connection={connection}
        activeScreen={activeScreen}
        settingsOpen={settingsOpen}
        onNavigate={handleNavigate}
        client={client}
        onDisconnected={handleDisconnected}
        // Recovery for a CSRF-rejected logout from the shell's Disconnect:
        // re-probe the session so a still-valid session can supply its
        // stored (possibly fresh) CSRF token; a gone session reconciles to
        // the disconnected view.
        onRecheckSession={loadConnection}
      >
        {content}
      </AppShell>
    </RepositoryProvider>
  );
}
