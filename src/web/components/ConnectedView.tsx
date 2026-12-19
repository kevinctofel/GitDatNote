import type { SessionState, SessionUser } from "../types";
import { getPreviewMarkdown } from "../preview-overrides";
import { useRepository } from "../repo-context";
import { ApiErrorRecovery } from "./ApiErrorRecovery";
import { MarkdownPreview } from "./MarkdownPreview";
import { SelectedRepositoryLabel } from "./RepositoryArea";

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
   * Repository data in preview mode comes from the shared repository
   * context, which serves the labeled fixtures (no network request).
   */
  preview?: boolean;
  /**
   * Task 5.1: optional callback that opens the four-step site-setup wizard,
   * offered in the no-repository state. Omitted by preview usage, so the
   * demo banner is unaffected.
   */
  onOpenSetup?: () => void;
}

/**
 * Connected-state layout (task 2.2 reconciliation): the connected user's
 * identity, a header label naming the selected repository (or an honest
 * pre-selection state), and a content area with explicit loading, empty,
 * and error states.
 *
 * Repository loading, selection, and permission state come from the single
 * shared repository context (repo-context.tsx) rather than a private fetch
 * here. The shell's sidebar/drawer selector is the one repository control;
 * this view's header shows the same selection as a label, so the shell and
 * the connected view always show the same repository and permissions, and
 * the list is fetched exactly once per connection. A definitive
 * session-invalid repository response is reconciled to the disconnected
 * view by the provider (which owns the request), and stale-response
 * guarding lives there as well.
 */
export function ConnectedView({
  session,
  preview = false,
  onOpenSetup,
}: ConnectedViewProps) {
  const { status, repositories, detail, selected, retry } = useRepository();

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

      <header className="screen-header">
        <SelectedRepositoryLabel />
      </header>

      <section aria-label="Repository content" className="content-area">
        {status === "loading" && (
          <p role="status">Loading repositories…</p>
        )}

        {status === "error" && detail !== null && (
          <ApiErrorRecovery detail={detail} onRetry={retry} />
        )}

        {status === "ready" && repositories.length === 0 && (
          <>
            <p>No repositories are available for your account.</p>
            {/* Task 5.2: the empty-list recovery entry — the wizard explains
                the possible missing GitHub App installation and offers a
                retry against the real list. */}
            {onOpenSetup && (
              <p className="connect-setup-hint">
                <button type="button" onClick={onOpenSetup}>
                  Set up your site
                </button>
              </p>
            )}
          </>
        )}

        {status === "ready" && repositories.length > 0 && (
          <>
            {selected === null && (
              <>
                <p>Select a repository to view its content.</p>
                {/* Task 5.1: reach the four-step site setup from the
                    no-repository state; the shell's selector remains the
                    primary repository control. */}
                {onOpenSetup && (
                  <p className="connect-setup-hint">
                    <button type="button" onClick={onOpenSetup}>
                      Set up your site
                    </button>
                  </p>
                )}
              </>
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
                {/* The site setup stays reachable for an already-selected
                    (saved) repository: the wizard shows the server's saved
                    content root and offers a guarded edit. */}
                {onOpenSetup && (
                  <p className="connect-setup-hint">
                    <button type="button" onClick={onOpenSetup}>
                      Set up your site
                    </button>
                  </p>
                )}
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
