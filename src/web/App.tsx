import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClient } from "./api";
import { PRIVILEGED_SCREENS, canNavigateTo } from "./types";
import type { ConnectionState, NavScreen } from "./types";
import type { NavTarget } from "./components/AppShell";
import { AppShell } from "./components/AppShell";
import { ApiErrorRecovery } from "./components/ApiErrorRecovery";
import { ArticleList } from "./components/ArticleList";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { ConnectedView } from "./components/ConnectedView";
import { DisconnectedView } from "./components/DisconnectedView";
import { ErrorView } from "./components/ErrorView";
import { HelpScreen, PlaceholderScreen } from "./components/Screens";
import { SettingsHub } from "./components/settings/SettingsHub";
import { RepositoryProvider } from "./repo-context";
import {
  clearOnboardingIntent,
  readOnboardingIntent,
} from "./onboarding-intent";
import {
  CLEAN_EXIT_STATE,
  confirmUnsavedExit,
  type UnsavedExitState,
} from "./unsaved-exit-guard";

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
  // Task 5.1: the four-step onboarding wizard is a full-screen takeover,
  // reached from the disconnected and no-repository entry points. It is
  // laid out in the main content area; leaving it returns to the shell.
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  // Shared unsaved-edit exit guard (task 4.3 follow-up). The open editor
  // registers a getter over its live unsaved state (unsaved edits / save
  // in flight); every user-initiated in-app exit that can unmount the
  // editor — shell navigation (below) and repository selection (in
  // RepositoryProvider) — consults the same guard before acting, so
  // unsaved work is never silently discarded and an in-flight save is
  // never abandoned through those controls. Clean while no editor is
  // mounted; session loss never consults the guard.
  const exitGuardRef = useRef<() => UnsavedExitState>(() => CLEAN_EXIT_STATE);
  const registerExitGuard = useCallback(
    (get: (() => UnsavedExitState) | null) => {
      exitGuardRef.current = get ?? (() => CLEAN_EXIT_STATE);
    },
    [],
  );
  const unsavedExitState = useCallback(() => exitGuardRef.current(), []);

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
        // The hub only unmounts the content screen when it OPENS; closing
        // it never touches an editor (the hub already replaced the
        // content). Opening while a dirty editor is open confirms first
        // via the shared unsaved-exit guard.
        if (!settingsOpen && !confirmUnsavedExit(unsavedExitState())) {
          return;
        }
        setSettingsOpen((open) => !open);
        return;
      }
      if (!canNavigateTo(target, connection)) return;
      // Changing the active screen unmounts Articles (and any open
      // editor): the shared guard decides first. Re-selecting the current
      // screen unmounts nothing and never prompts.
      if (target !== activeScreen) {
        if (!confirmUnsavedExit(unsavedExitState())) return;
      }
      setSettingsOpen(false);
      setActiveScreen(target);
    },
    [connection, activeScreen, settingsOpen, unsavedExitState],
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

  // Task 5.1: a short-lived onboarding intent (set when the wizard's Connect
  // button starts the OAuth navigation) lets us resume the wizard at
  // "Choose a repository" on return, using the server-confirmed session —
  // without reopening the wizard manually. The intent is consumed here; it
  // stores no credentials or proposed configuration.
  useEffect(() => {
    if (connection.status === "connected" && !onboardingOpen && readOnboardingIntent()) {
      clearOnboardingIntent();
      setActiveScreen(null);
      setOnboardingOpen(true);
    }
  }, [connection.status, onboardingOpen]);

  // Task 5.1: closing the wizard is a cancel — clear any pending onboarding
  // intent so it is not resumed on a later return.
  const closeOnboarding = useCallback(() => {
    clearOnboardingIntent();
    setOnboardingOpen(false);
  }, []);

  // Task 5.2 (returning user): the wizard's "Continue to the dashboard" —
  // a dedicated continuation, separate from the cancel (closeOnboarding).
  // It revalidates the connected session, clears the pending intent,
  // closes the wizard, and activates the real Articles screen through the
  // existing guarded navigation path (handleNavigate: the session gate
  // plus the unsaved-editor exit guard). The shared repository context
  // (owned by the provider that wraps both the wizard and the shell)
  // retains the selected repository, so Articles loads under it.
  const continueToDashboard = useCallback(() => {
    // Session revalidation: only a connected session can reach the
    // Articles dashboard (handleNavigate's canNavigateTo gate enforces
    // the same rule).
    if (connection.status !== "connected") return;
    clearOnboardingIntent();
    setOnboardingOpen(false);
    handleNavigate("articles");
  }, [connection.status, handleNavigate]);

  // Task 5.3 (onboarding completion): the wizard's summary-step
  // continuation — a dedicated guarded path, distinct from the cancel
  // (closeOnboarding) and the returning-user skip (continueToDashboard).
  // It revalidates the connected session, clears the pending intent,
  // closes the wizard, and activates the real Articles screen through the
  // existing guarded navigation path (handleNavigate: the session gate
  // plus the unsaved-editor exit guard). The shared repository context
  // (owned by the provider that wraps both the wizard and the shell)
  // retains the selected repository, so Articles loads under it. Like the
  // skip, it performs no site-configuration persistence: no persistence
  // endpoint exists (a future backend/API dependency), so completion
  // claims nothing is saved.
  const completeOnboarding = useCallback(() => {
    if (connection.status !== "connected") return;
    clearOnboardingIntent();
    setOnboardingOpen(false);
    handleNavigate("articles");
  }, [connection.status, handleNavigate]);

  // Backend auth failures redirect the browser to
  // `/error?reason=<safe-code>`; render that path with fixed, safe copy
  // (never raw query values). Deliberately NOT the application shell — a
  // labeled error state with a path back to the app.
  const [location] = useState(() => window.location);
  if (location.pathname === "/error") {
    // A failed authorization can be retried by starting a fresh sign-in,
    // except when sign-in itself is not configured (retrying would only
    // fail again). The reason is read solely to decide whether retry
    // applies; the raw value is never rendered (ErrorView maps it to fixed,
    // safe copy).
    const errorReason = new URLSearchParams(location.search).get("reason");
    const canRetry = errorReason !== "auth_unconfigured";
    return (
      <div className="app">
        <header className="app-header">
          <span className="app-title">GitDatNote</span>
        </header>
        <main>
          <ErrorView
            search={location.search}
            retry={canRetry ? () => client.connectGithub() : undefined}
          />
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
        <ArticleList
          client={client}
          session={connection.session}
          registerExitGuard={registerExitGuard}
        />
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
        <DisconnectedView
          client={client}
          onOpenSetup={() => setOnboardingOpen(true)}
        />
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
    content = (
      <ConnectedView
        session={connection.session}
        onOpenSetup={() => setOnboardingOpen(true)}
      />
    );
  }

  return (
    <RepositoryProvider
      client={client}
      active={connection.status === "connected" || preview}
      preview={preview}
      onDisconnected={handleDisconnected}
      // Task 4.3 follow-up: repository selection consults the same shared
      // unsaved-exit guard as shell navigation (a repository switch
      // unmounts the open editor).
      exitGuard={unsavedExitState}
    >
      {onboardingOpen ? (
        // Task 5.1: the onboarding wizard is a full-screen takeover (no app
        // sidebar behind it); leaving it returns to the shell.
        <OnboardingWizard
          client={client}
          connection={connection}
          onClose={closeOnboarding}
          onSkipToDashboard={continueToDashboard}
          onComplete={completeOnboarding}
        />
      ) : (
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
      )}
    </RepositoryProvider>
  );
}
