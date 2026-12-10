/**
 * Shared unsaved-edit exit guard (task 4.3 follow-up).
 *
 * The article editor can be unmounted by more than its "Back to articles"
 * action: shell navigation and repository selection also drop it. Every
 * user-initiated in-app exit path that can unmount an open editor consults
 * this same guard before acting, so unsaved edits are never abandoned
 * silently and an in-flight save can never be dropped through those
 * controls:
 *
 * - clean editor (no unsaved edits, no save in flight): exit proceeds
 *   without a prompt;
 * - dirty editor: the user confirms; cancel stays in the editor (same
 *   repository, same edits), confirm proceeds;
 * - save in flight: the dialog explains the save is running; even a
 *   confirm does not proceed, so the in-flight save is never abandoned.
 *
 * The guard is stateless: the editor registers a getter over its live
 * state with the app, and each exit path asks `confirmUnsavedExit` for a
 * decision. Session loss never consults the guard — the app reconciles to
 * the disconnected state and the editor unmounts, leaving no confirmation
 * loop or beforeunload trap behind an inaccessible editor.
 */

export interface UnsavedExitState {
  /** The editor holds edits that differ from the last confirmed values. */
  dirty: boolean;
  /** A save or rename request is in flight (task 4.7 added renames). */
  inFlight: boolean;
}

/** The exit state while no editor is mounted (or the editor is closed). */
export const CLEAN_EXIT_STATE: UnsavedExitState = {
  dirty: false,
  inFlight: false,
};

export const UNSAVED_EXIT_MESSAGE =
  "You have unsaved changes. Leaving now will discard them.";

export const IN_FLIGHT_EXIT_MESSAGE =
  "A save or rename is in progress. Please wait for it to finish before leaving.";

/**
 * Decide whether a user-initiated in-app exit may proceed. Returns true
 * when the exit may continue. The in-flight case always refuses, even
 * after a confirm, because a save in flight must not be silently
 * abandoned through navigation or repository switching.
 */
export function confirmUnsavedExit(state: UnsavedExitState): boolean {
  if (!state.dirty && !state.inFlight) return true;
  const message = state.inFlight
    ? IN_FLIGHT_EXIT_MESSAGE
    : UNSAVED_EXIT_MESSAGE;
  if (!window.confirm(message)) return false;
  return !state.inFlight;
}
