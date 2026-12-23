import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { ApiClient, ApiError } from "../api";
import {
  ARTICLE_STATUS_LABEL,
  formatArticleDate,
  InvalidFrontMatterError,
  filterArticleRows,
  parseArticleRow,
  sortArticleRows,
  type ArticleFilter,
  type ArticleLoadWarning,
  type ArticleRow,
  type ArticleSortOrder,
} from "../articles";
import { buildImageMarkdown, insertImageMarkdown } from "../image-insertion";
import { useRepository } from "../repo-context";
import type { ErrorDetail, ShaConflictErrorDetail } from "../../shared/types";
import {
  confirmUnsavedExit,
  type UnsavedExitState,
} from "../unsaved-exit-guard";
import {
  applyFrontMatterEdits,
  buildFrontMatter,
  getPostStatus,
  parseFrontMatter,
  type FrontMatterEdits,
  type ParsedPost,
} from "../../shared/frontMatter";
import { useShellLayout } from "../shell-layout";
import { InsertImageDialog } from "./InsertImageDialog";
import { MarkdownPreview } from "./MarkdownPreview";
import { generateSlug } from "../../shared/slug";
import { validateContentPath } from "../../shared/validate";
import type { SessionState } from "../types";
import { SelectedRepositoryLabel } from "./RepositoryArea";
import { isSessionLost } from "./use-disconnect";

/**
 * Articles screen (task 3.1, design §5.2, spec "Article list").
 *
 * Lists the immediate Markdown children of the selected repository's
 * configured content root, one semantic row per article: a small article
 * icon, the front-matter title, an optional description or safe plain-text
 * excerpt, a textual Draft/Published badge, and the front-matter Article
 * date (nothing fabricated). A sort control defaults to newest date.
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
 *
 * Task 3.3 adds the two write flows:
 * - **New Article** (prominent, in the screen header): creates a Markdown
 *   draft through the local content API using the shared front-matter
 *   builder and the connected session's X-CSRF-Token. Only the
 *   RepositoryProvider's authoritative `canWrite`/`writeDeniedReason`
 *   state authorizes it (preview, read-only, unselected, loading, error,
 *   and disconnected states all deny it, each with the provider's reason),
 *   and a session without a usable CSRF token can never issue a create
 *   (the client also fails closed before the network request). A 409
 *   `FILE_EXISTS` is displayed as a field error next to the title input
 *   while the entered values are retained; every other failure shows safe,
 *   actionable copy. A duplicate-submission guard ensures at most one
 *   create request at a time, and the editor opens only on a successful
 *   201. A create response that settles after the user switches
 *   repositories or loses the session is dropped: its late success or
 *   error never opens the editor, surfaces an error, or refreshes the
 *   list for the repository the user has left (the request itself
 *   cannot be canceled once sent).
 * - **Per-article ⋯ menu** (keyboard-operable, Edit only — no Delete):
 *   reads that row's file for the currently selected repository and hands
 *   its content and the server-returned blob SHA to the editor. A
 *   generation guard plus the current selection key make stale
 *   responses (a newer selection, a repository switch, or session loss)
 *   impossible to display.
 *
 * Scope honesty (task 4.1): the editor view is the task-4.1 layout — it
 * shows the real loaded file (the body with front matter parsed away), a
 * truthful status pill, and the server-returned blob SHA (retained for
 * the phase-4 save work). Preview, Publish, the toolbar, and image
 * insertion are visible but disabled with concise reasons: those
 * capabilities arrive in tasks 4.2–4.5 and phase 6, and the title and
 * source stay read-only until editing arrives.
 */
/**
 * The editor handoff (task 3.3 boundary 5; focus handoff task 3.5).
 */
interface EditorDraft {
  path: string;
  content: string;
  /** Exact SHA of the file as read (design §5.3). */
  sha: string;
  /**
   * Title shown by the dashboard row (or used for the created draft) —
   * fallback for the editor's title input when the file has no usable
   * front-matter title.
   */
  title: string;
  /**
   * Path of the row this draft was opened from (the created file for the
   * New Article flow), or null. "Back to articles" restores focus to that
   * row when it is still visible (task 3.5).
   */
  originPath: string | null;
  /**
   * Repository key (`owner/name`) this draft was opened in. The editor
   * only renders under that repository: when the selection changes, the
   * closing render must not re-render the draft's preview under the new
   * repository's image context (task 4.2 review) — that would rewrite its
   * relative image sources against a repository the article does not
   * belong to and fire a request for it.
   */
  repoKey: string;
  /**
   * Task 4.7: a unique identity per editor mount (bumped every time a new
   * draft opens, a repository switch closes one, or a rename remounts). A
   * rename response can only be adopted by the editor instance that
   * initiated it — even when the reopened article has the same path in a
   * different repository (see handleEditorRename).
   */
  instanceId: number;
}

/**
 * Task 4.7: the identity a rename response must match to be adopted. The
 * parent records it when a rename starts (onRenameStart) and checks every
 * field against the current editor and selection before adopting the
 * response — so a late response for a different repository, path, editor
 * instance, or superseded operation is dropped rather than applied.
 */
interface RenameStartBinding {
  operationToken: number;
  repoKey: string;
  editorInstanceId: number;
  initiatingPath: string;
}

/**
 * The identifying fields of a rename response. A rename response is only
 * ever adopted by the editor instance that initiated it; these fields carry
 * that identity so the adoption check can run as a pure decision.
 */
export interface RenameResponseIdentity {
  operationToken: number;
  repoKey: string;
  editorInstanceId: number;
  initiatingPath: string;
}

export type RenameAdoptionDecision =
  | { kind: "adopt" }
  | { kind: "drop"; clearBinding: boolean };

/**
 * Task 4.7: decide whether a rename response is adopted by the current editor
 * and whether the pending rename binding is cleared.
 *
 * A response is adopted only when it matches the pending operation, the
 * current editor, and the selected repository. Any other response is stale
 * (it belongs to an older rename, a closed editor, or a different repository)
 * and is dropped.
 *
 * "Belongs to the current pending operation" means it matches ALL FOUR
 * identity fields — operationToken, repoKey, editorInstanceId, and
 * initiatingPath. A shared operationToken alone is NOT enough: a response from
 * a different editor instance, repository, or path is a different operation,
 * and dropping it must leave the pending operation's binding untouched
 * (clearBinding: false). The same complete match gates adoption, so a foreign
 * response can neither be adopted nor clear the current operation's binding.
 */
// eslint-disable-next-line react-refresh/only-export-components -- exported so the rename-adoption race (task 4.7) can be unit-tested directly; its types live in this module, so a separate file would import circularly.
export function decideRenameAdoption(args: {
  pending: RenameStartBinding | null;
  response: RenameResponseIdentity;
  currentEditor:
    | Pick<EditorDraft, "path" | "instanceId" | "repoKey">
    | null;
  selectedRepoKey: string | null;
}): RenameAdoptionDecision {
  const { pending, response, currentEditor, selectedRepoKey } = args;
  // The operation is identified by ALL FOUR identity fields, not the token
  // alone. A response that shares only the operationToken with the pending
  // operation but belongs to a different editor instance, repository, or path
  // is a different operation, so it must not clear this one's binding.
  const isCurrentOperation =
    pending !== null &&
    pending.operationToken === response.operationToken &&
    pending.repoKey === response.repoKey &&
    pending.editorInstanceId === response.editorInstanceId &&
    pending.initiatingPath === response.initiatingPath;
  const isAdoptable =
    isCurrentOperation &&
    currentEditor !== null &&
    currentEditor.path === response.initiatingPath &&
    currentEditor.instanceId === response.editorInstanceId &&
    currentEditor.repoKey === response.repoKey &&
    selectedRepoKey === response.repoKey;
  if (isAdoptable) {
    return { kind: "adopt" };
  }
  return { kind: "drop", clearBinding: isCurrentOperation };
}

interface ArticleListProps {
  client: ApiClient;
  /**
   * The live connected session. A connected session may lack a usable
   * `csrfToken`; only a session carrying a valid token may create.
   */
  session?: SessionState;
  /**
   * Task 4.3 follow-up: shared unsaved-exit guard registration. The open
   * editor registers its live unsaved-exit state (unsaved edits / save in
   * flight) with the app; every user-initiated in-app exit that can
   * unmount the editor — shell navigation, repository selection, and
   * Back — consults the same guard before acting.
   */
  registerExitGuard: (get: (() => UnsavedExitState) | null) => void;
}

/**
 * List state for the selected repository. Settled states (ready/error)
 * carry the `repoKey` (owner/name) of the repository that produced them,
 * so a render can be gated synchronously against the current selection.
 */
type ListState =
  | { kind: "loading" }
  | { kind: "error"; detail: ErrorDetail; repoKey: string }
  | {
      kind: "ready";
      rows: ArticleRow[];
      /** Files that could not be loaded (a read failure or invalid front
       * matter); each names the file so the failure is never silently
       * ignored. The other rows still render. */
      warnings: ArticleLoadWarning[];
      repoKey: string;
    }
  // Access to the repository was revoked (REPO_NOT_ALLOWED on a content
  // read): a distinct banner offers the reconnect action and no rows —
  // stale or partial rows must never be shown as current (task 3.4,
  // design §5.2).
  | { kind: "revoked"; repoKey: string };

// Rename control state (finding 4): the slug is held until a rename result
// resolves (or the control is cancelled/dismissed); a late result may only
// apply to its originating operation (see handleRenameResult).
type RenameState = "idle" | "renaming" | "error";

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
  // Anything else is a repository-wide failure (the content-root listing
  // itself, or an unexpected error): surfaced generically. The raw message
  // can quote file content, so it is never displayed verbatim. A single
  // file's read/parse failure never reaches here — those are per-file
  // warnings (the rest of the list still renders).
  return {
    code: "INTERNAL_ERROR",
    message:
      "The article list could not be loaded. It is not shown in a partial state.",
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
 * Per-article ⋯ action menu (task 3.3): keyboard-operable, containing
 * Edit only (no Delete). Opening focuses the single item so Enter/Space
 * activates it directly; Escape closes the menu and returns focus to the
 * toggle; a click outside closes it.
 */
function ArticleRowMenu({
  title,
  busy,
  onEdit,
}: {
  title: string;
  busy: boolean;
  onEdit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    itemRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // Only keys originating inside this row's menu region belong to the
      // menu; row-level arrow navigation (task 3.5) and other page controls
      // keep their own behavior while the menu is open.
      const target = event.target;
      if (!(target instanceof Node) || !rootRef.current?.contains(target)) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        itemRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  return (
    <div className="article-row-menu" ref={rootRef}>
      <button
        type="button"
        ref={toggleRef}
        className="article-menu-toggle"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Article actions for ${title}`}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <ul className="article-menu" role="menu" aria-label={`Actions for ${title}`}>
          <li>
            <button
              type="button"
              ref={itemRef}
              role="menuitem"
              className="article-menu-item"
              disabled={busy}
              onClick={() => {
                if (busy) return;
                setOpen(false);
                onEdit();
              }}
            >
              Edit
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

function ArticleRowView({
  row,
  index,
  actionRef,
  menuBusy,
  onEdit,
}: {
  row: ArticleRow;
  /** Position in the displayed, filtered-and-sorted list (row keyboard order). */
  index: number;
  /** Registers the row's primary-action element (arrow-key focus, focus return). */
  actionRef: (element: HTMLButtonElement | null) => void;
  menuBusy: boolean;
  onEdit: () => void;
}) {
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
        {/* Primary action (task 3.5): a real, visibly focusable button —
            native Enter/Space activation; ArrowUp/ArrowDown row movement is
            handled on the list. The ⋯ menu is a separate sibling control;
            no interactive nesting. Opening an article is a read, so the
            action stays enabled for read-only repositories. It is
            disabled only while this row's Edit read is in flight (the same
            busy state as the menu, so both stay in lockstep). */}
        <button
          type="button"
          className="article-title article-row-action"
          data-row-index={index}
          ref={actionRef}
          disabled={menuBusy}
          onClick={onEdit}
          aria-label={`Open ${row.title} in the editor`}
        >
          {row.title}
        </button>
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
      <ArticleRowMenu title={row.title} busy={menuBusy} onEdit={onEdit} />
    </li>
  );
}

/** Today's date as YYYY-MM-DD (local time) — the new draft's default date. */
function todayIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Task 4.1 (layout stage, extended in 4.5): derive the editor's view state
 * from the Task 3.3 handoff content. The shared front-matter parser splits
 * the file into metadata and body, so the canvas shows the article body
 * and the title/status/details fields reflect the actual file. A file that
 * cannot be parsed (unreachable through the list, which parses every row)
 * is still rendered honestly: no status claim, and the canvas shows the
 * file exactly as stored. The original content and SHA stay untouched in
 * the EditorDraft — this stage reads them, it never reconstructs the
 * handoff.
 */
interface ParsedEditorSource {
  status: "draft" | "published" | null;
  title: string;
  body: string;
  description: string;
  date: string;
  tags: string[];
  parseFailed: boolean;
}

function parseEditorSource(content: string): ParsedEditorSource {
  try {
    const post = parseFrontMatter(content);
    const titleField = post.fields.find((f) => f.key === "title");
    const title =
      titleField !== undefined && typeof titleField.value === "string"
        ? titleField.value
        : "";
    const descriptionField = post.fields.find((f) => f.key === "description");
    const dateField = post.fields.find((f) => f.key === "date");
    const tagsField = post.fields.find((f) => f.key === "tags");
    const tags = Array.isArray(tagsField?.value)
      ? (tagsField.value as string[])
      : [];
    return {
      status: getPostStatus(post),
      title,
      body: post.body,
      description:
        typeof descriptionField?.value === "string"
          ? descriptionField.value
          : "",
      date: typeof dateField?.value === "string" ? dateField.value : "",
      tags,
      parseFailed: false,
    };
  } catch {
    return {
      status: null,
      title: "",
      body: content,
      description: "",
      date: "",
      tags: [],
      parseFailed: true,
    };
  }
}

/**
 * Task 4.3: serialize the editor's edits through the shared front-matter
 * pipeline. `applyFrontMatterEdits` re-emits every field it was not told to
 * change (unrelated Eleventy metadata survives byte-for-byte) and appends
 * the original body; only the body is then swapped for the edited one. The
 * result is the new full-file content to PUT.
 */
function serializeEditedContent(
  post: ParsedPost,
  edits: FrontMatterEdits,
  body: string,
): string {
  const serialized = applyFrontMatterEdits(post, edits);
  const frontMatter = serialized.slice(0, serialized.length - post.body.length);
  return frontMatter + body;
}

/**
 * Remembered inspector visibility (task 4.1). Desktop starts open,
 * sub-desktop starts closed; a choice the user explicitly made last wins
 * in both. Storage failures degrade gracefully to the viewport default
 * (the write is simply skipped).
 */
const INSPECTOR_STORAGE_KEY = "gitdatnote.editor.inspector.v1";

function readInspectorSetting(): boolean | null {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_STORAGE_KEY);
    if (raw === "open" || raw === "closed") return raw === "open";
    return null;
  } catch {
    return null;
  }
}

function writeInspectorSetting(open: boolean): void {
  try {
    window.localStorage.setItem(INSPECTOR_STORAGE_KEY, open ? "open" : "closed");
  } catch {
    // Storage unavailable: the choice still applies for this session.
  }
}

function inspectorFocusables(root: HTMLElement): HTMLElement[] {
  // Filter in JS rather than relying on :not([disabled]) / :not([tabindex=...])
  // attribute selectors: happy-dom's selector engine (the test DOM) does not
  // honor the negative attribute match, which would let disabled controls
  // join the tab order — and focus() on a disabled control is a silent no-op.
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      "button, [href], input, select, textarea, [tabindex]",
    ),
  ).filter(
    (el) =>
      !el.hasAttribute("hidden") &&
      !el.hasAttribute("disabled") &&
      el.getAttribute("tabindex") !== "-1",
  );
}

/**
 * The editor layout (Task 4.1 structure, Task 4.2 preview): the article is
 * the main content experience inside the existing app shell. The header
 * carries Back (task 3.5 focus return preserved), breadcrumb, truthful
 * status pill, the honest save-status line, the Write/Preview segmented
 * toggle (task 4.2 — Write shows the read-only source canvas, Preview
 * renders the same body through the sanitized pipeline into a dedicated
 * scoped element), and the split-Publish control — Publish remains visibly
 * unavailable until its later task lands. The body is a prominent labeled
 * title input plus the dominant centered 70ch mono writing canvas; the
 * approved initial toolbar (Bold, Italic, Insert Link, Insert Image) is
 * disabled until editing exists; and the collapsible Details/SEO/Options
 * inspector is an inline column on desktop (>=1024px) and a full-height,
 * focus-trapped overlay below it.
 */
/**
 * Task 4.7 — the rename control: the slug input with its "Generate from
 * title" helper, the independently-styled Rename button, and the rename
 * status/error note. Extracted as a standalone component so the rename flow
 * has a single, directly testable component reachable through the editor's
 * normal entry points (and so the button can be independently styled).
 */
function RenameControl({
  slug,
  onSlugChange,
  fileSlug,
  canEdit,
  canRename,
  renameState,
  onRename,
  onGenerateSlug,
  saving,
  reloading,
  conflictOpen,
  renameError,
}: {
  slug: string;
  onSlugChange: (value: string) => void;
  fileSlug: string;
  canEdit: boolean;
  canRename: boolean;
  renameState: RenameState;
  onRename: () => void;
  onGenerateSlug: () => void;
  saving: boolean;
  reloading: boolean;
  conflictOpen: boolean;
  renameError: string | null;
}) {
  const validSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug.trim());
  // Task 4.7: while a rename is in flight the slug field and its
  // generate action are locked, so the target path can't be changed under
  // the request and no duplicate rename can be triggered.
  const renaming = renameState === "renaming";
  return (
    <>
      <div className="article-editor-slug-row">
        <input
          id="article-editor-slug"
          className="article-editor-input article-editor-slug-input"
          type="text"
          value={slug}
          onChange={(event) => {
            if (renaming) return;
            onSlugChange(event.target.value);
          }}
          disabled={!canEdit || !canRename || saving || reloading || renaming}
        />
        {canEdit && canRename && (
          <button
            type="button"
            className="article-editor-slug-generate"
            title="Use the article title as the slug"
            onClick={() => {
              if (renaming) return;
              onGenerateSlug();
            }}
            disabled={!canEdit || saving || reloading || renaming}
          >
            Generate from title
          </button>
        )}
      </div>
      {canEdit && canRename && (
        <button
          type="button"
          className="article-editor-slug-rename"
          onClick={onRename}
          disabled={
            !canEdit ||
            renameState === "renaming" ||
            saving ||
            reloading ||
            conflictOpen ||
            !validSlug ||
            slug.trim() === fileSlug
          }
        >
          {renameState === "renaming" ? "Renaming…" : "Rename"}
        </button>
      )}
      <p
        className="article-editor-note"
        role={renameError !== null ? "alert" : "note"}
      >
        {renameError !== null
          ? renameError
          : "The slug is the article's file name. Edit it and press Rename to move the file — the content is unchanged."}
      </p>
    </>
  );
}

function EditorView({
  path,
  content,
  sha,
  repoName,
  repoOwner,
  repoContentRoot,
  repoContentRootRevision,
  client,
  canWrite,
  writeDeniedReason,
  csrfToken,
  fallbackTitle,
  registerExitGuard,
  onRename,
  onRenameStart,
  editorInstanceId = 0,
  onBack,
}: {
  path: string;
  content: string;
  sha: string;
  repoName: string;
  /** The selected repository's owner (preview image-route context). */
  repoOwner: string;
  /** The selected repository's content root (preview image-route context). */
  repoContentRoot: string;
  /**
   * The selected repository's content-root configuration revision (the
   * staleness token the write endpoints send back to the server, which
   * rejects a write with 409 CONTENT_ROOT_CHANGED when the saved root
   * changed after the repository list loaded). Defaults to 0 — the value
   * for a repository with no saved override — when absent.
   */
  repoContentRootRevision?: number;
  /** Task 4.3: the API client used by the Save/Publish PUTs. */
  client: ApiClient;
  /** Task 4.3: RepositoryProvider write authorization for this repository. */
  canWrite: boolean;
  /** Task 4.3: the RepositoryProvider's denial reason (when !canWrite). */
  writeDeniedReason: string | null;
  /** Task 4.3: the session CSRF token (undefined when none is usable). */
  csrfToken: string | undefined;
  /** Title shown by the dashboard row — used when the file has none. */
  fallbackTitle: string;
  /**
   * Task 4.3 follow-up: register this editor's live unsaved-exit state
   * (unsaved edits / save in flight) with the app's shared guard, so shell
   * navigation and repository selection — the other paths that can unmount
   * the editor — confirm before discarding unsaved work and can never
   * abandon an in-flight save.
   */
  registerExitGuard?: (get: (() => UnsavedExitState) | null) => void;
  /**
   * Task 4.7: confirm a successful rename. The response is bound to the
   * initiating repository (`repoKey`), article path (`initiatingPath`),
   * editor instance (`editorInstanceId`), and operation token
   * (`operationToken`); the parent adopts it only when all four match the
   * current editor and selection — a late response for a different
   * repository, path, instance, or superseded operation is dropped, even
   * when the reopened article has the same path.
   */
  onRename?: (
    initiatingPath: string,
    repoKey: string,
    editorInstanceId: number,
    operationToken: number,
    newPath: string,
    newSha: string,
    content: string,
  ) => void;
  /**
   * Task 4.7: called at the moment a rename starts (before the request),
   * so the parent can record the binding the response must later match.
   */
  onRenameStart?: (binding: RenameStartBinding) => void;
  /**
   * Task 4.7: this editor's unique mount identity (EditorDraft.instanceId),
   * handed to rename responses so a late result can only be adopted by the
   * editor instance that initiated it. Defaults to 0 for test mounts.
   */
  editorInstanceId?: number;
  onBack: () => void;
}) {
  const layout = useShellLayout();
  const isOverlay = layout !== "desktop";
  const source = useMemo(() => parseEditorSource(content), [content]);
  const displayTitle =
    source.title.trim() !== "" ? source.title : fallbackTitle;

  // Task 4.3: editable title/body state. The editor remounts per article
  // (keyed by path), so the initial values come from the handoff content.
  const [title, setTitle] = useState(source.title);
  const [body, setBody] = useState(source.body);
  // baseSha tracks the latest server-returned blob SHA: the handoff SHA at
  // first, then every confirmed save's result. It is expectedSha for the
  // next PUT — never a value the client invents.
  const [baseSha, setBaseSha] = useState(sha);
  // postStatus mirrors the file's draft/published state and flips to
  // "published" only after a confirmed publish.
  const [postStatus, setPostStatus] = useState<"draft" | "published" | null>(
    source.status,
  );
  // Task 4.5: the Details status select's intended value, kept separate
  // from the last confirmed postStatus (which drives the status pill).
  // A failed save keeps the intended edit while the pill shows the
  // confirmed state; both advance together on a confirmed save or Reload.
  const [statusDraft, setStatusDraft] = useState<"draft" | "published" | null>(
    source.status,
  );
  // Task 4.5: the Details-tab fields, initialized from the shared parser's
  // output (parseEditorSource) — never from the handoff object.
  const [description, setDescription] = useState(source.description);
  const [date, setDate] = useState(source.date);
  const [tags, setTags] = useState<string[]>(source.tags);
  // Task 4.5: the slug field shows the file's current basename. Rename is
  // not available in this task, so saving always preserves the path;
  // Generate proposes a slug from the title, and the field accepts edits.
  const fileStem = path.split("/").pop() ?? path;
  const fileSlug = fileStem.replace(/\.md$/i, "");
  const [slugDraft, setSlugDraft] = useState(fileSlug);
  // Task 4.5: the Details tab's tag-add field. Committed tags live in
  // `tags` (pills, removable); this input only stages the next tag until
  // Enter is pressed, so typing never mutates the article's tag list.
  const [tagDraft, setTagDraft] = useState("");
  // Task 4.5: distraction-free mode — hides the toolbar and inspector and
  // widens the writing surface; the title and status stay visible.
  const [focusFree, setFocusFree] = useState(false);
  const canvasRef = useRef<HTMLTextAreaElement>(null);
  type SaveMode = "save" | "publish";
  type EditorSaveState = "idle" | "saving" | "saved" | "error";
  const [saveState, setSaveState] = useState<EditorSaveState>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  // Duplicate-submission guard: a second click while a save is in flight is
  // ignored, so at most one PUT is ever issued at a time.
  const saveInFlightRef = useRef(false);
  // Draft generation (post-review correction): bumped on every change to
  // the editor's editable state (title, body, status, Details fields). A
  // save captures the generation it started from; when the save resolves,
  // a higher generation means the user has a newer draft, and the success
  // path must not clobber that draft with the held save's baseline (the
  // status confirmation, serialization baseline, and last-saved snapshot).
  const draftGenRef = useRef(0);
  useEffect(() => {
    draftGenRef.current += 1;
  }, [body, title, statusDraft, description, date, tags]);
  // The last attempted action — the failure banner's retry repeats it.
  const lastSaveModeRef = useRef<SaveMode>("save");
  // Task 4.4: the failure banner's retry is offered only when the
  // server's envelope marks the failure retryable.
  const [saveErrorRetryable, setSaveErrorRetryable] = useState(false);
  // The 409 SHA_CONFLICT choice dialog. currentSha is the server-reported
  // blob SHA, carried for display only — the editor never adopts it to
  // retry the local draft against a newer file.
  const [conflict, setConflict] = useState<{
    currentSha: string | null;
  } | null>(null);
  // After "Keep editing", the visible conflict warning stays on the
  // status line until a reload or a confirmed save clears it.
  const [conflictWarning, setConflictWarning] = useState(false);
  // A write refused with REPO_NOT_ALLOWED mid-edit makes the editor
  // read-only for the rest of this visit; the article and any unsaved
  // text stay visible, and no retry that would issue another write
  // survives.
  const [writeRevoked, setWriteRevoked] = useState(false);
  // The conflict dialog's Reload is in flight (its button reads this).
  const [reloading, setReloading] = useState(false);
  // The full lifetime of any reload GET — kept in lockstep with the
  // `reloading` state above. The Save and Publish handlers and every
  // Reload path (dialog button and the failure banner's retry) consult
  // this ref, so a save PUT or a second reload GET can never be issued
  // while a reload read is in flight — even if a control's disabled
  // attribute is bypassed.
  const reloadingRef = useRef(false);
  // Late reload responses must never apply: each Reload bumps this
  // sequence, and a response only counts if it is still the latest one
  // for the same article and repository.
  const reloadSeqRef = useRef(0);
  // Task 4.7: rename state. Renaming moves the file (bytes unchanged); it is
  // available only when writing is permitted. A successful rename adopts the
  // returned path and blob SHA together (see the parent's onRename). On
  // failure the attempted slug stays in the slug field for a truthful retry,
  // and the editor never adopts another article's state.
  const [renameState, setRenameState] = useState<RenameState>("idle");
  const [renameError, setRenameError] = useState<string | null>(null);
  // Duplicate-submission guard for the rename (mirrors saveInFlightRef).
  const renameInFlightRef = useRef(false);
  // Task 4.7: monotonic operation token for this editor instance. Each
  // rename starts with a fresh token, so a response can only be adopted
  // for the operation that issued it — a late result from a superseded or
  // different operation is dropped (see the parent's handleEditorRename).
  const renameOperationSeqRef = useRef(0);
  // Task 4.7: true while a rename request is in flight. Guards the editing
  // controls' handlers (applyFormat, insertLink, Save) and the parent's
  // exit guard, so no edit or duplicate action can race the rename.
  const renaming = renameState === "renaming";
  // Task 4.4: the file the editor serializes the next save against — the
  // handoff content at first, and after a successful conflict reload the
  // complete remote file that reload read (content and SHA adopted
  // together). Saving re-emits this baseline's front matter plus the
  // current edits, so a remote-only front-matter change survives the next
  // save.
  const [serializationBase, setSerializationBase] = useState(content);
  // Task 4.4: which action the failure banner's retry repeats — a failed
  // save retries its PUT, a failed reload retries its GET; a retry never
  // issues a different request kind than the one that failed.
  const [retryAction, setRetryAction] = useState<"save" | "reload">("save");
  // Task 4.4: keyboard focus — the conflict dialog opens with focus on
  // Keep editing (the action that preserves the local draft); dismissal
  // returns focus to the title input so the keyboard stays usable.
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  // True once a Reload has been in flight, so the settle effect below
  // cannot steal focus on the editor's first mount.
  const wasReloadingRef = useRef(false);
  const conflictTitleId = useId();
  const conflictDescId = useId();

  const backRef = useRef<HTMLButtonElement>(null);
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  // Set when the overlay is dismissed (Escape/Close): the focus return to the
  // trigger is deferred until the background's inert attributes are removed,
  // because .focus() calls are silently ignored while an ancestor is inert.
  const pendingFocusRestoreRef = useRef(false);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    const remembered = readInspectorSetting();
    return remembered !== null ? remembered : window.innerWidth >= 1024;
  });
  const [inspectorTab, setInspectorTab] = useState<"details" | "seo" | "options">(
    "details",
  );
  // Write/Preview toggle (task 4.2): "write" shows the read-only source
  // canvas, "preview" renders the same body through the sanitized pipeline.
  // Toggling never touches `content`, `source`, or `sha`.
  const [viewMode, setViewMode] = useState<"write" | "preview">("write");
  const titleId = useId();
  const inspectorId = useId();
  const detailsPanelId = useId();
  const seoPanelId = useId();
  const optionsPanelId = useId();

  // Task 6.1: the Insert Image dialog. Opening it captures the canvas
  // selection so the insertion lands exactly where the caret/selection was;
  // closing returns focus to the toolbar button. The dialog itself never
  // writes — insertion splices Markdown into the unsaved draft only.
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const insertImageButtonRef = useRef<HTMLButtonElement>(null);
  const savedImageSelectionRef = useRef<{ start: number; end: number } | null>(
    null,
  );

  // Opening the article places focus on Back (task 3.5 contract).
  useEffect(() => {
    backRef.current?.focus();
  }, []);

  const setInspector = useCallback(
    (open: boolean, focusTrigger: boolean) => {
      setInspectorOpen(open);
      writeInspectorSetting(open);
      if (!open && focusTrigger) pendingFocusRestoreRef.current = true;
    },
    [],
  );

  // Overlay mode (sub-desktop): when the inspector opens, move focus
  // inside it so the dialog is entered, not just shown. Skipped while
  // focus-free mode hides the inspector.
  useEffect(() => {
    if (!inspectorOpen || !isOverlay || focusFree) return;
    const root = inspectorRef.current;
    if (root === null) return;
    const focusables = inspectorFocusables(root);
    (focusables[0] ?? root).focus();
  }, [inspectorOpen, isOverlay, focusFree]);

  // Overlay mode: while the modal dialog is open, make everything behind it
  // inert — walking up from the dialog and inerting, at each level, the
  // siblings that do not contain it (the editor header and writing column,
  // and the shell rail/top bar). inert keeps those controls out of the tab
  // order and the accessibility tree and blocks pointer activation of them.
  // The backdrop is deliberately left non-inert: Chromium skips inert
  // elements in hit-testing, so an inert backdrop would be transparent to
  // clicks — it must stay hit-testable to absorb pointer events aimed at
  // the background.
  useEffect(() => {
    const root = inspectorRef.current;
    if (!inspectorOpen || !isOverlay || focusFree || root === null || !root.isConnected) {
      return;
    }
    const inerted: HTMLElement[] = [];
    let level: Element | null = root.parentElement;
    while (level !== null && level !== document.body) {
      for (const sibling of Array.from(level.children)) {
        if (!(sibling instanceof HTMLElement) || sibling.contains(root)) {
          continue;
        }
        if (sibling.classList.contains("article-editor-inspector-backdrop")) {
          continue;
        }
        sibling.setAttribute("inert", "");
        inerted.push(sibling);
      }
      level = level.parentElement;
    }
    return () => {
      for (const element of inerted) {
        element.removeAttribute("inert");
      }
    };
  }, [inspectorOpen, isOverlay, focusFree]);

  // Task 4.5: entering focus-free mode returns keyboard focus to the
  // writing surface. It must run after the overlay inert cleanup above —
  // a synchronous .focus() from the toggle handler would be dropped while
  // the editor is still inert behind the overlay inspector.
  useEffect(() => {
    if (!focusFree) return;
    const canvas = canvasRef.current;
    const target =
      viewMode === "write" && canvas !== null ? canvas : titleInputRef.current;
    target?.focus();
  }, [focusFree, viewMode]);

  // Overlay dismissal: return focus to the trigger, running after the inert
  // cleanup above so the trigger's ancestors are no longer inert.
  useEffect(() => {
    if (inspectorOpen || !pendingFocusRestoreRef.current) return;
    pendingFocusRestoreRef.current = false;
    inspectorToggleRef.current?.focus();
  }, [inspectorOpen]);

  // Task 4.4: when the conflict dialog opens, keyboard focus goes to
  // Keep editing — the action that preserves the local draft.
  useEffect(() => {
    if (conflict !== null) {
      keepEditingRef.current?.focus();
    }
  }, [conflict]);

  // Task 4.4: when a Reload settles (success, failure, or early return)
  // and the dialog is closed, keyboard focus returns to a usable editor
  // control. Runs after the re-render that re-enables the fields. Skips
  // only when the inspector is an overlay — there the editor sits inert
  // behind the overlay, so its controls are not usable.
  useEffect(() => {
    if (reloading) {
      wasReloadingRef.current = true;
      return;
    }
    if (!wasReloadingRef.current) return;
    wasReloadingRef.current = false;
    if (conflict !== null || (inspectorOpen && isOverlay)) return;
    titleInputRef.current?.focus();
  }, [reloading, conflict, inspectorOpen, isOverlay]);

  // Task 4.3: write authorization for Save/Publish. The RepositoryProvider's
  // canWrite is authoritative (read-only repositories deny it, with their
  // reason); a connected session without a usable CSRF token also denies —
  // the PUT travels the token exclusively in the X-CSRF-Token header, so a
  // save can never be issued without one. Content whose front matter cannot
  // be parsed safely is read-only too: editing it could silently drop
  // metadata the shared pipeline refuses to touch.
  const writeBlockedReason: string | null = !canWrite
    ? (writeDeniedReason ?? "This repository is read-only for you.")
    : csrfToken === undefined
      ? "Saving requires a connected session with write access."
      : source.parseFailed
        ? "The front matter could not be read, so saving is unavailable."
        : writeRevoked
          ? "Write access to this repository was revoked while you were editing. This article is now read-only."
          : null;
  const canEdit = writeBlockedReason === null;

  // Task 4.3 (extended in 4.5): the last confirmed save's (title, body,
  // status, details fields) — the baseline for "unsaved work" once a save
  // has succeeded; null until the first save.
  const [lastSaved, setLastSaved] = useState<{
    title: string;
    body: string;
    status: "draft" | "published";
    description: string;
    date: string;
    tags: string[];
  } | null>(null);
  // Whether a confirmed write (save or publish) has landed in this editor
  // session. The SHA label's "retained for the follow-up save work" suffix is
  // driven by this flag, not by lastSaved: lastSaved is the draft snapshot and
  // is deliberately left untouched when a held save resolves after the draft
  // changed, yet that write did confirm a SHA.
  const [saveLanded, setSaveLanded] = useState(false);
  // Task 4.5: the Details fields' baselines. An empty date field is a
  // no-op (it keeps the file's date), so its baseline is the file's date
  // whenever no date edit was sent.
  const baselineStatus = lastSaved === null ? source.status : lastSaved.status;
  const baselineDescription = (lastSaved === null
    ? source.description
    : lastSaved.description
  ).trim();
  const baselineDate = lastSaved === null
    ? source.date
    : lastSaved.date !== ""
      ? lastSaved.date
      : source.date;
  const baselineTags = lastSaved === null ? source.tags : lastSaved.tags;
  // Unsaved work: the title or body differs from the handoff content — or,
  // after a confirmed save, from the saved version (the handoff content is
  // intentionally never refetched) — or any Details field (status,
  // description, date, tags) differs from its baseline.
  const dirty =
    (lastSaved === null
      ? title.trim() !== source.title.trim() || body !== source.body
      : title.trim() !== lastSaved.title.trim() || body !== lastSaved.body) ||
    (statusDraft !== null &&
      baselineStatus !== null &&
      statusDraft !== baselineStatus) ||
    description.trim() !== baselineDescription ||
    (date !== "" && date !== baselineDate) ||
    tags.length !== baselineTags.length ||
    tags.some((t, i) => t !== baselineTags[i]);

  // Task 4.5: the toolbar's (and Ctrl/Cmd+B/I's) Markdown formatting.
  // Wraps the current selection — or a placeholder at the caret — and
  // reselects the wrapped text. The value update lands on the next
  // render, so caret placement is scheduled after it commits.
  function applyFormat(kind: "bold" | "italic") {
    // Task 4.5: formatting writes to the body, so it is blocked while a
    // save or Reload is in flight, while a conflict dialog is open, or when
    // write access is unavailable — the body must not be mutated behind a
    // pending operation (covers the toolbar buttons and the keyboard).
    // `renaming` blocks body writes during an in-flight rename, so the body
    // can't be mutated behind the rename's single atomic commit.
    if (
      !canEdit ||
      saveState === "saving" ||
      reloading ||
      conflict !== null ||
      renaming
    )
      return;
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const marker = kind === "bold" ? "**" : "*";
    const placeholder = kind === "bold" ? "bold text" : "italic text";
    const start = canvas.selectionStart ?? 0;
    const end = canvas.selectionEnd ?? 0;
    const value = canvas.value;
    let next: string;
    let selStart: number;
    let selEnd: number;
    if (end > start) {
      const selected = value.slice(start, end);
      next = value.slice(0, start) + marker + selected + marker + value.slice(end);
      selStart = start + marker.length;
      selEnd = selStart + selected.length;
    } else {
      next = value.slice(0, start) + marker + placeholder + marker + value.slice(end);
      selStart = start + marker.length;
      selEnd = selStart + placeholder.length;
    }
    setBody(next);
    window.setTimeout(() => {
      canvas.focus();
      canvas.setSelectionRange(selStart, selEnd);
    }, 0);
  }

  // Task 4.5: the toolbar's (and Ctrl/Cmd+K's) link insertion. Selected
  // text becomes the link text with the URL selected for replacement;
  // with no selection, a placeholder link text is inserted and selected.
  // If the caret/selection already sits inside a Markdown link's URL,
  // the key edits that link instead: the URL is selected in place, so
  // repeated presses never nest a second link around the first.
  function insertLink() {
    // Task 4.5: same body-write protection as applyFormat — a link edit must
    // not race a save or Reload, happen during a conflict, or occur without
    // write access.
    // `renaming` blocks body writes during an in-flight rename, so the body
    // can't be mutated behind the rename's single atomic commit.
    if (
      !canEdit ||
      saveState === "saving" ||
      reloading ||
      conflict !== null ||
      renaming
    )
      return;
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const start = canvas.selectionStart ?? 0;
    const end = canvas.selectionEnd ?? 0;
    const value = canvas.value;

    // Edit branch: a Markdown link whose URL range contains the caret or
    // the selection start (never a match that merely wraps the selection
    // text — the URL itself must be touched).
    for (const m of value.matchAll(/\[([^\]]*)\]\(([^()\s]+)\)/g)) {
      // m[2] is the URL; m[0].length - m[2].length still includes the trailing
      // ")" one character past the URL start, so subtract one more.
      const urlStart = m.index! + m[0].length - m[2].length - 1;
      const urlEnd = urlStart + m[2].length;
      if (start >= urlStart && start <= urlEnd && end >= urlStart && end <= urlEnd) {
        window.setTimeout(() => {
          canvas.focus();
          canvas.setSelectionRange(urlStart, urlEnd);
        }, 0);
        return;
      }
    }

    const url = "https://";
    let next: string;
    let selStart: number;
    let selEnd: number;
    if (end > start) {
      const selected = value.slice(start, end);
      next = value.slice(0, start) + `[${selected}](${url})` + value.slice(end);
      selStart = start + 1 + selected.length + 2;
      selEnd = selStart + url.length;
    } else {
      const placeholder = "link text";
      next = value.slice(0, start) + `[${placeholder}](${url})` + value.slice(end);
      selStart = start + 1;
      selEnd = selStart + placeholder.length;
    }
    setBody(next);
    window.setTimeout(() => {
      canvas.focus();
      canvas.setSelectionRange(selStart, selEnd);
    }, 0);
  }

  // Task 6.1: the Insert Image dialog's open/close/insert handlers. The
  // dialog never writes to the repository: opening captures the canvas
  // selection, Insert splices `![alt](url)` into the unsaved draft at that
  // selection under the same body-write guards as applyFormat/insertLink
  // (no save, publish, or content write is triggered), and Cancel/Escape
  // closes with the draft untouched and focus back on the toolbar button.
  function openImageDialog() {
    if (
      !canEdit ||
      saveState === "saving" ||
      reloading ||
      conflict !== null ||
      renaming
    )
      return;
    const canvas = canvasRef.current;
    savedImageSelectionRef.current =
      canvas === null
        ? null
        : { start: canvas.selectionStart ?? 0, end: canvas.selectionEnd ?? 0 };
    setImageDialogOpen(true);
  }

  function closeImageDialog() {
    setImageDialogOpen(false);
    insertImageButtonRef.current?.focus();
  }

  function insertImageFromDialog(url: string, alt: string) {
    if (
      !canEdit ||
      saveState === "saving" ||
      reloading ||
      conflict !== null ||
      renaming
    )
      return;
    const saved = savedImageSelectionRef.current;
    const fallback = body.length;
    const result = insertImageMarkdown(
      body,
      saved?.start ?? fallback,
      saved?.end ?? fallback,
      buildImageMarkdown(url, alt),
    );
    // Restore the caret just past the inserted Markdown. A controlled
    // textarea's value assignment moves the caret to the end, so the
    // restore must happen AFTER the commit lands — the previous
    // setTimeout(0) scheduling raced the commit and sometimes lost
    // (caret stuck at the end). flushSync makes the commit synchronous,
    // so the restore below is deterministic.
    const caret = result.caret;
    flushSync(() => {
      setBody(result.text);
      setImageDialogOpen(false);
    });
    const canvas = canvasRef.current;
    if (canvas !== null) {
      canvas.focus();
      canvas.setSelectionRange(caret, caret);
    }
  }

  // Task 4.5: editor keyboard shortcuts, scoped to the editor root so the
  // shell's shortcuts elsewhere are unaffected. Ctrl/Cmd+S saves,
  // Ctrl/Cmd+Shift+D toggles focus-free, and Ctrl/Cmd+B / I / K apply
  // Markdown formatting to the canvas (write mode only).
  function handleEditorKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Task 6.1: while the Insert Image dialog is open it owns the keyboard —
    // editor shortcuts (save, focus-free, formatting) must not fire from
    // inside the modal.
    if (imageDialogOpen) return;
    // Escape exits focus-free mode (restoring the inspector exactly as it
    // was — the open/closed state and tab were never touched).
    if (event.key === "Escape" && focusFree && conflict === null) {
      setFocusFree(false);
      return;
    }
    const key = event.key.toLowerCase();
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.shiftKey) {
      // Task 4.5: the focus-free toggle fires only from the body canvas.
      // Scoping to canvasRef (not "any non-input") keeps it from firing in
      // an unrelated inspector input while still working from the article
      // body; in preview mode the canvas is not rendered, so
      // canvasRef.current is null and the toggle is inert there.
      if (key === "d" && canEdit && event.target === canvasRef.current) {
        event.preventDefault();
        setFocusFree(!focusFree);
      }
      return;
    }
    if (!canEdit) return;
    if (key === "s") {
      // Always swallow the browser's save dialog inside the editor: when
      // there is nothing to save (clean, saving, conflicted, read-only),
      // the key is a deliberate no-op rather than a page-save prompt.
      event.preventDefault();
      if (
        dirty &&
        saveState !== "saving" &&
        conflict === null &&
        !reloading &&
        writeBlockedReason === null &&
        csrfToken !== undefined
      ) {
        void handleSave("save");
      }
      return;
    }
    if (viewMode !== "write") return;
    // Task 4.5: keyboard formatting is scoped to the body — it must not
    // fire from the title, Details, or SEO fields (applyFormat/insertLink
    // also block saves, Reloads, conflicts, and revoked access).
    if (event.target !== canvasRef.current) return;
    if (key === "b") {
      event.preventDefault();
      applyFormat("bold");
    } else if (key === "i") {
      event.preventDefault();
      applyFormat("italic");
    } else if (key === "k") {
      event.preventDefault();
      insertLink();
    }
  }

  const handleSave = useCallback(
    async (mode: SaveMode) => {
      // Duplicate-submission guard plus a submit-time authorization recheck
      // (the buttons only enable when authorized; this guards against a race).
      if (saveInFlightRef.current) return;
      // Task 4.5: a save must never run while one is already in flight.
      if (saveState === "saving") return;
      // A reload GET is in flight (the conflict dialog's Reload or the
      // failure banner's retry): a save must never race the re-read.
      if (reloadingRef.current) return;
      // Task 4.7: a rename is in flight — a save must not race the rename
      // (they would both move/serialize the same file).
      if (renameInFlightRef.current) return;
      // Task 4.5: a conflict dialog must not be written through — the same
      // guard the Save/Publish buttons and the keyboard shortcut apply, kept
      // here so every entry point into handleSave is protected.
      if (conflict !== null) return;
      if (writeBlockedReason !== null || csrfToken === undefined) return;
      const newTitle = title.trim();
      // Serialize through the shared pipeline from the current
      // serialization baseline — the handoff content at first, and the
      // complete remote file after a successful conflict reload — so
      // unrelated fields (including remote-only front-matter changes)
      // survive byte-for-byte and the draft/published state is explicit.
      let nextContent: string;
      let baseTitle = "";
      let statusForSave: "draft" | "published";
      let nextDescription = "";
      let edits: FrontMatterEdits | null = null;
      try {
        const post = parseFrontMatter(serializationBase);
        const titleField = post.fields.find((field) => field.key === "title");
        if (typeof titleField?.value === "string") baseTitle = titleField.value;
        const fieldEdits: FrontMatterEdits = {};
        if (newTitle !== "") fieldEdits.title = newTitle;
        // Task 4.5: the status is always explicit — the Details tab's
        // select (or the Publish button) is the source of truth, so both
        // draft and published saves carry the current status.
        statusForSave =
          mode === "publish"
            ? "published"
            : statusDraft ?? postStatus ?? "published";
        fieldEdits.status = statusForSave;
        // Task 4.5: the Details fields are sent only when they differ from
        // their baseline — unchanged fields keep their original bytes.
        nextDescription = description.trim();
        if (nextDescription !== baselineDescription) {
          fieldEdits.description =
            nextDescription === "" ? null : nextDescription;
        }
        if (date !== "" && date !== baselineDate) {
          fieldEdits.date = date;
        }
        if (
          tags.length !== baselineTags.length ||
          tags.some((t, i) => t !== baselineTags[i])
        ) {
          fieldEdits.tags = tags;
        }
        edits = fieldEdits;
        nextContent = serializeEditedContent(post, fieldEdits, body);
      } catch {
        lastSaveModeRef.current = mode;
        setSaveState("error");
        setSaveError(
          "The front matter could not be read, so saving is unavailable.",
        );
        setRetryAction("save");
        return;
      }
      // Clearing an existing title is never allowed silently — the file's
      // title would vanish from the blog. A file that never had a title can
      // stay title-less (the field is simply left untouched).
      if (baseTitle.trim() !== "" && newTitle === "") {
        lastSaveModeRef.current = mode;
        setSaveState("error");
        setSaveError("Enter a title before saving.");
        setRetryAction("save");
        return;
      }
      lastSaveModeRef.current = mode;
      // Capture the draft generation this save starts from: any user edit
      // after this point (body, title, status, Details) bumps the
      // generation, and the success path below must preserve the newer
      // draft instead of resetting it to this save's values.
      const draftGenerationAtSave = draftGenRef.current;
      saveInFlightRef.current = true;
      setSaveState("saving");
      setSaveError(null);
      setSaveErrorRetryable(false);
      try {
        // expectedSha is the latest server-returned blob SHA; the server
        // compares it against the current blob and answers 409 SHA_CONFLICT
        // (carrying the file's currentSha in the error detail) when it is
        // stale — the conflict dialog below handles that result, and the
        // edits stay in memory either way.
        // The commit message names the flip, not the state: "Publish"
        // when the save sets a draft to published (via the Publish
        // control or the Details status select); a plain save of an
        // already-published post is an "Update".
        const previousStatus = postStatus ?? "published";
        const isPublish =
          mode === "publish" ||
          (statusForSave === "published" && previousStatus === "draft");
        const result = await client.updateContent(
          repoOwner,
          repoName,
          path,
          nextContent,
          baseSha,
          csrfToken,
          isPublish ? `Publish "${newTitle}"` : `Update "${newTitle}"`,
          // Stale-write token: the content-root revision observed with the
          // repository list. The server rejects this write with
          // CONTENT_ROOT_CHANGED if the saved root changed in the meantime;
          // the destination root is always server-resolved.
          repoContentRootRevision ?? 0,
        );
        // The displayed status, SHA, and save baseline advance only after
        // the server confirms the write.
        setBaseSha(result.sha);
        // A write was confirmed (whether or not the draft changed while it
        // was held): the SHA label drops the "retained for the follow-up
        // save work" suffix.
        setSaveLanded(true);
        // Task 4.5: the status display advances to what the save wrote
        // (the server file's confirmed state, not the draft's).
        setPostStatus(statusForSave);
        if (draftGenRef.current === draftGenerationAtSave) {
          // The draft did not change while this save was in flight: confirm
          // the intended status, advance the serialization baseline, and
          // take the last-saved snapshot — the draft now equals the file.
          // Task 4.5: confirm the intended status to the saved value, so
          // the Details select and the status pill agree after a successful
          // save.
          setStatusDraft(statusForSave);
          // Task 4.5: the confirmed write becomes the serialization
          // baseline, so a later body-only save serializes from the file
          // that already carries the saved Details fields — never the
          // original bytes.
          setSerializationBase(nextContent);
          setLastSaved({
            title: newTitle,
            body,
            status: statusForSave,
            description: nextDescription,
            date: edits?.date ?? "",
            tags:
              edits?.tags ?? (lastSaved === null ? source.tags : lastSaved.tags),
          });
        }
        // The slug is the file's basename and is read-only in the editor;
        // the path is always preserved, so re-sync the field to the
        // confirmed basename (a no-op when it already matches).
        setSlugDraft(fileSlug);
        // When the draft changed while the save was held (the generation
        // advanced), the status confirmation, serialization baseline, and
        // last-saved snapshot above are deliberately skipped: the newer
        // draft's live state is preserved, the baseline stays where the
        // user's edit started from, so the newer edit is correctly shown
        // as unsaved and the next save serializes it.
        setSaveState("saved");
      } catch (err) {
        const apiDetail = err instanceof ApiError ? err.detail : null;
        setSaveState("error");
        setSaveError(apiDetail?.message ?? "Saving failed.");
        // Task 4.4: the failure banner's retry follows the server's own
        // envelope — only failures marked retryable may be retried — and
        // re-issues this save's PUT.
        setSaveErrorRetryable(apiDetail?.retryable === true);
        setRetryAction("save");
        if (apiDetail?.code === "SHA_CONFLICT") {
          // The server answered 409 with the file's current blob SHA. The
          // choice dialog opens; currentSha is carried for display only —
          // it is never adopted as the draft's expectedSha.
          const conflictDetail = apiDetail as ShaConflictErrorDetail;
          setConflict({
            currentSha:
              typeof conflictDetail.currentSha === "string"
                ? conflictDetail.currentSha
                : null,
          });
          setConflictWarning(true);
        } else if (apiDetail?.code === "REPO_NOT_ALLOWED") {
          // Write access revoked mid-edit: the editor becomes read-only —
          // Save, Publish, and any retry that would issue another write
          // are all unavailable; the article and unsaved text stay
          // visible.
          setWriteRevoked(true);
        }
      } finally {
        saveInFlightRef.current = false;
      }
    },
    [
      writeBlockedReason,
      csrfToken,
      saveState,
      conflict,
      title,
      serializationBase,
      postStatus,
      statusDraft,
      body,
      client,
      repoOwner,
      repoName,
      path,
      baseSha,
      description,
      baselineDescription,
      date,
      baselineDate,
      tags,
      baselineTags,
      fileSlug,
      lastSaved,
      source,
      repoContentRootRevision,
    ],
  );

  // Task 4.7: rename the article file to the proposed slug. The bytes are
  // unchanged — only the path moves (the server does one atomic commit).
  // Requirements: writing permitted, a valid proposed slug that differs from
  // the current one, no save/reload in flight, no conflict open, and a clean
  // article (a dirty one must be saved first so the rename never moves a file
  // that lacks the user's edits). On success the parent adopts the returned
  // path and blob SHA together (onRename), and the editor remounts from the
  // new handoff — the confirmed content, metadata, and inspector carry over.
  // On SHA_CONFLICT / FILE_EXISTS the slug proposal is retained
  // (pendingSlug) and the user is told exactly what collided; a reload of
  // the source does NOT resolve a destination collision. currentSha from a
  // stale rename is never adopted, and a lost success response is never
  // re-applied blindly — a retry reissues against the same source and the
  // server rejects it if the source has moved.
  const handleRename = useCallback(async () => {
    if (renameInFlightRef.current || saveInFlightRef.current) return;
    if (reloadingRef.current) return;
    if (conflict !== null) return;
    if (writeBlockedReason !== null || csrfToken === undefined) return;
    const proposed = slugDraft.trim();
    const validSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(proposed);
    if (!validSlug || proposed === fileSlug) return;
    if (dirty) {
      setRenameState("error");
      setRenameError(
        "Save the article before renaming it. Your slug change is kept — it will be applied after you save.",
      );
      return;
    }
    renameInFlightRef.current = true;
    setRenameState("renaming");
    setRenameError(null);
    // Task 4.7: record the binding the response must match before the
    // request goes out — the initiating repository, this editor instance,
    // the initiating path, and a fresh operation token. The parent stores
    // it and checks every field against the current editor and selection
    // before adopting the response.
    const repoKey = `${repoOwner}/${repoName}`;
    const operationToken = ++renameOperationSeqRef.current;
    onRenameStart?.({
      repoKey,
      editorInstanceId,
      initiatingPath: path,
      operationToken,
    });
    // Keep the directory and the .md extension; only the filename stem
    // (the slug) changes.
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const toPath = dir === "" ? `${proposed}.md` : `${dir}/${proposed}.md`;
    try {
      const result = await client.renameContent(
        repoOwner,
        repoName,
        path,
        toPath,
        baseSha,
        csrfToken,
        // No commit message for renames.
        undefined,
        // Stale-write token: the content-root revision observed with the
        // repository list (same contract as the save PUTs).
        repoContentRootRevision ?? 0,
      );
      // Adopt the returned blob SHA; the parent binds the response to this
      // article (`path`) and adopts the confirmed content (the bytes the
      // server moved — unchanged by the rename), so the remounted editor
      // shows the complete confirmed article, not the stale pre-rename
      // state. The editor remounts keyed by the new path, so future
      // Save/Publish/Reload and the preview images resolve against it.
      setRenameState("idle");
      setRenameError(null);
      setBaseSha(result.sha);
      // Bind the result to the initiating repository, path, this editor
      // instance, and operation token. The parent adopts it only when all
      // four still match the current editor and selection; a late result
      // for a different editor (even with the same path) is dropped.
      onRename?.(
        path,
        repoKey,
        editorInstanceId,
        operationToken,
        result.path,
        result.sha,
        serializationBase,
      );
    } catch (err) {
      const detail = err instanceof ApiError ? err.detail : null;
      setRenameState("error");
      if (detail?.code === "SHA_CONFLICT") {
        // The source changed since the client opened it (or a retry raced a
        // concurrent change): offer the same conflict choices as a save —
        // reload the current version (resyncing the SHA) and retry, or keep
        // editing. The currentSha from the stale rename is carried for
        // display only and never adopted; the rename is not re-issued.
        const conflictDetail = detail as ShaConflictErrorDetail;
        setConflict({
          currentSha:
            typeof conflictDetail.currentSha === "string"
              ? conflictDetail.currentSha
              : null,
        });
        setConflictWarning(true);
        setRenameError(null);
        setRenameState("idle");
      } else if (detail?.code === "FILE_EXISTS") {
        // A different file already occupies the destination slug: the rename
        // was not applied. Keep the attempted slug so the user can pick a
        // different one and retry — never overwrite the destination.
        setRenameError(
          `An article already uses the name "${toPath}". Choose a different slug — this article is unchanged.`,
        );
      } else if (detail?.code === "REPO_NOT_ALLOWED") {
        // Write access revoked mid-rename: the editor goes read-only; the
        // result is never adopted and no retry that would issue another
        // write survives.
        setWriteRevoked(true);
        setRenameError(
          "Write access to this repository was revoked. The rename was not applied.",
        );
      } else if (detail !== null && isSessionLost(detail)) {
        // The session is gone: never adopt the result; the user must
        // reconnect before any further rename.
        setRenameError("Your session ended — reconnect to continue.");
      } else {
        // The rename result is unknown (network failure, GITHUB_UNAVAILABLE,
        // or any other failure without a decisive detail): be truthful — do
        // not claim success or a definite failure. The attempted slug stays
        // available, and a retry re-validates against the source (the server
        // rejects it if the source has already moved).
        setRenameError(
          "The rename result is unknown — it may or may not have been applied. Go back to the article list to confirm, then retry or pick a new name if needed.",
        );
      }
    } finally {
      renameInFlightRef.current = false;
    }
  }, [
    renameInFlightRef,
    saveInFlightRef,
    reloadingRef,
    conflict,
    writeBlockedReason,
    csrfToken,
    slugDraft,
    fileSlug,
    dirty,
    client,
    repoOwner,
    repoName,
    path,
    baseSha,
    serializationBase,
    onRename,
    onRenameStart,
    editorInstanceId,
    repoContentRootRevision,
  ]);

  // Task 4.4: "Keep editing" closes the conflict dialog and preserves the
  // exact local title and body, the visible conflict warning, and the
  // original baseline SHA. Nothing is merged, and currentSha is never
  // adopted — no automatic retry either.
  const handleKeepEditing = useCallback(() => {
    setConflict(null);
    // Dismissal returns keyboard focus to a usable editor control.
    titleInputRef.current?.focus();
  }, []);

  // Task 4.4: the conflict dialog's explicit choice to replace the local
  // edits with the repository's current content. The read is re-issued
  // against the same article (the remote file may have changed again
  // since the 409); the returned content and its matching SHA are
  // adopted together, only after a successful read. A late response —
  // from a different article or repository, or after the editor
  // unmounted — never applies. If the reload fails, the dialog closes
  // but the draft and the conflict warning survive; nothing is merged or
  // retried automatically.
  const handleReload = useCallback(async () => {
    // A reload GET is already in flight (dialog Reload or the banner's
    // retry): never start a second one.
    if (reloadingRef.current) return;
    // Task 4.7: a rename is in flight — a reload must not race it (a reload
    // of the source does not resolve a destination collision, and reading
    // mid-rename would read a file whose path is in flux).
    if (renameInFlightRef.current) return;
    const seq = ++reloadSeqRef.current;
    const reloadOwner = repoOwner;
    const reloadRepo = repoName;
    const reloadPath = path;
    setReloading(true);
    reloadingRef.current = true;
    try {
      const remote = await client.readContent(
        reloadOwner,
        reloadRepo,
        reloadPath,
      );
      if (
        seq !== reloadSeqRef.current ||
        repoOwner !== reloadOwner ||
        repoName !== reloadRepo ||
        path !== reloadPath
      ) {
        // Stale response: a newer reload started, the article or
        // repository changed, or the editor unmounted. Never applied.
        return;
      }
      if (remote.type !== "file") {
        // Not a file read: not a successful read of the article — keep the
        // local draft and the conflict warning.
        setConflict(null);
        setSaveError(
          "The current version could not be read, so it was not loaded. Your edits are still here.",
        );
        setSaveErrorRetryable(false);
        setRetryAction("reload");
        return;
      }
      const remoteSource = parseEditorSource(remote.content);
      if (remoteSource.parseFailed) {
        // A file that no longer parses is not a successful read: keep the
        // local draft and the conflict warning.
        setConflict(null);
        setSaveError(
          "The current version could not be read, so it was not loaded. Your edits are still here.",
        );
        setSaveErrorRetryable(false);
        setRetryAction("reload");
        return;
      }
      // The read succeeded: the complete remote file becomes the editor's
      // new serialization baseline, adopted together with the SHA that
      // this read returned — the next save serializes from this file, so
      // remote-only front-matter changes survive it.
      const remoteStatus = remoteSource.status ?? "published";
      setTitle(remoteSource.title);
      setBody(remoteSource.body);
      setPostStatus(remoteStatus);
      // Task 4.5: the remote status also confirms to the intended status, so
      // the Details select and the status pill agree after a reload.
      setStatusDraft(remoteStatus);
      // Task 4.5: the remote file's Details fields replace the local
      // edits — the file on disk is the source of truth after a reload.
      setDescription(remoteSource.description);
      setDate(remoteSource.date);
      setTags(remoteSource.tags);
      setSlugDraft(fileSlug);
      setSerializationBase(remote.content);
      setBaseSha(remote.sha);
      setLastSaved({
        title: remoteSource.title,
        body: remoteSource.body,
        status: remoteStatus,
        description: remoteSource.description,
        date: remoteSource.date,
        tags: remoteSource.tags,
      });
      setConflict(null);
      setConflictWarning(false);
      setSaveError(null);
      setSaveErrorRetryable(false);
      setRetryAction("save");
      setSaveState("saved");
    } catch (err) {
      if (seq !== reloadSeqRef.current) return;
      // Reload failed: the dialog closes; the local draft and the
      // conflict warning survive untouched, and the banner announces
      // the read's own error. The banner's retry re-issues this GET —
      // never a PUT.
      setConflict(null);
      setSaveState("error");
      if (err instanceof ApiError) {
        setSaveError(err.detail.message);
        setSaveErrorRetryable(err.detail.retryable === true);
      } else {
        setSaveError("Reload failed.");
        setSaveErrorRetryable(false);
      }
      setRetryAction("reload");
    } finally {
      if (seq === reloadSeqRef.current) {
        reloadingRef.current = false;
        setReloading(false);
      }
    }
  }, [client, repoOwner, repoName, path, fileSlug]);

  // Minimum navigation protection (task 4.4 carries the full dialog): with
  // unsaved work, closing or reloading the browser window asks first.
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      // An unmounted editor must never let a late reload response apply:
      // reset the sequence so any in-flight response is stale.
      reloadSeqRef.current = 0;
    };
  }, []);

  // Shared unsaved-exit guard (task 4.3 follow-up): the editor's live
  // unsaved state is registered with the app, so every user-initiated
  // in-app exit that can unmount the editor — shell navigation, repository
  // selection, and Back — consults the same guard. The getter reads refs,
  // so the guard always sees the current dirty / save-in-flight state.
  // Unmounting (Back, navigation, session loss) deregisters, so no guard
  // ever survives an unmounted editor.
  useEffect(() => {
    const register = registerExitGuard;
    if (register === undefined) return;
    register(() => ({
      dirty: dirtyRef.current,
      inFlight: saveInFlightRef.current || renameInFlightRef.current,
    }));
    return () => register(null);
  }, [registerExitGuard]);

  // In-app "Back to articles": a user-initiated exit — the shared
  // unsaved-exit guard confirms before unsaved work is discarded, and an
  // in-flight save is never abandoned even if the user confirms.
  const onBackClick = () => {
    if (
      !confirmUnsavedExit({
        dirty: dirtyRef.current,
        inFlight: saveInFlightRef.current || renameInFlightRef.current,
      })
    ) {
      return;
    }
    onBack();
  };

  const onInspectorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isOverlay || !inspectorOpen) return;
    const root = inspectorRef.current;
    if (root === null) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setInspector(false, true);
      return;
    }
    if (event.key !== "Tab") return;
    const focusables = inspectorFocusables(root);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className={`article-editor${
        focusFree ? " article-editor--focus-free" : ""
      }`}
      onKeyDown={handleEditorKeyDown}
    >
      {inspectorOpen && isOverlay && !focusFree ? (
        // Full-viewport modal backdrop: sits between the shell (z <= 50)
        // and the inspector panel (z 100) and absorbs every pointer event
        // aimed at the editor or shell behind the open dialog. Dismissal
        // stays on Escape / Close / the trigger, matching the panel's
        // existing controls.
        <div className="article-editor-inspector-backdrop" aria-hidden="true" />
      ) : null}
      <header className="article-editor-header">
        <button
          type="button"
          className="article-editor-back"
          ref={backRef}
          onClick={onBackClick}
        >
          ← Back to articles
        </button>
        <nav className="article-editor-crumbs" aria-label="Breadcrumb">
          <span className="article-editor-crumb">Articles</span>
          <span className="article-editor-crumb-sep" aria-hidden="true">
            /
          </span>
          <h1
            id="article-editor-heading"
            className="article-editor-crumb-title"
            title={displayTitle}
          >
            {displayTitle}
          </h1>
        </nav>
        {postStatus !== null && (
          <span
            className={`article-editor-status-pill article-editor-status-pill--${postStatus}`}
          >
            {postStatus === "draft" ? "Draft" : "Published"}
          </span>
        )}
        {/* Task 4.3: the honest save-status line is live — announced while a
            save is in flight, on success, and (with the error banner) on
            failure. Read-only state stays announced with its reason. */}
        <p
          className={`article-editor-save-status${
            writeBlockedReason !== null
              ? " article-editor-save-status--readonly"
              : saveState === "saving"
                ? " article-editor-save-status--saving"
                : saveState === "error"
                  ? " article-editor-save-status--error"
                  : dirty
                    ? " article-editor-save-status--dirty"
                    : saveState === "saved"
                      ? " article-editor-save-status--saved"
                      : ""
          }`}
          role="status"
        >
          {writeBlockedReason !== null
            ? `Read-only — ${writeBlockedReason}`
            : saveState === "saving"
              ? "Saving…"
              : saveState === "error"
                ? conflictWarning
                  ? "This file changed since you opened it."
                  : "Save failed."
                : dirty
                  ? "Unsaved changes"
                  : saveState === "saved"
                    ? "Saved ✓"
                    : "All changes saved."}
        </p>
        <div className="article-editor-header-actions">
          {/* Write/Preview toggle (task 4.2): the header's Preview control
              becomes a segmented control. Write shows the read-only source
              canvas; Preview renders the same body through the sanitized
              pipeline (marked → DOMPurify allowlist) into a dedicated
              scoped element. Toggling never mutates content or blob SHA. */}
          <div
            className="article-editor-mode"
            role="group"
            aria-label="Editor view mode"
          >
            <button
              type="button"
              className="article-editor-mode-button"
              aria-pressed={viewMode === "write"}
              onClick={() => setViewMode("write")}
            >
              Write
            </button>
            <button
              type="button"
              className="article-editor-mode-button"
              aria-pressed={viewMode === "preview"}
              onClick={() => setViewMode("preview")}
            >
              Preview
            </button>
            {/* Task 4.5: focus-free writing mode — the inspector is hidden
                and focus returns to the editor. The inspector's open/closed
                state and selected tab are preserved, so exiting focus-free
                (Esc or Ctrl/Cmd+Shift+D) restores it exactly as it was. */}
            <button
              type="button"
              className="article-editor-mode-button"
              aria-pressed={focusFree}
              title="Focus-free writing: hide the inspector. Ctrl/Cmd+Shift+D toggles; Esc exits."
              onClick={() => setFocusFree(!focusFree)}
            >
              Focus
            </button>
          </div>
          <span className="article-editor-publish-split">
            {/* Task 4.3: Save retains the current draft/published status;
                the PUT carries the latest server-returned blob SHA as
                expectedSha and the CSRF token in X-CSRF-Token. Both
                controls disable while a save is in flight (no duplicate
                submissions) and whenever writing is blocked. */}
            <button
              type="button"
              className="article-editor-save"
              onClick={() => void handleSave("save")}
              disabled={
                !canEdit ||
                saveState === "saving" ||
                conflict !== null ||
                reloading ||
                renameState === "renaming"
              }
              title={
                canEdit
                  ? "Save the article, keeping its current status."
                  : (writeBlockedReason ?? undefined)
              }
            >
              Save
            </button>
            <button
              type="button"
              className="article-editor-publish-primary"
              onClick={() => void handleSave("publish")}
              disabled={
                !canEdit ||
                saveState === "saving" ||
                conflict !== null ||
                reloading ||
                renameState === "renaming"
              }
              title={
                canEdit
                  ? "Save the article with published status."
                  : writeBlockedReason ?? undefined
              }
            >
              Publish
            </button>
            {/* Advanced publishing options remain a later task. */}
            <button
              type="button"
              className="article-editor-publish-caret"
              disabled
              aria-label="More publishing options (arrive in a later update)"
              title="Publishing options arrive in a later update."
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M4 6l4 4 4-4" />
              </svg>
            </button>
          </span>
          <button
            type="button"
            className="article-editor-inspector-toggle"
            ref={inspectorToggleRef}
            aria-expanded={inspectorOpen}
            aria-controls={inspectorId}
            onClick={() => setInspector(!inspectorOpen, false)}
          >
            {inspectorOpen ? "Hide inspector" : "Show inspector"}
          </button>
        </div>
      </header>

      {/* Task 4.3/4.4: announced failure with a retry only when the
          server's envelope marks the failure retryable. The edits remain
          in the title/canvas state — no refetch ever replaces them. */}
      {saveState === "error" && saveError !== null && (
        <div className="article-editor-save-error" role="alert">
          <span>{saveError}</span>
          {saveErrorRetryable && (
            <button
              type="button"
              className="article-editor-save-retry"
              // While this retry's reload GET is in flight, a second click
              // would start a duplicate reload; the handler guard repeats
              // this for the save path too.
              disabled={reloading}
              onClick={() => {
                // The retry repeats the action that failed: a failed save
                // retries its PUT; a failed reload retries its GET.
                if (retryAction === "reload") {
                  void handleReload();
                } else {
                  void handleSave(lastSaveModeRef.current);
                }
              }}
            >
              {retryAction === "reload" ? "Reload" : "Try again"}
            </button>
          )}
        </div>
      )}

      {/* Task 4.4: the 409 SHA_CONFLICT choice. "This file changed since
          you opened it." — Reload is the explicit choice to replace the
          local edits with the repository's current content (content and
          SHA adopted together after a successful read); Keep editing
          retains the exact local draft with this warning and the
          original baseline SHA. There is no automatic merge, overwrite,
          or background retry. */}
      {conflict !== null && (
        <div
          className="article-editor-conflict"
          role="alertdialog"
          aria-labelledby={conflictTitleId}
          aria-describedby={conflictDescId}
        >
          <p
            id={conflictTitleId}
            className="article-editor-conflict-title"
          >
            This file changed since you opened it
          </p>
          <p id={conflictDescId} className="article-editor-conflict-desc">
            The copy you are editing is older than the one in the
            repository. Reload to replace your edits with the repository&apos;s
            current version, or keep editing your local copy.
          </p>
          {conflict.currentSha !== null && (
            <p className="article-editor-conflict-sha">
              Repository version: {conflict.currentSha}
            </p>
          )}
          <div className="article-editor-conflict-actions">
            <button
              type="button"
              className="article-editor-conflict-keep"
              ref={keepEditingRef}
              onClick={handleKeepEditing}
              disabled={saveState === "saving" || reloading}
            >
              Keep editing
            </button>
            <button
              type="button"
              className="article-editor-conflict-reload"
              onClick={() => void handleReload()}
              disabled={saveState === "saving" || reloading}
            >
              {reloading ? "Reloading…" : "Reload"}
            </button>
          </div>
        </div>
      )}

      {/* Task 6.1: the Insert Image dialog (design §8). Upload and From
          repository stay visibly unavailable until the image-management API
          exists; From URL inserts portable `![alt](url)` Markdown into the
          unsaved draft only — never a save, publish, or repository write. */}
      <InsertImageDialog
        open={imageDialogOpen}
        onCancel={closeImageDialog}
        onInsert={insertImageFromDialog}
      />

      <div
        className={`article-editor-grid${
          inspectorOpen ? "" : " article-editor-grid--collapsed"
        }`}
      >
        <div className="article-editor-main">
          <div className="article-editor-title-block">
            <label className="article-editor-title-label" htmlFor={titleId}>
              Title
            </label>
            <input
              id={titleId}
              className="article-editor-title-input"
              type="text"
              ref={titleInputRef}
              value={title}
              placeholder="Untitled"
              readOnly={!canEdit}
              disabled={saveState === "saving" || reloading || renaming}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          {viewMode === "preview" ? (
            // Preview mode (task 4.2): the body rendered through the
            // sanitized pipeline (marked → DOMPurify allowlist) into a
            // dedicated scoped element. Task 4.3: it tracks the current
            // unsaved body, not the last-saved content. Raw Markdown and
            // marked's unsanitized output never reach innerHTML.
            <div className="article-editor-preview">
              <MarkdownPreview
                markdown={body}
                repoOwner={repoOwner}
                repoName={repoName}
                repoContentRoot={repoContentRoot}
                articlePath={path}
              />
            </div>
          ) : (
            <>
              <div
                className="article-editor-toolbar"
                role="toolbar"
                aria-label="Formatting shortcuts"
              >
                <button
                  type="button"
                  className="article-editor-tool"
                  disabled={
                    !canEdit ||
                    viewMode !== "write" ||
                    saveState === "saving" ||
                    reloading ||
                    renaming
                  }
                  title={
                    canEdit
                      ? "Wrap the selection in **bold** markers (Ctrl/Cmd+B)."
                      : (writeBlockedReason ?? undefined)
                  }
                  onClick={() => applyFormat("bold")}
                >
                  Bold
                </button>
                <button
                  type="button"
                  className="article-editor-tool"
                  disabled={
                    !canEdit ||
                    viewMode !== "write" ||
                    saveState === "saving" ||
                    reloading ||
                    renaming
                  }
                  title={
                    canEdit
                      ? "Wrap the selection in *italic* markers (Ctrl/Cmd+I)."
                      : (writeBlockedReason ?? undefined)
                  }
                  onClick={() => applyFormat("italic")}
                >
                  Italic
                </button>
                <button
                  type="button"
                  className="article-editor-tool"
                  disabled={
                    !canEdit ||
                    viewMode !== "write" ||
                    saveState === "saving" ||
                    reloading ||
                    renaming
                  }
                  title={
                    canEdit
                      ? "Turn the selection into a link (Ctrl/Cmd+K)."
                      : (writeBlockedReason ?? undefined)
                  }
                  onClick={insertLink}
                >
                  Insert Link
                </button>
                <button
                  type="button"
                  className="article-editor-tool"
                  ref={insertImageButtonRef}
                  disabled={
                    !canEdit ||
                    viewMode !== "write" ||
                    saveState === "saving" ||
                    reloading ||
                    conflict !== null ||
                    renaming
                  }
                  title={
                    canEdit
                      ? "Insert an image from a URL."
                      : (writeBlockedReason ?? undefined)
                  }
                  onClick={openImageDialog}
                >
                  Insert Image
                </button>
              </div>
              <textarea
                ref={canvasRef}
                className="article-editor-canvas"
                value={body}
                readOnly={!canEdit}
                disabled={saveState === "saving" || reloading || renaming}
                rows={18}
                aria-label={`Markdown source for ${path} in ${repoName}`}
                onChange={(event) => setBody(event.target.value)}
              />
            </>
          )}
          {source.parseFailed && (
            <p className="article-editor-parse-note">
              Its front matter could not be read — the canvas shows the file
              exactly as stored.
            </p>
          )}
        </div>

        <section
          id={inspectorId}
          ref={inspectorRef}
          className="article-editor-inspector"
          role={isOverlay ? "dialog" : "complementary"}
          aria-label="Article inspector"
          aria-modal={isOverlay ? true : undefined}
          // Task 4.5: focus-free mode hides the inspector entirely (it is
          // not a dialog then), so the editor fills the viewport.
          hidden={focusFree || !inspectorOpen}
          onKeyDown={onInspectorKeyDown}
        >
          <div className="article-editor-inspector-top">
            <h2 className="article-editor-inspector-title">Inspector</h2>
            <button
              type="button"
              className="article-editor-inspector-close"
              onClick={() => setInspector(false, true)}
            >
              Close
            </button>
          </div>
          <div
            className="article-editor-inspector-tabs"
            role="tablist"
            aria-label="Inspector sections"
          >
            <button
              type="button"
              role="tab"
              id={`${detailsPanelId}-tab`}
              aria-selected={inspectorTab === "details"}
              aria-controls={detailsPanelId}
              onClick={() => setInspectorTab("details")}
            >
              Details
            </button>
            <button
              type="button"
              role="tab"
              id={`${seoPanelId}-tab`}
              aria-selected={inspectorTab === "seo"}
              aria-controls={seoPanelId}
              onClick={() => setInspectorTab("seo")}
            >
              SEO
            </button>
            <button
              type="button"
              role="tab"
              id={`${optionsPanelId}-tab`}
              aria-selected={inspectorTab === "options"}
              aria-controls={optionsPanelId}
              onClick={() => setInspectorTab("options")}
            >
              Options
            </button>
          </div>
          <div
            role="tabpanel"
            id={detailsPanelId}
            aria-label="Details"
            aria-labelledby={`${detailsPanelId}-tab`}
            hidden={inspectorTab !== "details"}
          >
            {/* Task 4.5 (design §5.4 inspector Details, MVP): the Details
             * fields are the front-matter surface the server persists —
             * status, description, date, slug, tags, and the (still
             * disabled) featured-image control. Title lives in the header. */}
            <div className="article-editor-field">
              <label className="article-editor-label" htmlFor="article-editor-status">
                Status
              </label>
              <select
                id="article-editor-status"
                className="article-editor-input"
                value={statusDraft ?? postStatus ?? ""}
                onChange={(e) => setStatusDraft(e.target.value as "draft" | "published")}
                disabled={!canEdit || saveState === "saving" || reloading || renaming}
              >
                <option value="" disabled>
                  {postStatus === null ? "Status unknown — front matter unreadable" : "Choose status"}
                </option>
                <option value="draft">Draft</option>
                <option value="published">Published</option>
              </select>
            </div>

            <div className="article-editor-field">
              <label className="article-editor-label" htmlFor="article-editor-description">
                Description
              </label>
              <input
                id="article-editor-description"
                className="article-editor-input"
                type="text"
                value={description}
                placeholder="Add a description"
                onChange={(e) => setDescription(e.target.value)}
                disabled={!canEdit || saveState === "saving" || reloading || renaming}
              />
            </div>

            <div className="article-editor-field">
              <label className="article-editor-label" htmlFor="article-editor-date">
                Article date
              </label>
              <input
                id="article-editor-date"
                className="article-editor-input"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                disabled={!canEdit || saveState === "saving" || reloading || renaming}
              />
            </div>

            <div className="article-editor-field">
              <label className="article-editor-label" htmlFor="article-editor-slug">
                Slug
              </label>
              <RenameControl
                slug={slugDraft}
                onSlugChange={setSlugDraft}
                fileSlug={fileSlug}
                canEdit={canEdit}
                canRename={onRename !== undefined}
                renameState={renameState}
                onRename={() => {
                  void handleRename();
                }}
                onGenerateSlug={() => setSlugDraft(generateSlug(title))}
                saving={saveState === "saving"}
                reloading={reloading}
                conflictOpen={conflict !== null}
                renameError={renameError}
              />
            </div>

            <div className="article-editor-field">
              <span className="article-editor-label" id="article-editor-tags-label">
                Tags
              </span>
              <div
                className="article-editor-tag-list"
                aria-labelledby="article-editor-tags-label"
              >
                {tags.map((tag, index) => (
                  <span
                    key={`${tag}-${index}`}
                    className="article-editor-tag-pill"
                  >
                    {tag}
                    <button
                      type="button"
                      className="article-editor-tag-remove"
                      aria-label={`Remove tag ${tag}`}
                      disabled={!canEdit || saveState === "saving" || reloading || renaming}
                      onClick={() =>
                        setTags((current) => current.filter((_, i) => i !== index))
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <input
                className="article-editor-input"
                type="text"
                value={tagDraft}
                placeholder="Add a tag (Enter to add)"
                aria-label="Add a tag"
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key !== "Enter" ||
                    !canEdit ||
                    saveState === "saving" ||
                    reloading ||
                    renaming
                  )
                    return;
                  const candidate = tagDraft.trim();
                  if (!candidate) return;
                  setTags((current) =>
                    current.some((t) => t.toLowerCase() === candidate.toLowerCase())
                      ? current
                      : [...current, candidate],
                  );
                  setTagDraft("");
                }}
                disabled={!canEdit || saveState === "saving" || reloading || renaming}
              />
            </div>

            {/* Featured image: the image API does not exist yet, so this
             * control is clearly disabled (design §5.4) rather than
             * faking upload affordances. */}
            <div className="article-editor-field">
              <span className="article-editor-label">Featured image</span>
              <div
                className="article-editor-featured-image"
                role="img"
                aria-label="Featured image placeholder — image upload is not available yet"
              >
                <span className="article-editor-featured-image-label">
                  Available when image upload is available
                </span>
              </div>
            </div>
          </div>
          <div
            role="tabpanel"
            id={seoPanelId}
            aria-label="SEO"
            aria-labelledby={`${seoPanelId}-tab`}
            hidden={inspectorTab !== "seo"}
          >
            <p className="article-editor-inspector-placeholder">
              SEO fields arrive in a later update.
            </p>
          </div>
          <div
            role="tabpanel"
            id={optionsPanelId}
            aria-label="Options"
            aria-labelledby={`${optionsPanelId}-tab`}
            hidden={inspectorTab !== "options"}
          >
            <p className="article-editor-inspector-placeholder">
              Options arrive in a later update.
            </p>
          </div>
        </section>
      </div>

      {/* Task 4.3: the displayed SHA is the latest server-returned blob SHA
          (the handoff SHA at first, every confirmed save's result after) —
          it is the expectedSha for the next save and advances only on a
          confirmed write. */}
      <span
        className="article-editor-sha"
        aria-label={`Latest blob SHA ${baseSha}`}
      >
        {saveLanded || lastSaved !== null
          ? `Blob SHA ${baseSha}`
          : `Blob SHA ${baseSha} — retained for the follow-up save work.`}
      </span>
    </div>
  );
}

export function ArticleList({
  client,
  session,
  registerExitGuard,
}: ArticleListProps) {
  // The Articles screen renders only when a live connected session exists
  // (App's render gate), so by the time this component is mounted the
  // repositories have either loaded or will; no selection simply means the
  // shared provider has not settled on a repository yet.
  const {
    status: repositoryStatus,
    repositories,
    detail: repositoryError,
    selected,
    canWrite,
    writeDeniedReason,
    retry,
  } = useRepository();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [sortOrder, setSortOrder] = useState<ArticleSortOrder>("newest");
  const [filter, setFilter] = useState<ArticleFilter>("all");
  const [query, setQuery] = useState("");
  const requestIdRef = useRef(0);
  const tabId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const prevSelectionKeyRef = useRef<string | null>(null);

  // Task 3.3: New Article create flow.
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [formTitle, setFormTitle] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formDate, setFormDate] = useState(todayIso);
  const [createFormBusy, setCreateFormBusy] = useState(false);
  const createBusyRef = useRef(false);
  // Generation guard for in-flight create responses: a repository switch
  // or session loss (both handled by the reset effect below) bumps this,
  // voiding any outstanding create so its late success or error can never
  // open the editor, surface an error, or refresh the list for a
  // repository the user has left. The request itself cannot be canceled
  // once sent — a response the server accepted still lands; only its
  // stale UI effects are dropped.
  const createGenRef = useRef(0);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  // Task 3.3: edit flow. Task 4.1: editor layout (replaces the minimal
  // editor entry).
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [editBusyFor, setEditBusyFor] = useState<string | null>(null);
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const editGenRef = useRef(0);
  // Task 4.7: rename. The editor reports a successful rename with the
  // initiating repository, article path, editor instance, operation token,
  // returned path, blob SHA, and confirmed content (the bytes the server
  // moved — unchanged by the rename). The parent adopts it only when all
  // four binding fields still match the current editor and selection, so a
  // late response for a different repository, path, editor instance, or
  // superseded operation is dropped — even when the reopened article has the
  // same path. On adoption the editor handoff advances (the editor remounts
  // keyed by the new path showing the complete confirmed article, and future
  // Save/Publish/Reload + the preview images target it) and the renamed
  // article's list row moves to the new path (title/status carry over).
  const editorRef = useRef<EditorDraft | null>(null);
  editorRef.current = editor;
  const selectedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    selectedKeyRef.current =
      selected !== null ? `${selected.owner}/${selected.name}` : null;
  }, [selected]);
  // Task 4.7: the binding the current in-flight rename must match before its
  // response is adopted — recorded at rename start (onRenameStart) and
  // cleared on adoption or rejection.
  const pendingRenameRef = useRef<RenameStartBinding | null>(null);
  // Task 4.7: monotonic editor-instance counter — bumped whenever a fresh
  // draft opens (or a rename remounts) so a rename response can only be
  // adopted by the editor instance that initiated it.
  const editorInstanceSeqRef = useRef(0);
  const handleRenameStart = useCallback((binding: RenameStartBinding) => {
    pendingRenameRef.current = binding;
  }, []);
  const handleEditorRename = useCallback(
    (
      initiatingPath: string,
      repoKey: string,
      editorInstanceId: number,
      operationToken: number,
      newPath: string,
      newSha: string,
      content: string,
    ) => {
      // Task 4.7: bind the response to the rename that initiated it. A stale
      // response (older operation, closed editor, or different repository) is
      // dropped; the pending binding is cleared only when the dropped response
      // belongs to the current operation, so a stale response from an older
      // rename leaves a newer rename's binding untouched.
      const decision = decideRenameAdoption({
        pending: pendingRenameRef.current,
        response: {
          operationToken,
          repoKey,
          editorInstanceId,
          initiatingPath,
        },
        currentEditor: editorRef.current,
        selectedRepoKey: selectedKeyRef.current,
      });
      if (decision.kind === "drop") {
        if (decision.clearBinding) {
          pendingRenameRef.current = null;
        }
        return;
      }
      // Adopt: the editor that initiated this rename is still mounted.
      // Advance its handoff (path, blob SHA, confirmed content) and bump its
      // instance so the remount is a fresh identity.
      pendingRenameRef.current = null;
      const nextInstanceId = ++editorInstanceSeqRef.current;
      setEditor((prev) =>
        prev === null ||
        prev.path !== initiatingPath ||
        prev.instanceId !== editorInstanceId
          ? prev
          : {
              ...prev,
              path: newPath,
              sha: newSha,
              content,
              instanceId: nextInstanceId,
            },
      );
      setState((prev) => {
        if (prev.kind !== "ready") return prev;
        const rows = prev.rows.map((row) =>
          row.path === initiatingPath ? { ...row, path: newPath } : row,
        );
        return { ...prev, rows };
      });
    },
    [],
  );

  // Task 3.5: row primary-action elements in display order — arrow keys
  // move focus between the currently visible rows, and "Back to articles"
  // restores focus to the originating row (or a sensible Articles control).
  const rowActionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const backFocusRef = useRef<
    { kind: "row"; path: string } | { kind: "fallback" } | null
  >(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(() => {
    if (selected === null) return;
    const repoKey = `${selected.owner}/${selected.name}`;
    const requestId = ++requestIdRef.current;
    setState({ kind: "loading" });
    void (async () => {
      try {
        // List the configured content root first — a repository-wide step.
        // If the listing itself fails, the whole list is unavailable: an
        // honest error, never a partial list presented as complete.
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
        // Read + parse each file independently. One file that cannot be
        // read (a network error, or not a file) or that has invalid front
        // matter becomes a warning naming the file — the other files still
        // render, so a single bad file never hides the rest of the list.
        // Revoked access (REPO_NOT_ALLOWED) re-throws so the outer catch
        // surfaces it as the distinct repository-wide revoked banner.
        const perFile = await Promise.all(
          mdFiles.map(async (child) => {
            let file;
            try {
              file = await client.readContent(selected.owner, selected.name, child.name);
            } catch (err) {
              if (
                err instanceof ApiError &&
                (err.detail.code === "REPO_NOT_ALLOWED" ||
                  err.detail.code === "UNAUTHORIZED")
              ) {
                // Revoked (403) or session-gone (401): repository-wide
                // authentication errors — never swallowed into a per-file
                // warning (the session-loss / revoked path must see them).
                throw err;
              }
              // A per-file read failure is an honest warning that names the
              // file. The copy is fixed and safe: it omits the raw exception
              // message and any file contents.
              return {
                kind: "warning" as const,
                path: child.name,
                message: `${child.name} could not be read (the file is unavailable).`,
              };
            }
            if (file.type !== "file") {
              return {
                kind: "warning" as const,
                path: child.name,
                message: `Could not read ${child.name}: not a Markdown file.`,
              };
            }
            try {
              const row = parseArticleRow(child.name, file.content);
              return { kind: "row" as const, path: child.name, row };
            } catch (err) {
              if (err instanceof InvalidFrontMatterError) {
                // Safe copy: the warning names the file and gives a fixed
                // reason. The raw parser exception message is omitted — it is
                // technical and may change; only the stable user-facing copy
                // (file name + reason) is shown.
                return {
                  kind: "warning" as const,
                  path: child.name,
                  message: `${child.name} could not be read (its front matter is invalid).`,
                };
              }
              throw err; // unexpected: repository-wide
            }
          }),
        );
        if (requestId !== requestIdRef.current) return; // repository switched
        const rows = perFile.filter((r) => r.kind === "row").map((r) => r.row);
        const warnings = perFile
          .filter(
            (r): r is { kind: "warning"; path: string; message: string } =>
              r.kind === "warning",
          )
          .map((r) => ({ path: r.path, message: r.message }));
        setState({ kind: "ready", rows, warnings, repoKey });
      } catch (err) {
        if (requestId !== requestIdRef.current) return; // repository switched
        if (err instanceof ApiError && err.detail.code === "REPO_NOT_ALLOWED") {
          // Access to this repository was revoked mid-session: a distinct
          // banner explains why and offers the reconnect action — and no
          // rows (old or partial) are ever shown under it (task 3.4,
          // design §5.2).
          setState({ kind: "revoked", repoKey });
          return;
        }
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
      editGenRef.current += 1; // invalidate any in-flight Edit read
      createGenRef.current += 1; // invalidate any in-flight create
      setEditor(null);
      setCreateFormOpen(false);
      setFieldError(null);
      setCreateError(null);
      setEditNotice(null);
      setEditBusyFor(null);
      return;
    }
    const key = `${selected.owner}/${selected.name}`;
    if (key !== prevSelectionKeyRef.current) {
      // First selection or repository changed: start from a clean filter
      // and query so the new repository's list is never shown with
      // another repository's results or counts — and close any open create
      // form or editor, so no stale response or entered values can ever
      // belong to the new selection.
      prevSelectionKeyRef.current = key;
      setFilter("all");
      setQuery("");
      editGenRef.current += 1;
      createGenRef.current += 1;
      setEditor(null);
      setCreateFormOpen(false);
      setFieldError(null);
      setCreateError(null);
      setEditNotice(null);
      setEditBusyFor(null);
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
  // The editor's draft belongs to the repository it was opened in. Between
  // a repository switch and the reset effect above (which closes the
  // editor), there is one render where the selection has already moved on:
  // rendering the editor in that frame would rewrite the draft's preview
  // image sources against the new repository and fire a request for it.
  // The list renders instead (with the stale-state skeleton), and the
  // editor renders only while its repository is the current selection
  // (task 4.2 review: no image request for a repository the user is
  // leaving).
  const editorActive =
    editor !== null && selectionKey !== null && editor.repoKey === selectionKey;

  // Task 3.4: exactly the renders in which the bounded skeleton is visible
  // — a fresh load of the selected repository, or a previous repository's
  // settled state (rows, error, or revoked) masked as stale behind it.
  // While that content is in flight the Articles region reports itself
  // busy, so assistive technology is aware the list is still loading; the
  // attribute clears as soon as the current repository settles into
  // whatever state that is (design §5.2).
  const showingSkeleton =
    repositoryStatus === "ready" &&
    selected !== null &&
    (state.kind === "loading" || stateStale);

  // Tab counts derive from the loaded rows only (task 3.2) and are shown
  // only while a ready, non-stale state is presented.
  const tabCounts = useMemo(() => {
    const rows = state.kind === "ready" ? state.rows : [];
    const draft = rows.filter((row) => row.status === "draft").length;
    return { all: rows.length, draft, published: rows.length - draft };
  }, [state]);

  // Task 3.3: write authorization. The RepositoryProvider's canWrite is the
  // single authoritative source — preview, read-only, unselected, loading,
  // error, and disconnected states all deny it (with their reasons). A
  // connected session without a usable CSRF token also denies: the token
  // travels exclusively in the X-CSRF-Token header, so a create can never
  // be issued without one (the client fails closed before the request).
  // Task 3.4: a revoked repository (REPO_NOT_ALLOWED on the content read)
  // also denies create while that state is presented — a read error must
  // never turn into write permission, even when canWrite is still true
  // from the (stale) repository list.
  const csrfToken =
    session !== undefined && session.connected === true
      ? session.csrfToken
      : undefined;
  const stateRevoked = state.kind === "revoked" && !stateStale;
  const canCreate = canWrite && csrfToken !== undefined && !stateRevoked;
  const createDeniedReason: string | null = stateRevoked
    ? "Repository access was revoked — reconnect to create articles."
    : canWrite
      ? csrfToken === undefined
        ? "Creating articles requires a connected session with write access."
        : null
      : writeDeniedReason;

  const onSubmitCreate = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      // Duplicate-submission guard: a second submit while one is in flight
      // is ignored, so at most one create request is ever issued.
      if (createBusyRef.current) return;
      // Re-check authorization at submit time (the form only renders when
      // it is authorized; this guards against a race).
      if (selected === null || !canWrite || csrfToken === undefined) return;
      const title = formTitle.trim();
      if (title === "") {
        setFieldError("Enter a title for the article.");
        return;
      }
      const relativePath = `${generateSlug(title)}.md`;
      const pathCheck = validateContentPath(
        selected.contentRoot,
        relativePath,
        "file",
      );
      if (!pathCheck.ok) {
        setFieldError(
          "This title doesn't produce a valid file name. Try another title.",
        );
        return;
      }
      let frontMatter: string;
      try {
        // The shared front-matter builder is the single serialization rule.
        frontMatter = buildFrontMatter({
          title,
          description: formDesc.trim() !== "" ? formDesc.trim() : undefined,
          date: formDate,
          status: "draft",
        });
      } catch {
        setFieldError("Enter a valid date in YYYY-MM-DD format.");
        return;
      }
      const content = `${frontMatter}\n# ${title}\n`;
      createBusyRef.current = true;
      setCreateFormBusy(true);
      setFieldError(null);
      setCreateError(null);
      // Capture this create's generation: a repository switch or session
      // loss bumps createGenRef before the response settles, and the
      // stale success/error is dropped below (the in-flight request
      // itself cannot be canceled once sent).
      const createGeneration = ++createGenRef.current;
      client
        .createContent(
          selected.owner,
          selected.name,
          pathCheck.relativePath,
          content,
          csrfToken,
          `Create draft "${title}"`,
          // Stale-write token: the content-root revision observed with the
          // repository list (same contract as the save PUTs).
          selected.contentRootRevision ?? 0,
        )
        .then((created) => {
          // Stale-response guard: if the user switched repositories or
          // lost the session while this create was in flight, drop the
          // late success — never open the editor or refresh the list for
          // the repository the user has left.
          if (createGeneration !== createGenRef.current) return;
          // Only a successful 201 creates anything: open the editor on the
          // new file with the server-returned SHA and refresh the list.
          setCreateFormOpen(false);
          setFormTitle("");
          setFormDesc("");
          setFormDate(todayIso());
          setEditor({
            path: created.path,
            content,
            sha: created.sha,
            title,
            originPath: created.path,
            repoKey: `${selected.owner}/${selected.name}`,
            instanceId: ++editorInstanceSeqRef.current,
          });
          load();
        })
        .catch((err: unknown) => {
          // A stale error belongs to the repository the user has left —
          // never surface it in the current view.
          if (createGeneration !== createGenRef.current) return;
          const detail = detailFromError(err);
          if (detail.code === "FILE_EXISTS") {
            // The 409 is a field error next to the title input; the entered
            // values are retained (the form stays open with its values).
            setFieldError(
              `An article already exists at "${relativePath}". Choose a different title.`,
            );
          } else {
            // Safe, actionable copy for every other failure (session and
            // permission failures included — the server's own message).
            setCreateError(detail.message);
          }
        })
        .finally(() => {
          createBusyRef.current = false;
          setCreateFormBusy(false);
        });
    },
    [selected, canWrite, csrfToken, formTitle, formDesc, formDate, client, load],
  );

  const openEdit = useCallback(
    (row: ArticleRow) => {
      if (selected === null) return;
      const key = `${selected.owner}/${selected.name}`;
      const generation = ++editGenRef.current;
      setEditBusyFor(row.path);
      setEditNotice(null);
      client
        .readContent(selected.owner, selected.name, row.path)
        .then((result) => {
          // Stale-response guard: a newer selection (another Edit while this
          // one was in flight), a repository switch, or a session loss
          // (the reset effect bumps the generation) voids the result — the
          // editor never opens with a stale response.
          if (generation !== editGenRef.current) return;
          if (selectedKeyRef.current !== key) return;
          if (result.type === "file") {
            // Hand the real content AND the actual blob SHA to the editor
            // entry (the SHA is retained in state for the phase-4 save).
            setCreateFormOpen(false);
            setEditor({
              path: row.path,
              content: result.content,
              sha: result.sha,
              title: row.title,
              originPath: row.path,
              repoKey: key,
              instanceId: ++editorInstanceSeqRef.current,
            });
          } else {
            setEditNotice(
              `"${row.path}" is a folder, not a file — there is nothing to edit.`,
            );
          }
        })
        .catch((err: unknown) => {
          if (generation !== editGenRef.current) return;
          if (selectedKeyRef.current !== key) return;
          // Safe, actionable copy (session and permission failures included).
          setEditNotice(detailFromError(err).message);
        })
        .finally(() => {
          if (generation === editGenRef.current) setEditBusyFor(null);
        });
    },
    [selected, client],
  );

  // Task 3.5: "Back to articles" restores focus to the row the editor was
  // opened from, when it is still among the visible rows; otherwise to the
  // first visible row, or the search field when no row is visible.
  const handleBack = useCallback(() => {
    const origin = editor?.originPath ?? null;
    backFocusRef.current =
      origin !== null ? { kind: "row", path: origin } : { kind: "fallback" };
    setEditor(null);
    // Re-list so "the originating row still exists" is judged against a
    // fresh listing — the list may have changed while the editor was
    // open. The focus handoff below waits for this refresh to settle.
    void load();
  }, [editor, load]);

  // The list may still be refreshing when "Back to articles" is pressed
  // (a post-create re-list is in flight), so the focus handoff waits for
  // the list to settle before restoring focus.
  useEffect(() => {
    const target = backFocusRef.current;
    if (target === null || editor !== null) return;
    if (state.kind !== "ready" && state.kind !== "error") return;
    backFocusRef.current = null;
    const visiblePath =
      target.kind === "row" &&
      sortedRows.some((row) => row.path === target.path)
        ? target.path
        : sortedRows.length > 0
          ? sortedRows[0].path
          : null;
    if (visiblePath !== null) {
      const index = sortedRows.findIndex((row) => row.path === visiblePath);
      const action = rowActionRefs.current[index];
      if (action !== null && !action.disabled) {
        action.focus();
        return;
      }
    }
    searchInputRef.current?.focus();
  }, [editor, state, sortedRows]);

  // Task 3.5: ArrowDown/ArrowUp on a focused row primary action moves
  // focus to the next/previous visible row (the currently filtered and
  // sorted order). First/last visible rows hold position (no wrap, no
  // scroll); preventDefault also suppresses the browser's default
  // arrow-key page scroll. The handler fires only when the key event's
  // target is a row action, so the menu, search, filter tabs, and normal
  // Tab are untouched.
  const onRowsKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      !target.classList.contains("article-row-action")
    ) {
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const index = Number(target.getAttribute("data-row-index"));
    if (!Number.isInteger(index)) return;
    event.preventDefault();
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    if (next < 0 || next >= sortedRows.length) return;
    rowActionRefs.current[next]?.focus({ preventScroll: true });
  };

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
  const newArticleId = `${tabId}-new-article`;
  const newArticleReasonId = `${tabId}-new-article-reason`;

  return (
    <section
      className="screen"
      aria-labelledby={
        // The region's labelled heading must be one that is rendered: while
        // the editor is open the dashboard header (and its Articles h1) is
        // not rendered at all, so the region points at the editor's visible
        // h1 instead — it always references a heading that exists.
        editorActive ? "article-editor-heading" : "screen-articles-heading"
      }
      aria-busy={showingSkeleton}
    >
      {!editorActive && (
        <div className="screen-header">
          <h1 id="screen-articles-heading">Articles</h1>
          <SelectedRepositoryLabel />
          <div className="article-new">
            <button
              type="button"
              id={newArticleId}
              className="article-new-toggle"
              aria-expanded={createFormOpen}
              aria-controls={createFormOpen ? `${tabId}-new-article-form` : undefined}
              aria-describedby={
                createDeniedReason !== null ? newArticleReasonId : undefined
              }
              disabled={!canCreate || createFormBusy}
              onClick={() => setCreateFormOpen((value) => !value)}
            >
              {createFormOpen ? "Close" : "New Article"}
            </button>
            {createDeniedReason !== null && (
              <span
                className="article-new-reason"
                id={newArticleReasonId}
                role="note"
              >
                {createDeniedReason}
              </span>
            )}
          </div>
          {repositoryStatus === "ready" && selected !== null && (
            <div className="article-search">
              <label htmlFor={searchId}>Search</label>
              <input
                type="search"
                className="article-search-input"
                id={searchId}
                ref={searchInputRef}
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
      )}

      {createFormOpen && canCreate && selected !== null && (
        <form
          id={`${tabId}-new-article-form`}
          className="article-new-form"
          aria-label="New article draft"
          aria-labelledby={newArticleId}
          onSubmit={onSubmitCreate}
        >
          <div className="article-new-form-row">
            <label htmlFor={`${tabId}-new-article-title`}>Title</label>
            <input
              id={`${tabId}-new-article-title`}
              className="article-new-form-input"
              type="text"
              placeholder="My new article"
              value={formTitle}
              onChange={(event) => setFormTitle(event.target.value)}
              required
              disabled={createFormBusy}
              aria-invalid={fieldError !== null ? true : undefined}
              aria-describedby={
                fieldError !== null
                  ? `${tabId}-new-article-field-error`
                  : undefined
              }
            />
          </div>
          {fieldError !== null && (
            <p
              id={`${tabId}-new-article-field-error`}
              className="article-new-form-field-error"
              role="alert"
            >
              {fieldError}
            </p>
          )}
          <div className="article-new-form-row">
            <label htmlFor={`${tabId}-new-article-description`}>
              Description (optional)
            </label>
            <input
              id={`${tabId}-new-article-description`}
              className="article-new-form-input"
              type="text"
              value={formDesc}
              onChange={(event) => setFormDesc(event.target.value)}
              disabled={createFormBusy}
            />
          </div>
          <div className="article-new-form-row">
            <label htmlFor={`${tabId}-new-article-date`}>Date</label>
            <input
              id={`${tabId}-new-article-date`}
              className="article-new-form-input"
              type="date"
              value={formDate}
              onChange={(event) => setFormDate(event.target.value)}
              disabled={createFormBusy}
            />
          </div>
          {createError !== null && (
            <p className="article-new-form-error" role="alert">
              {createError}
            </p>
          )}
          <div className="article-new-form-actions">
            <button
              type="button"
              className="article-new-form-cancel"
              disabled={createFormBusy}
              onClick={() => {
                setCreateFormOpen(false);
                setFieldError(null);
                setCreateError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="article-new-form-submit"
              disabled={createFormBusy}
            >
              {createFormBusy ? "Creating…" : "Create draft"}
            </button>
          </div>
        </form>
      )}

      {editNotice !== null && (
        <p className="article-notice" role="alert">
          {editNotice}
        </p>
      )}

      {repositoryStatus === "loading" && (
        <p role="status">Loading repositories…</p>
      )}

      {repositoryStatus === "ready" && selected === null && repositories.length === 0 && (
        // No repositories connected: an honest onboarding empty state with
        // exactly one CTA into the existing connection path (task 3.4,
        // design §5.2). The phase-5 setup wizard does not exist yet — this
        // points only at the real `GET /api/auth/github/start` flow the
        // client already uses.
        <div className="article-no-repos">
          <h2>No repositories connected</h2>
          <p>Connect your GitHub account to see your repositories here.</p>
          <button
            type="button"
            className="article-cta"
            onClick={() => client.connectGithub()}
          >
            Connect GitHub
          </button>
        </div>
      )}

      {repositoryStatus === "ready" && selected === null && repositories.length > 0 && (
        <p>Select a repository to view its articles.</p>
      )}

      {repositoryStatus === "error" && (
        // GitHub unavailable for the repository list (task 3.4): the safe
        // error-envelope message, with Retry only when the envelope says
        // the failure is retryable. No repositories are implied.
        <div role="alert" className="article-repo-error">
          <h2>Could not load repositories</h2>
          <p>{repositoryError?.message ?? "Repositories are unavailable right now."}</p>
          {repositoryError?.retryable === true && (
            <button type="button" className="article-cta" onClick={retry}>
              Try again
            </button>
          )}
        </div>
      )}

      {(repositoryStatus === "ready" && selected !== null) && (
        editorActive ? (
          // Task 4.3: keyed by path so the editor remounts per article —
          // title/body/SHA state always starts from the handoff content.
          // canWrite/writeDeniedReason come from the RepositoryProvider
          // (authoritative); csrfToken from the connection state.
          <EditorView
            key={editor.path}
            path={editor.path}
            content={editor.content}
            sha={editor.sha}
            repoName={selected.name}
            repoOwner={selected.owner}
            repoContentRoot={selected.contentRoot}
            repoContentRootRevision={selected.contentRootRevision ?? 0}
            client={client}
            canWrite={canWrite}
            writeDeniedReason={writeDeniedReason}
            csrfToken={csrfToken}
            fallbackTitle={editor.title}
            registerExitGuard={registerExitGuard}
            onRename={handleEditorRename}
            onRenameStart={handleRenameStart}
            editorInstanceId={editor.instanceId}
            onBack={handleBack}
          />
        ) : (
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

            {state.kind === "revoked" && !stateStale && (
              // Access revoked: a distinct banner (not the generic error
              // envelope) explains what happened and offers the working
              // reconnect action. No rows — stale or partial — are shown
              // under it (task 3.4, design §5.2).
              <div role="alert" className="article-revoked">
                <h2>Access to this repository was revoked</h2>
                <p>
                  Your connection no longer has access to{" "}
                  {selected.owner}/{selected.name}. Reconnect to restore
                  access.
                </p>
                <button
                  type="button"
                  className="article-cta"
                  onClick={() => client.connectGithub()}
                >
                  Reconnect
                </button>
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

                {state.warnings.length > 0 && (
                  // A per-file load failure (a read error or invalid front
                  // matter): a non-fatal warning banner names each file that
                  // could not be loaded, so the failure is never silently
                  // ignored — while the rows that did load still render.
                  <div role="status" className="article-warnings">
                    <h3 className="article-warnings-title">
                      Some articles could not be loaded
                    </h3>
                    <ul className="article-warnings-list">
                      {state.warnings.map((warning) => (
                        <li key={warning.path}>{warning.message}</li>
                      ))}
                    </ul>
                  </div>
                )}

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
                      // The repository has no articles at all (task 3.4,
                      // design §5.2): "No articles yet" plus a working New
                      // Article CTA that opens the existing create form —
                      // shown only when writing is actually permitted
                      // (canCreate). Distinct from an empty filter and a
                      // no-match query.
                      <div className="article-empty">
                        <p>No articles yet</p>
                        {canCreate && (
                          <button
                            type="button"
                            className="article-cta"
                            onClick={() => setCreateFormOpen(true)}
                          >
                            New Article
                          </button>
                        )}
                      </div>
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
                    <ul className="article-list" onKeyDown={onRowsKeyDown}>
                      {sortedRows.map((row, index) => (
                        <ArticleRowView
                          key={row.path}
                          row={row}
                          index={index}
                          actionRef={(element) => {
                            rowActionRefs.current[index] = element;
                          }}
                          menuBusy={editBusyFor === row.path}
                          onEdit={() => openEdit(row)}
                        />
                      ))}
                    </ul>
                  )}
                </div>
              </>
            )}
          </>
        )
      )}
    </section>
  );
}

/**
 * Test-only export (vitest / happy-dom only): mount the editor view directly
 * with fixed repository/session props, without the provider tree the full
 * App renders. Keeps Task 4.3 editor tests deterministic.
 */
export function ArticleEditorForTest(props: {
  path: string;
  content: string;
  sha: string;
  repoName: string;
  repoOwner: string;
  repoContentRoot: string;
  client: ApiClient;
  canWrite: boolean;
  writeDeniedReason: string | null;
  csrfToken: string | undefined;
  fallbackTitle: string;
  onRename?: (
    initiatingPath: string,
    repoKey: string,
    editorInstanceId: number,
    operationToken: number,
    newPath: string,
    newSha: string,
    content: string,
  ) => void;
  onRenameStart?: (binding: RenameStartBinding) => void;
  editorInstanceId?: number;
  onBack: () => void;
}) {
  return <EditorView {...props} />;
}
