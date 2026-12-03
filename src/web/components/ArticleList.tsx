import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ApiClient, ApiError } from "../api";
import {
  ARTICLE_STATUS_LABEL,
  formatArticleDate,
  InvalidFrontMatterError,
  filterArticleRows,
  parseArticleRow,
  sortArticleRows,
  type ArticleFilter,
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
 * Scope honesty: the per-row ⋯ affordance exists as structure only,
 * presented as clearly unavailable until its actions land in a later task
 * (3.3), with an accessible explanation — no wired Edit (3.3), no delete,
 * no New Article button (3.3).
 *
 * Filters + search (task 3.2, design §5.2): All / Drafts / Published
 * filter tabs (an accessible tablist with roving tabindex and
 * ArrowLeft/ArrowRight/Home/End move-and-select) plus a labeled
 * client-side search field apply to the rows already loaded by 3.1.
 * Filtering and search are pure client-side derivations, so changing a
 * filter or query never calls the backend or refetches article content.
 * Tab counts derive from the loaded rows only. A query with no results
 * shows "No articles match '…'" with a Clear search action, distinguished
 * from an empty filter (e.g. "No draft articles…") and from the empty
 * repository. A repository change or session loss resets filter and query
 * alongside the list state, so stale results or misleading counts can
 * never appear.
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
 * Filter tabs for the Articles screen (task 3.2, design §5.2). Counts are
 * derived from the loaded rows only and shown inside each tab.
 */
const FILTER_TABS: Array<{
  id: ArticleFilter;
  label: string;
  countKey: "all" | "draft" | "published";
}> = [
  { id: "all", label: "All", countKey: "all" },
  { id: "draft", label: "Drafts", countKey: "draft" },
  { id: "published", label: "Published", countKey: "published" },
];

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
  const [filter, setFilter] = useState<ArticleFilter>("all");
  const [query, setQuery] = useState("");
  const requestIdRef = useRef(0);
  const tabId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const prevSelectionKeyRef = useRef<string | null>(null);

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
      prevSelectionKeyRef.current = null; // filter/query reset on return
      return;
    }
    const key = `${selected.owner}/${selected.name}`;
    if (key !== prevSelectionKeyRef.current) {
      // First selection or repository changed: start from a clean filter
      // and query so the new repository's list is never shown with
      // another repository's results or counts.
      prevSelectionKeyRef.current = key;
      setFilter("all");
      setQuery("");
    }
    load();
  }, [repositoryStatus, selected, load]);

  // Client-side filter + search (task 3.2): pure derivation over the rows
  // already loaded for this repository — never a network request.
  const sortedRows = useMemo(
    () =>
      state.kind === "ready"
        ? sortArticleRows(filterArticleRows(state.rows, filter, query), sortOrder)
        : [],
    [state, filter, query, sortOrder],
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

  // Tab counts derive from the loaded rows only (task 3.2) and are shown
  // only while a ready, non-stale state is presented.
  const tabCounts = useMemo(() => {
    const rows = state.kind === "ready" ? state.rows : [];
    const draft = rows.filter((row) => row.status === "draft").length;
    return { all: rows.length, draft, published: rows.length - draft };
  }, [state]);

  // Roving-tabindex keyboard operation for the filter tabs (same pattern
  // as the settings tablist): ArrowLeft/ArrowRight/Home/End move AND
  // select (automatic activation). The Tab key stays in the normal
  // document flow, e.g. into the search field.
  const onFilterTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Movement is relative to the tab that received the key (roving
    // tabindex), not merely the selected one — the user can Tab into any
    // tab and still expect ArrowRight to mean "the next tab".
    const target =
      event.target instanceof HTMLButtonElement ? event.target : null;
    const current = FILTER_TABS.findIndex(
      (tab) => target?.id === `${tabId}-tab-${tab.id}`,
    );
    if (current === -1) return;
    let next = -1;
    switch (event.key) {
      case "ArrowRight":
        next = (current + 1) % FILTER_TABS.length;
        break;
      case "ArrowLeft":
        next = (current - 1 + FILTER_TABS.length) % FILTER_TABS.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = FILTER_TABS.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setFilter(FILTER_TABS[next].id);
    tabRefs.current[next]?.focus();
  };

  const trimmedQuery = query.trim();
  const activeTabId = `${tabId}-tab-${filter}`;
  const panelId = `${tabId}-panel`;
  const searchId = `${tabId}-search`;

  return (
    <section className="screen" aria-labelledby="screen-articles-heading">
      <div className="screen-header">
        <h1 id="screen-articles-heading">Articles</h1>
        <SelectedRepositoryLabel />
        {repositoryStatus === "ready" && selected !== null && (
          <div className="article-search">
            <label htmlFor={searchId}>Search</label>
            <input
              id={searchId}
              className="article-search-input"
              type="search"
              placeholder="Search titles and descriptions"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
            />
            {query !== "" && (
              <button
                type="button"
                className="article-search-clear"
                onClick={() => setQuery("")}
              >
                Clear
              </button>
            )}
          </div>
        )}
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

          {state.kind === "ready" && !stateStale && (
            <>
              <div className="article-toolbar">
                <div
                  className="article-filter-tabs"
                  role="tablist"
                  aria-label="Article status filters"
                  onKeyDown={onFilterTabKeyDown}
                >
                  {FILTER_TABS.map((tab, index) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      id={`${tabId}-tab-${tab.id}`}
                      ref={(element) => {
                        tabRefs.current[index] = element;
                      }}
                      className="article-filter-tab"
                      aria-selected={filter === tab.id}
                      aria-controls={panelId}
                      tabIndex={filter === tab.id ? 0 : -1}
                      onClick={() => setFilter(tab.id)}
                    >
                      {tab.label}
                      {" "}
                      <span className="article-filter-count">
                        {tabCounts[tab.countKey]}
                      </span>
                    </button>
                  ))}
                </div>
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
              </div>

              <div
                id={panelId}
                className="article-filter-panel"
                role="tabpanel"
                aria-labelledby={activeTabId}
              >
                {sortedRows.length === 0 ? (
                  trimmedQuery !== "" ? (
                    // Query matched nothing: "No articles match '…'" state
                    // (task 3.2). Distinct from an empty filter and from an
                    // empty repository. The query renders as text (React
                    // escapes it) — never as markup.
                    <div className="article-no-match">
                      <p>{`No articles match '${trimmedQuery}'.`}</p>
                      <button
                        type="button"
                        className="article-no-match-clear"
                        onClick={() => setQuery("")}
                      >
                        Clear search
                      </button>
                    </div>
                  ) : state.rows.length === 0 ? (
                    // The repository has no articles at all (3.1 state).
                    <p className="article-empty">
                      No articles were found in {selected.owner}/{selected.name}.
                    </p>
                  ) : filter === "draft" ? (
                    // Loaded rows exist but none are drafts.
                    <p className="article-empty">
                      No draft articles were found in {selected.owner}/{selected.name}.
                    </p>
                  ) : (
                    // Loaded rows exist but none are published.
                    <p className="article-empty">
                      No published articles were found in {selected.owner}/{selected.name}.
                    </p>
                  )
                ) : (
                  <ul className="article-list">
                    {sortedRows.map((row) => (
                      <ArticleRowView key={row.path} row={row} />
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
