import type { ErrorDetail } from "../shared/types";

/**
 * The web layer's session state (foundation tasks 3.2/3.4/3.6).
 *
 * Mirrors the `GET /api/session` response: `connected` plus, when
 * connected, the user identity and (task 3.4) the session-specific CSRF
 * token that `ApiClient.disconnectGithub` sends in the `X-CSRF-Token`
 * header.
 *
 * A connected session may lack a usable `csrfToken` (an older server, or a
 * 2xx body that passed shape validation without it). Such a session is
 * still valid for reading: the UI renders the connected state but does not
 * offer a disconnect, because the client refuses to issue an unprotected
 * logout request.
 */
export interface SessionUser {
  login: string;
  name?: string | null;
  avatarUrl?: string;
}

export type SessionState =
  | { connected: true; user: SessionUser; csrfToken?: string }
  | { connected: false; user?: null };

/**
 * App-level connection state machine.
 *
 * - `loading` — the initial session probe is in flight.
 * - `disconnected` — no valid session (never signed in, or signed out).
 * - `connected` — a valid session with the connected user's identity.
 * - `error` — the session check failed for a reason other than "simply not
 *   connected" (server error, unreachable, or malformed response).
 */
export type ConnectionState =
  | { status: "loading" }
  | { status: "connected"; session: SessionState }
  | { status: "disconnected" }
  | { status: "error"; detail: ErrorDetail };

/**
 * Content screens reachable from the application shell's navigation
 * (design task 2.1). The settings hub is not a screen: its entry is part
 * of the shell's secondary navigation and it renders in place of the
 * active screen (task 1.4).
 */
export type NavScreen = "articles" | "drafts" | "published" | "sites" | "help";

/**
 * Privileged screens (design task 2.3, §5.1 "Not connected"): content
 * screens that require a live connected session. While the session is
 * loading, disconnected, or in error, the shell must not expose these
 * screens as reachable — only Help, the Settings entry, and the Connect
 * GitHub action remain.
 */
export const PRIVILEGED_SCREENS: ReadonlySet<NavScreen> = new Set<NavScreen>([
  "articles",
  "drafts",
  "published",
  "sites",
]);

/**
 * Navigation gate (task 2.3): a content screen is reachable only with a
 * live connected session; Help and the Settings entry are always
 * reachable.
 */
export function canNavigateTo(
  screen: NavScreen | "settings",
  connection: ConnectionState,
): boolean {
  return (
    connection.status === "connected" ||
    screen === "settings" ||
    !PRIVILEGED_SCREENS.has(screen)
  );
}
