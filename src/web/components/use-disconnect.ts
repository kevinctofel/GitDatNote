import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "../api";
import type { ApiClient } from "../api";
import type { ErrorDetail } from "../../shared/types";
import type { SessionState } from "../types";

/**
 * A definitive session-invalid outcome: the server confirmed the logout
 * (handled separately) or definitively reported the session as gone.
 *
 * The shared error code is preferred over the HTTP status alone:
 * `UNAUTHORIZED` is the session-gone code, and a bare 404 likewise means
 * the endpoint no longer knows this session. A 403 `CSRF_INVALID` is
 * NOT a session loss — the centralized CSRF boundary rejects the request
 * without deleting the session — so it must not reconcile to the
 * disconnected state.
 */
export function isSessionLost(detail: ErrorDetail): boolean {
  if (detail.code === "UNAUTHORIZED") return true;
  return detail.status === 401 || detail.status === 404;
}

/**
 * Shared, CSRF-protected disconnect flow (foundation task 3.6).
 *
 * The shell's user area owns the Disconnect control (design §5.1), so the
 * flow lives here rather than in the connected view — the action stays
 * reachable on every screen, and there is exactly one such flow per app.
 *
 * It guards the logout request (one in flight at a time), renders safe
 * pending/failure feedback, re-probes the session after a CSRF_INVALID
 * rejection, and reconciles to the disconnected state when the session is
 * definitively lost. When no usable token is present it never offers an
 * unprotected logout.
 *
 * Every fresh session outcome (initial load, recheck, retry, or confirmed
 * session loss) resets pending/failure state — the same reset the connected
 * view used to get for free by remounting, which the shell does not do.
 */
export type DisconnectState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "failed"; detail: ErrorDetail | null };

export function useDisconnect({
  client,
  session,
  onDisconnected,
  onRecheckSession,
}: {
  client: ApiClient;
  session: SessionState | null;
  onDisconnected: () => void;
  onRecheckSession: () => void;
}) {
  const [state, setState] = useState<DisconnectState>({ status: "idle" });
  // Only one logout request in flight at a time: rapid double-clicks must
  // not issue duplicate requests.
  const inFlightRef = useRef(false);

  // The shell stays mounted across probes, so any new session outcome
  // clears stale pending/failure state (including after a recheck that
  // confirms the session is still valid).
  useEffect(() => {
    setState({ status: "idle" });
  }, [session]);

  const canDisconnect = Boolean(session?.connected && session.csrfToken);

  const disconnect = useCallback(async () => {
    if (inFlightRef.current) return;
    const token = session?.connected ? session.csrfToken : undefined;
    if (!token) return; // Never issue an unprotected logout.
    inFlightRef.current = true;
    setState({ status: "pending" });
    try {
      await client.disconnectGithub(token);
      onDisconnected();
      setState({ status: "idle" });
    } catch (error) {
      if (error instanceof ApiError && isSessionLost(error.detail)) {
        // The definitive session check confirmed the session is gone:
        // reconcile to the disconnected state without exposing the code.
        onDisconnected();
        setState({ status: "idle" });
        return;
      }
      setState({
        status: "failed",
        detail: error instanceof ApiError ? error.detail : null,
      });
    } finally {
      inFlightRef.current = false;
    }
  }, [client, session, onDisconnected]);

  const recheckSession = useCallback(() => {
    setState({ status: "idle" });
    onRecheckSession();
  }, [onRecheckSession]);

  return { state, canDisconnect, disconnect, recheckSession };
}
