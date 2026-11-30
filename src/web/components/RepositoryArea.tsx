import { useRepository } from "../repo-context";
import { RepositorySelector } from "./RepositorySelector";

/**
 * Shell repository area (task 2.2, design §5.1): the single repository
 * selector for the shell chrome — top of the sidebar on desktop, inside
 * the navigation drawer on tablet and mobile. It renders honest idle,
 * loading, error (with retry), and empty states; it never fetches on its
 * own — the shared repository context (repo-context.tsx) performs the one
 * request, so the shell and the connected view always agree.
 */
export function RepositoryArea({
  variant = "sidebar",
}: {
  variant?: "sidebar" | "drawer";
}) {
  const { status, repositories, selected, selectRepository, retry } =
    useRepository();
  const selectorId =
    variant === "drawer"
      ? "repository-select-drawer"
      : "repository-select-sidebar";

  if (status === "idle") {
    return <p className="repo-area-idle">Repositories appear after you connect.</p>;
  }

  if (status === "loading") {
    return (
      <p role="status" className="repo-area-loading">
        Loading repositories…
      </p>
    );
  }

  if (status === "error") {
    return (
      <div className="repo-area-error" role="alert">
        <p>Repositories are unavailable right now.</p>
        <button type="button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }

  if (repositories.length === 0) {
    return (
      <p className="repo-area-empty">
        No repositories are available for your account.
      </p>
    );
  }

  return (
    <div className="repo-area">
      <RepositorySelector
        id={selectorId}
        repositories={repositories}
        selected={selected}
        onSelect={selectRepository}
      />
    </div>
  );
}

/**
 * The selected-repository header label (task 2.2, design §5.1): the
 * selected owner/name with a visible read-only badge, or an honest state
 * label when no selection exists yet (not connected, loading, unavailable,
 * no repositories, or "Select a repository"). Rendered in the mobile
 * topbar, the per-screen header (every active screen), and the Settings
 * header, across all layouts.
 */
export function SelectedRepositoryLabel() {
  const { status, repositories, selected } = useRepository();

  let text: string;
  let isReadOnly = false;
  if (status === "idle") {
    text = "Not connected";
  } else if (status === "loading") {
    text = "Loading repositories…";
  } else if (status === "error") {
    text = "Repositories unavailable";
  } else if (repositories.length === 0) {
    text = "No repositories available";
  } else if (selected === null) {
    text = "Select a repository";
  } else {
    text = `${selected.owner}/${selected.name}`;
    isReadOnly = !selected.canWrite;
  }

  return (
    <span className="selected-repo">
      {text}
      {isReadOnly && <span className="selected-repo-readonly">read-only</span>}
    </span>
  );
}
