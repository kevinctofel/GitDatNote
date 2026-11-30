import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import type { ApiClient } from "../api";
import type { ErrorDetail, Repository } from "../../shared/types";
import type { SessionState, SessionUser } from "../types";
import { FIXTURE_REPOSITORIES } from "../fixtures";
import { getPreviewMarkdown } from "../preview-overrides";
import { ApiErrorRecovery } from "./ApiErrorRecovery";
import { MarkdownPreview } from "./MarkdownPreview";
import { RepositorySelector } from "./RepositorySelector";
import { isSessionLost } from "./use-disconnect";

type RepoListState =
  | { status: "loading" }
  | { status: "error"; detail: ErrorDetail }
  | { status: "ready"; repositories: Repository[] };

function toDetail(err: unknown): ErrorDetail {
  if (err instanceof ApiError) return err.detail;
  return {
    code: "INTERNAL_ERROR",
    message: "Something went wrong loading repositories.",
    retryable: true,
    status: 500,
  };
}

/**
 * The only avatar source the UI will render: an https URL on GitHub's own
 * avatar host. Anything else (protocol-relative, javascript:, other
 * origins) is omitted rather than displayed.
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

/**
 * Connected-identity block (task 3.6): the user's GitHub login (and name),
 * a safe avatar when one is supplied, and a "connected" status line.
 *
 * The Disconnect action does not live here — the shell's user area owns
 * it (AppShell), so it stays reachable on every screen (design §5.1).
 */
function ConnectedIdentity({ user }: { user: SessionUser }) {
  const avatar = safeAvatarUrl(user.avatarUrl);

  return (
    <div className="session-identity">
      {avatar !== null && (
        <img className="avatar" src={avatar} alt={`Avatar of ${user.login}`} />
      )}
      <div>
        <p className="identity-login">
          {user.name ? `${user.name} (${user.login})` : user.login}
        </p>
        <p className="identity-status">Connected to GitHub</p>
      </div>
    </div>
  );
}

interface ConnectedViewProps {
  client: ApiClient;
  /**
   * The current session (tasks 3.2/3.4). When present — and not in preview
   * mode — renders the connected user's identity. The Disconnect control
   * is owned by the shell's user area (AppShell), so it stays reachable on
   * every screen. Preview mode never receives a session.
   */
  session?: SessionState;
  /**
   * When true, this view renders sample data with an explicit preview
   * banner instead of fetching from the backend. It is used to
   * demonstrate the connected-state layout; it is never a live connection.
   */
  preview?: boolean;
  /**
   * Called exactly once when the connection is definitively gone: a
   * confirmed logout (204), or a definitive 401/404 from logout or
   * repository discovery. The parent transitions to the disconnected view.
   */
  onDisconnected?: () => void;
}

/**
 * Connected-state layout: the connected user's identity (task 3.6), a
 * repository selector, and a content area with explicit loading, empty,
 * and error states. The Disconnect action is owned by the shell's user
 * area (AppShell), so it stays reachable on every screen. The backend
 * content API exists (task 3.4); UI content display is a later foundation
 * task, so in non-preview mode the content area shows a labeled
 * placeholder. In preview mode the safe Markdown renderer is demonstrated
 * with sample content.
 *
 * Repository loading is guarded by a request-generation counter so that
 * stale responses (out-of-order retries, or a response that lands after
 * the component unmounts) cannot overwrite the current list state.
 */
export function ConnectedView({
  client,
  session,
  preview = false,
  onDisconnected,
}: ConnectedViewProps) {
  const [repos, setRepos] = useState<RepoListState>({ status: "loading" });
  const [selected, setSelected] = useState<Repository | null>(null);

  // Request-generation guard: each load increments the generation; a stale
  // completion (an older load, or a response after unmount) is dropped so
  // only the latest load wins.
  const generationRef = useRef(0);

  const loadRepos = useCallback(() => {
    const generation = ++generationRef.current;
    setRepos({ status: "loading" });
    if (preview) {
      // Labeled sample data only — never a live connection.
      setRepos({ status: "ready", repositories: FIXTURE_REPOSITORIES });
      return;
    }
    client
      .listRepositories()
      .then((repositories) => {
        if (generation !== generationRef.current) return;
        setRepos({ status: "ready", repositories });
      })
      .catch((err) => {
        if (generation !== generationRef.current) return;
        const detail = toDetail(err);
        // A definitive session-invalid response reconciles to the
        // disconnected state instead of showing a repository error.
        if (isSessionLost(detail)) {
          generationRef.current += 1; // drop any further stale responses
          onDisconnected?.();
          return;
        }
        setRepos({ status: "error", detail });
      });
  }, [client, preview, onDisconnected]);

  useEffect(() => {
    loadRepos();
    // Invalidate any in-flight load on unmount.
    return () => {
      generationRef.current += 1;
    };
  }, [loadRepos]);

  // Reconcile the selected repository against each refreshed list: clear it
  // if the repository disappeared, or refresh its details if its permissions
  // or metadata changed.
  useEffect(() => {
    if (repos.status !== "ready" || selected === null) return;
    const fresh = repos.repositories.find(
      (repository) =>
        repository.owner === selected.owner &&
        repository.name === selected.name,
    );
    if (fresh === undefined) {
      setSelected(null);
      return;
    }
    if (
      fresh.contentRoot !== selected.contentRoot ||
      fresh.canRead !== selected.canRead ||
      fresh.canWrite !== selected.canWrite ||
      fresh.private !== selected.private
    ) {
      setSelected(fresh);
    }
  }, [repos, selected]);

  return (
    <div className="connected">
      {preview && (
        <p role="status" className="preview-banner">
          <strong>Preview — sample data only.</strong> This is not a live
          GitHub connection.
        </p>
      )}

      {!preview && session?.connected && (
        <ConnectedIdentity user={session.user} />
      )}

      <RepositorySelector
        repositories={repos.status === "ready" ? repos.repositories : []}
        selected={selected}
        onSelect={setSelected}
      />

      <section aria-label="Repository content" className="content-area">
        {repos.status === "loading" && (
          <p role="status">Loading repositories…</p>
        )}

        {repos.status === "error" && (
          <ApiErrorRecovery detail={repos.detail} onRetry={loadRepos} />
        )}

        {repos.status === "ready" && repos.repositories.length === 0 && (
          <p>No repositories are available for your account.</p>
        )}

        {repos.status === "ready" && repos.repositories.length > 0 && (
          <>
            {selected === null && (
              <p>Select a repository to view its content.</p>
            )}
            {selected !== null && (
              <div>
                <h2>
                  {selected.owner}/{selected.name}
                </h2>
                <ul className="repo-meta">
                  <li>
                    Access:{" "}
                    {selected.canWrite
                      ? "read + write"
                      : selected.canRead
                        ? "read-only"
                        : "none"}
                  </li>
                  <li>Visibility: {selected.private ? "private" : "public"}</li>
                </ul>
                {preview ? (
                  <MarkdownPreview markdown={getPreviewMarkdown()} />
                ) : (
                  <p>
                    Repository content reading is not implemented yet — a later
                    foundation task.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
