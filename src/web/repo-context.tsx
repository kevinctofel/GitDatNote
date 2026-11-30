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

export type RepositoryListStatus = "idle" | "loading" | "error" | "ready";

export interface RepositoryContextValue {
  status: RepositoryListStatus;
  repositories: Repository[];
  detail: ErrorDetail | null;
  selected: Repository | null;
  /**
   * Write permission for the selected repository, derived solely from the
   * server-provided `canWrite` on the selected repository. Every other
   * state — unselected, loading, error, idle, or a read-only selection —
   * yields `false`; there is no other path to write permission.
   */
  canWrite: boolean;
  /**
   * Human-readable reason writing is denied while canWrite is false
   * (not connected, loading, unavailable, no selection, read-only
   * selection). Null only when canWrite is true. Future write affordances
   * must be disabled with this reason shown.
   */
  writeDeniedReason: string | null;
  /** Select a repository by identity (owner + name). */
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
  children,
}: RepositoryProviderProps) {
  const [status, setStatus] = useState<RepositoryListStatus>("idle");
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [detail, setDetail] = useState<ErrorDetail | null>(null);
  const [selected, setSelected] = useState<Repository | null>(null);
  const generationRef = useRef(0);
  const onDisconnectedRef = useRef(onDisconnected);
  onDisconnectedRef.current = onDisconnected;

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

  const selectRepository = useCallback((repository: Repository) => {
    setSelected(repository);
  }, []);

  const retry = useCallback(() => {
    if (active) {
      load();
    }
  }, [active, load]);

  // Write permission derives from the selected repository's
  // server-provided canWrite value, and only while the list is ready.
  // Loading, error, idle, unselected, and read-only states all deny
  // writes, each with a textual reason.
  let writeDeniedReason: string | null = null;
  if (status !== "ready") {
    writeDeniedReason =
      status === "error"
        ? "Repositories are unavailable right now."
        : status === "loading"
          ? "Repositories are still loading."
          : "You are not connected to GitHub.";
  } else if (selected === null) {
    writeDeniedReason = "No repository is selected yet.";
  } else if (!selected.canWrite) {
    writeDeniedReason = `This repository is read-only (canWrite is false).`;
  }

  const value = useMemo<RepositoryContextValue>(
    () => ({
      status,
      repositories,
      detail,
      selected,
      canWrite: status === "ready" && selected !== null && selected.canWrite,
      writeDeniedReason,
      selectRepository,
      retry,
    }),
    [
      status,
      repositories,
      detail,
      selected,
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
