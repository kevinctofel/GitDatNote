import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiError } from "./api";
import type { ApiClient } from "./api";
import type { ErrorDetail, Repository } from "../shared/types";
import { FIXTURE_REPOSITORIES } from "./fixtures";
import { isSessionLost } from "./components/use-disconnect";
import {
  confirmUnsavedExit,
  type UnsavedExitState,
} from "./unsaved-exit-guard";

export type RepositoryListStatus = "idle" | "loading" | "error" | "ready";

export interface RepositoryContextValue {
  status: RepositoryListStatus;
  repositories: Repository[];
  detail: ErrorDetail | null;
  selected: Repository | null;
  /**
   * Write permission for the selected repository, derived solely from the
   * server-provided `canWrite` on the selected repository. Every other
   * state — inactive, preview, unselected, loading, error, idle, or a
   * read-only selection — yields `false`; there is no other path to write
   * permission.
   * Preview always denies: its fixtures are sample data, never a live
   * connection, even when a selected fixture reports canWrite: true.
   */
  canWrite: boolean;
  /**
   * Human-readable reason writing is denied while canWrite is false
   * (inactive, preview, not connected, loading, unavailable, no selection,
   * read-only selection). Null only when canWrite is true. Future write
   * affordances must be disabled with this reason shown.
   */
  writeDeniedReason: string | null;
  /**
   * Select a repository by identity (owner + name). Only repositories
   * present in the current loaded list can be selected, and the stored
   * selection is always the object from that list — never a
   * caller-supplied copy — so permission derives from server-provided
   * data. A no-op unless the provider is active and the list is ready:
   * retained list entries during loading or error are never selectable.
   */
  selectRepository: (repository: Repository) => void;
  /** Re-fetch the repository list (error recovery). */
  retry: () => void;
}

interface RepositoryProviderProps {
  client: ApiClient;
  /** Whether repository data is in play (connected, or labeled preview). */
  active: boolean;
  /** Preview mode: labeled sample data only, never a live connection. */
  preview: boolean;
  /** Called once when a repository request confirms session loss. */
  onDisconnected?: () => void;
  /**
   * Task 4.3 follow-up: the app's shared unsaved-exit state (the open
   * editor's live unsaved edits / save-in-flight state). Consulted by
   * `selectRepository` before switching away from the editor's repository,
   * because a repository switch unmounts the open editor. Clean while no
   * editor is mounted; session loss never consults it.
   */
  exitGuard?: () => UnsavedExitState;
  children: ReactNode;
}

const RepositoryContext = createContext<RepositoryContextValue | null>(null);

function sameRepository(a: Repository, b: Repository): boolean {
  return a.owner === b.owner && a.name === b.name;
}

function toDetail(error: unknown): ErrorDetail {
  if (error instanceof ApiError) {
    return error.detail;
  }
  return {
    code: "INTERNAL_ERROR",
    message: "Something went wrong loading repositories.",
    retryable: true,
    status: 500,
  };
}

/**
 * Reconcile the current selection against a refreshed repository list:
 * keep it when the same owner/name is still present (adopting any changed
 * server-provided permissions), and clear it when the repository is no
 * longer in the list.
 */
function reconcileSelection(
  selected: Repository | null,
  repositories: Repository[],
): Repository | null {
  if (selected === null) return null;
  return repositories.find((repo) => sameRepository(repo, selected)) ?? null;
}

/**
 * The shell's single authoritative repository state (design §5.1): the
 * loaded list, the one selected repository, and the write permission derived
 * from that selection's server-provided `canWrite`. The shell chrome, the
 * connected view, and later screens all read this — so navigation can never
 * display different repositories, and the list is fetched once per
 * connection, not per screen.
 */
export function RepositoryProvider({
  client,
  active,
  preview,
  onDisconnected,
  exitGuard,
  children,
}: RepositoryProviderProps) {
  const [status, setStatus] = useState<RepositoryListStatus>("idle");
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [detail, setDetail] = useState<ErrorDetail | null>(null);
  const [selected, setSelected] = useState<Repository | null>(null);
  const generationRef = useRef(0);
  const onDisconnectedRef = useRef(onDisconnected);
  onDisconnectedRef.current = onDisconnected;
  // Task 4.3 follow-up: live reference to the app's shared unsaved-exit
  // guard so selectRepository keeps a stable identity across renders and
  // always consults the current guard (clean while no editor is mounted).
  const exitGuardRef = useRef(exitGuard);
  exitGuardRef.current = exitGuard;

  const reset = useCallback(() => {
    // Bump the generation so any in-flight response is dropped as stale.
    generationRef.current += 1;
    setStatus("idle");
    setRepositories([]);
    setDetail(null);
    setSelected(null);
  }, []);

  const load = useCallback(() => {
    generationRef.current += 1;
    const generation = generationRef.current;
    if (preview) {
      // Labeled sample data only: no live request, no live repository.
      setRepositories(FIXTURE_REPOSITORIES);
      setDetail(null);
      setStatus("ready");
      setSelected((current) => reconcileSelection(current, FIXTURE_REPOSITORIES));
      return;
    }
    setStatus("loading");
    setDetail(null);
    client
      .listRepositories()
      .then((repos) => {
        if (generationRef.current !== generation) return; // stale response
        setRepositories(repos);
        setStatus("ready");
        // Reconcile the selection against the refreshed list: adopt changed
        // permissions, clear a selection that is no longer in the list.
        setSelected((current) => reconcileSelection(current, repos));
      })
      .catch((error: unknown) => {
        if (generationRef.current !== generation) return; // stale response
        const resolved = toDetail(error);
        if (isSessionLost(resolved)) {
          // The session is definitively gone: reconcile to the disconnected
          // state without exposing the error code, and let the parent switch
          // views.
          reset();
          onDisconnectedRef.current?.();
          return;
        }
        setStatus("error");
        setDetail(resolved);
      });
  }, [client, preview, reset]);

  // Load when (re)activated; clear everything when deactivated (logout,
  // navigation to the disconnected shell) so no repository state survives
  // the connection that produced it.
  useEffect(() => {
    if (active) {
      load();
    } else {
      reset();
    }
  }, [active, load, reset]);

  const selectRepository = useCallback(
    (repository: Repository) => {
      // Only a repository present in the current loaded list can be
      // selected, and only while the provider is active and the list is
      // ready — retained list entries during loading or error are never
      // selectable. The selection always stores the object from that
      // list, never the caller-supplied copy, so the write permission
      // derives from server-provided data, not from a caller.
      if (!active || status !== "ready") return;
      const match = repositories.find((repo) =>
        sameRepository(repo, repository),
      );
      if (match !== undefined) {
        // Shared unsaved-edit exit guard (task 4.3 follow-up): switching to
        // a DIFFERENT repository unmounts the open editor (the list reset
        // closes it), so the same guard shell navigation and Back use
        // decides first. Cancel keeps the current repository, editor, and
        // edits; an in-flight save is never abandoned even on confirm.
        // Re-selecting the current repository unmounts nothing and never
        // prompts; no current selection means no open editor.
        const guard = exitGuardRef.current;
        if (
          selected !== null &&
          !sameRepository(selected, match) &&
          guard !== undefined &&
          !confirmUnsavedExit(guard())
        ) {
          return;
        }
        setSelected(match);
      }
    },
    [active, status, repositories, selected],
  );

  const retry = useCallback(() => {
    if (active) {
      load();
    }
  }, [active, load]);

  // Write permission derives from the selected repository's
  // server-provided canWrite value, and only while the provider is active
  // and the list is ready. Inactive, preview, loading, error, idle,
  // unselected, and read-only states all deny writes, each with a textual
  // reason.
  let writeDeniedReason: string | null = null;
  if (!active) {
    // Inactive: no connection. Deny immediately with a reason — the reset
    // effect that clears retained state runs after this render.
    writeDeniedReason = "You are not connected to GitHub.";
  } else if (preview) {
    // Preview shows sample data only: writes are never available, even
    // for a selected fixture that reports canWrite: true.
    writeDeniedReason =
      "Preview mode shows sample data; writing is not available.";
  } else if (status !== "ready") {
    writeDeniedReason =
      status === "error"
        ? "Repositories are unavailable right now."
        : status === "loading"
          ? "Repositories are still loading."
          : "You are not connected to GitHub.";
  } else if (selected === null) {
    writeDeniedReason = "No repository is selected yet.";
  } else if (!selected.canWrite) {
    // Task 3.4: the user-facing read-only reason. The permission decision
    // above (server-provided canWrite) is unchanged — this is display
    // text only.
    writeDeniedReason = "This repository is read-only for you.";
  }

  const value = useMemo<RepositoryContextValue>(
    () => ({
      status,
      repositories,
      detail,
      selected,
      canWrite:
        active &&
        !preview &&
        status === "ready" &&
        selected !== null &&
        selected.canWrite,
      writeDeniedReason,
      selectRepository,
      retry,
    }),
    [
      active,
      status,
      repositories,
      detail,
      selected,
      preview,
      writeDeniedReason,
      selectRepository,
      retry,
    ],
  );

  return (
    <RepositoryContext.Provider value={value}>
      {children}
    </RepositoryContext.Provider>
  );
}

/**
 * Read the shell's authoritative repository state. Must be used inside a
 * `RepositoryProvider` (the App mounts one around the whole shell).
 */
// The hook co-locates with its provider (single context module).
// eslint-disable-next-line react-refresh/only-export-components
export function useRepository(): RepositoryContextValue {
  const context = useContext(RepositoryContext);
  if (context === null) {
    throw new Error("useRepository must be used within a RepositoryProvider");
  }
  return context;
}
