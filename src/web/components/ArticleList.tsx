import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiClient, ApiError } from "../api";
import {
  ARTICLE_STATUS_LABEL,
  formatArticleDate,
  InvalidFrontMatterError,
  parseArticleRow,
  sortArticleRows,
  type ArticleRow,
  type ArticleSortOrder,
} from "../articles";
import { useRepository } from "../repo-context";
import type { ErrorDetail } from "../../shared/types";
import { SelectedRepositoryLabel } from "./RepositoryArea";

/**
 * Articles screen (task 3.1, design §5.2, spec "Article list").
 *
 * Lists the immediate Markdown children of the selected repository's
 * configured content root, one semantic row per article: a small article
 * icon, the front-matter title, an optional description or safe plain-text
 * excerpt, a textual Draft/Published badge, and the front-matter Article
 * date (nothing fabricated). A sort control defaults to newest date.
 *
 * Scope honesty (3.1): the per-row ⋯ affordance exists as structure only,
 * presented as clearly unavailable until its actions land in a later task
 * (3.3), with an accessible explanation — no wired Edit (3.2/3.3), no
 * delete, no New Article/search/filter controls (those land in 3.2–3.4).
 * The list is bound to the repository selected by the shared
 * RepositoryProvider: no content requests while repositories are loading
 * or unselected, and a repository switch (or session loss) invalidates any
 * in-flight response so stale rows are never rendered. Ready/error state
 * is tagged with the repository identity that produced it and gated
 * synchronously against the current selection, so old rows and old errors
 * can never appear under a different repository's label — not even in the
 * single render between a selection change and the invalidating load.
 *
 * Any failed read or invalid front matter surfaces as an honest list-level
 * error — never a partial list presented as complete (spec: "no partial
 * list is presented as complete").
 */
interface ArticleListProps {
  client: ApiClient;
}

/**
 * List state for the selected repository. Settled states (ready/error)
 * carry the `repoKey` (owner/name) of the repository that produced them,
 * so a render can be gated synchronously against the current selection.
 */
type ListState =
  | { kind: "loading" }
  | { kind: "error"; detail: ErrorDetail; repoKey: string }
  | { kind: "ready"; rows: ArticleRow[]; repoKey: string };

function detailFromError(err: unknown): ErrorDetail {
  if (err instanceof ApiError) return err.detail;
  // Local parse failures (invalid front matter) are safe to describe:
  // the error names only the file path and a fixed parser reason, never
  // file content. They are not retryable — retrying cannot fix content.
  if (err instanceof InvalidFrontMatterError) {
    return {
      code: "INTERNAL_ERROR",
      message: err.message,
      retryable: false,
      status: 422,
    };
  }
  // Anything else is surfaced generically: the raw message can quote file
  // content, so it is never displayed verbatim.
  return {
    code: "INTERNAL_ERROR",
    message:
      "One or more articles could not be read or parsed. The list is not shown in a partial state.",
    retryable: true,
    status: 500,
  };
}

/**
 * Per-row ⋯ affordance (design §5.2 row structure, scope-honest 3.1).
 *
 * The row retains its intended structure — a ⋯ button in the row's action
 * slot — but the affordance is clearly unavailable until its actions land
 * in a later task (3.3): the button is disabled (no menu can open, no dead
 * items are offered), and an accessible explanation says why.
 */
function ArticleRowMenu({ title }: { title: string }) {
  const noteId = useId();
  return (
    <div className="article-row-menu">
      <button
        type="button"
        className="article-menu-toggle"
        aria-label={`More options for ${title} — unavailable`}
        aria-describedby={noteId}
        disabled
      >
        <span aria-hidden="true">⋯</span>
      </button>
      <span id={noteId} className="sr-only article-menu-note">
        Article actions are not available yet. They arrive in a later
        update.
      </span>
    </div>
  );
}

function ArticleRowView({ row }: { row: ArticleRow }) {
  const subtitle = row.description ?? (row.excerpt === "" ? null : row.excerpt);
  return (
    <li className="article-row">
      <span className="article-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" focusable="false">
          <rect x="3.25" y="1.75" width="9.5" height="12.5" rx="1" />
          <path d="M5.5 5h5M5.5 8h5M5.5 11h3" />
        </svg>
      </span>
      <div className="article-main">
        <p className="article-title">{row.title}</p>
        {subtitle !== null && <p className="article-desc">{subtitle}</p>}
        <p className="article-meta">
          <span className={`article-badge article-badge-${row.status}`}>
            {ARTICLE_STATUS_LABEL[row.status]}
          </span>
          <span className="article-date">
            {row.date !== null ? formatArticleDate(row.date) : "No date"}
          </span>
        </p>
      </div>
      <ArticleRowMenu title={row.title} />
    </li>
  );
}

export function ArticleList({ client }: ArticleListProps) {
  // The Articles screen renders only when a live connected session exists
  // (App's render gate), so by the time this component is mounted the
  // repositories have either loaded or will; no selection simply means the
  // shared provider has not settled on a repository yet.
  const { status: repositoryStatus, selected } = useRepository();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [sortOrder, setSortOrder] = useState<ArticleSortOrder>("newest");
  const requestIdRef = useRef(0);

  const load = useCallback(() => {
    if (selected === null) return;
    const repoKey = `${selected.owner}/${selected.name}`;
    const requestId = ++requestIdRef.current;
    setState({ kind: "loading" });
    void (async () => {
      try {
        // List the configured content root, then read each immediate
        // Markdown file child by its content-root-relative name.
        const listing = await client.readContent(selected.owner, selected.name, "");
        if (listing.type !== "directory") {
          throw new ApiError({
            code: "INTERNAL_ERROR",
            message: "The repository content root is not a directory.",
            retryable: false,
            status: 500,
          });
        }
        const mdFiles = listing.children.filter(
          (child) => child.type === "file" && /\.md$/i.test(child.name),
        );
        const files = await Promise.all(
          mdFiles.map((child) =>
            client.readContent(selected.owner, selected.name, child.name),
          ),
        );
        const rows = files.map((file, index) => {
          if (file.type !== "file") {
            throw new Error("content root child was not a file");
          }
          return parseArticleRow(mdFiles[index].name, file.content);
        });
        if (requestId !== requestIdRef.current) return; // repository switched
        setState({ kind: "ready", rows, repoKey });
      } catch (err) {
        if (requestId !== requestIdRef.current) return; // repository switched
        setState({ kind: "error", detail: detailFromError(err), repoKey });
      }
    })();
  }, [client, selected]);

  useEffect(() => {
    if (repositoryStatus !== "ready" || selected === null) {
      // Not connected / no selection: no content requests, no rows.
      requestIdRef.current += 1; // invalidate any in-flight load
      setState({ kind: "loading" });
      return;
    }
    load();
  }, [repositoryStatus, selected, load]);

  const sortedRows = useMemo(
    () => (state.kind === "ready" ? sortArticleRows(state.rows, sortOrder) : []),
    [state, sortOrder],
  );

  // Ready/error state is tagged with the repository identity that produced
  // it. When the selection has moved on — including in the single render
  // that happens before the invalidating load effect above has run — the
  // stored state is stale: it must be presented as loading, never rendered
  // under the new repository's label.
  const selectionKey =
    selected !== null ? `${selected.owner}/${selected.name}` : null;
  const stateStale =
    selectionKey !== null &&
    state.kind !== "loading" &&
    state.repoKey !== selectionKey;

  return (
    <section className="screen" aria-labelledby="screen-articles-heading">
      <div className="screen-header">
        <h1 id="screen-articles-heading">Articles</h1>
        <SelectedRepositoryLabel />
      </div>

      {repositoryStatus === "loading" && (
        <p role="status">Loading repositories…</p>
      )}

      {repositoryStatus === "ready" && selected === null && (
        <p>Select a repository to view its articles.</p>
      )}

      {repositoryStatus === "error" && (
        <p>Repositories are unavailable right now — see the connection status above.</p>
      )}

      {(repositoryStatus === "ready" && selected !== null) && (
        <>
          {(state.kind === "loading" || stateStale) && (
            <>
              <p role="status" className="sr-only">
                Loading articles…
              </p>
              <ul className="article-list article-list-skeleton" aria-hidden="true">
                {Array.from({ length: 3 }, (_, index) => (
                  <li key={index} className="article-row article-row-skeleton">
                    <span className="article-skeleton-icon" />
                    <div className="article-skeleton-text">
                      <span className="article-skeleton-line article-skeleton-line-title" />
                      <span className="article-skeleton-line article-skeleton-line-desc" />
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}

          {state.kind === "error" && !stateStale && (
            <div role="alert" className="article-error">
              <h2>Could not load articles</h2>
              <p>{state.detail.message}</p>
              {state.detail.retryable && (
                <button type="button" onClick={load}>
                  Try again
                </button>
              )}
            </div>
          )}

          {state.kind === "ready" && !stateStale && sortedRows.length === 0 && (
            <p className="article-empty">
              No articles were found in {selected.owner}/{selected.name}.
            </p>
          )}

          {state.kind === "ready" && !stateStale && sortedRows.length > 0 && (
            <>
              <label className="article-sort">
                Sort by
                <select
                  value={sortOrder}
                  onChange={(event) =>
                    setSortOrder(event.target.value as ArticleSortOrder)
                  }
                >
                  <option value="newest">Newest first</option>
                  <option value="oldest">Oldest first</option>
                </select>
              </label>
              <ul className="article-list">
                {sortedRows.map((row) => (
                  <ArticleRowView key={row.path} row={row} />
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
