/**
 * Article-list domain helpers (task 3.1, design §5.2, spec "Article list").
 *
 * The Articles screen lists the immediate Markdown children of the selected
 * repository's configured content root. Every row is derived exclusively
 * from the file's front matter — no commit timestamps are fabricated (spec:
 * "no timestamp is fabricated"). Pure functions only, so the component and
 * its tests share one source of truth.
 */
import {
  getPostStatus,
  parseFrontMatter,
  type ParsedPost,
  type PostStatus,
} from "../shared/frontMatter";

/** One rendered row of the Articles screen (design §5.2). */
export interface ArticleRow {
  /** Content-root-relative path of the Markdown file. */
  path: string;
  /** Front-matter title, or the file-name stem when the front matter has no usable title. */
  title: string;
  /** Front-matter description, when present and non-empty. */
  description: string | null;
  /** Safe plain-text excerpt of the body (fallback when there is no description). */
  excerpt: string;
  /** Status from the front-matter `draft` field (2P.1 convention). */
  status: PostStatus;
  /** Article date from the front-matter `date` field only, or null when absent. */
  date: Date | null;
}

/** Textual badge labels — text is always present, never color alone (spec). */
export const ARTICLE_STATUS_LABEL: Record<PostStatus, string> = {
  draft: "Draft",
  published: "Published",
};

export type ArticleSortOrder = "newest" | "oldest";

/** Status filter for the Articles screen's filter tabs (task 3.2). */
export type ArticleFilter = "all" | "draft" | "published";

/**
 * A Markdown file whose front matter is missing, malformed, or carries an
 * invalid `draft`/`date` value. The message names only the file path and a
 * fixed parser reason — never file content — so it is safe to display.
 */
export class InvalidFrontMatterError extends Error {
  constructor(path: string, reason: string) {
    super(`Article "${path}" has invalid front matter (${reason}).`);
    this.name = "InvalidFrontMatterError";
  }
}

/**
 * A content-root Markdown file that could not be loaded into the list:
 * the file read failed (network error, not a file) or its front matter is
 * invalid. The list still renders the other files; this warning names the
 * file so the failure is never silently ignored. `message` is safe to
 * display — it carries only the file path and a reason, never file content.
 */
export interface ArticleLoadWarning {
  /** Content-root-relative path of the file that could not be loaded. */
  path: string;
  /** Human-readable reason, naming the file (safe to display). */
  message: string;
}

/**
 * Parse a Markdown file into an article row.
 *
 * @throws {InvalidFrontMatterError} when the front matter is missing its
 *   closing delimiter, is malformed, or carries an invalid `draft`/`date`
 *   value. The article list surfaces this per file as an identifying
 *   warning (the other files still render); a single file's invalid front
 *   matter never hides the rest of the list.
 */
export function parseArticleRow(path: string, content: string): ArticleRow {
  let post: ParsedPost;
  try {
    post = parseFrontMatter(content);
  } catch (err) {
    throw new InvalidFrontMatterError(
      path,
      err instanceof Error ? err.message : "unrecognized parser error",
    );
  }
  try {
    return {
      path,
      title: usableTitle(post, path),
      description: usableStringField(post, "description"),
      excerpt: excerptFromMarkdown(post.body),
      status: getPostStatus(post),
      date: parseArticleDate(post),
    };
  } catch (err) {
    throw new InvalidFrontMatterError(
      path,
      err instanceof Error ? err.message : "unrecognized parser error",
    );
  }
}

function usableTitle(post: ParsedPost, path: string): string {
  const title = usableStringField(post, "title");
  return title ?? path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
}

/**
 * The front-matter `date` as a real Date, or null when the field is absent.
 *
 * Accepted forms are ISO 8601 dates (`2026-01-05`) and date-times
 * (`2026-01-05T09:00:00Z`, offsets, or a single-space separator as Eleventy
 * files sometimes carry). Any other shape (non-string value, non-ISO text,
 * out-of-range component) throws a clear error instead of silently
 * disappearing — mirroring the 2P.1 "invalid value must produce a clear
 * error" convention.
 *
 * Timezone semantics (the displayed date must never drift from the
 * front-matter date):
 * - a bare date (`2026-01-05`) is a calendar day, not an instant — it is
 *   materialized as local midnight so a local-timezone formatter renders
 *   exactly `2026-01-05` in every timezone (a UTC-midnight `Date` would
 *   display the previous day in timezones west of UTC);
 * - a date-time with an explicit zone (`Z` or `±HH:MM`) is an absolute
 *   instant and is formatted in the local timezone;
 * - a date-time without a zone is treated as local time.
 */
export function parseArticleDate(post: ParsedPost): Date | null {
  const field = post.fields.find((f) => f.key === "date");
  if (field === undefined) return null;
  if (typeof field.value !== "string") {
    throw new Error(
      `parseArticleDate: date must be an ISO 8601 string, got ${JSON.stringify(field.value)}`,
    );
  }
  const text = field.value.trim();
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/;
  const match = iso.exec(text);
  if (match === null) {
    throw new Error(`parseArticleDate: invalid ISO 8601 date value "${text}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const calendar = new Date(year, month - 1, day);
  if (
    calendar.getFullYear() !== year ||
    calendar.getMonth() !== month - 1 ||
    calendar.getDate() !== day
  ) {
    throw new Error(`parseArticleDate: invalid ISO 8601 date value "${text}"`);
  }
  // Bare calendar day -> local midnight, so it renders as itself anywhere.
  if (match[4] === undefined) return calendar;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`parseArticleDate: invalid ISO 8601 date value "${text}"`);
  }
  const zone = match[8];
  if (zone !== undefined) {
    // Explicit zone: absolute instant. Normalize a compact offset
    // (`+0500`) to the extended form before parsing.
    const normalizedZone = zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
    const fractional = match[7] !== undefined ? `.${match[7]}` : "";
    const parsed = new Date(
      `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fractional}${normalizedZone}`,
    );
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`parseArticleDate: invalid ISO 8601 date value "${text}"`);
    }
    return parsed;
  }
  // Zone-less date-time: local time.
  const fractional = match[7] !== undefined ? Number(match[7].padEnd(3, "0").slice(0, 3)) : 0;
  return new Date(year, month - 1, day, hour, minute, second, fractional);
}

/**
 * Safe plain-text excerpt of a Markdown body (design §5.2: "muted, clamped").
 *
 * Markup is stripped — never rendered — and the result is truncated to a
 * single readable line. Images drop out entirely; links keep their text.
 */
export function excerptFromMarkdown(markdown: string): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ") // fenced code blocks
    .replace(/`[^`\n]*`/g, " ") // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links -> link text
    .replace(/^#{1,6}\s+/gm, " ") // heading markers
    .replace(/^>\s?/gm, " ") // blockquote markers
    .replace(/^\s*[-*+]\s+/gm, " ") // list bullets
    .replace(/^\s*\d+\.\s+/gm, " ") // ordered list markers
    .replace(/(\*\*|__|~~)/g, "") // emphasis/strike markers
    .replace(/[*_]/g, ""); // single emphasis markers
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= EXCERPT_MAX_LENGTH) return collapsed;
  const cut = collapsed.slice(0, EXCERPT_MAX_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut) + "…";
}

/**
 * Render an Article date for a row. `undefined` locale means the user's
 * locale (platform UI convention). Date-only front-matter values arrive as
 * local midnight (see parseArticleDate) and therefore always render as the
 * exact front-matter day.
 */
export function formatArticleDate(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

/** Sort rows by front-matter date; undated rows always sort last (honest). */
export function sortArticleRows(
  rows: ArticleRow[],
  order: ArticleSortOrder,
): ArticleRow[] {
  const direction = order === "newest" ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (a.date !== null && b.date !== null) {
      return direction * (a.date.getTime() - b.date.getTime());
    }
    if (a.date !== null) return -1; // dated before undated in both orders
    if (b.date !== null) return 1;
    return a.title.localeCompare(b.title); // stable, deterministic tie-break
  });
}

/**
 * The visible text of a row: title plus the displayed description (or the
 * safe excerpt fallback when there is no description). Client-side search
 * (task 3.2) runs only against text the user can actually see.
 */
function visibleRowText(row: ArticleRow): string {
  return `${row.title} ${row.description ?? row.excerpt}`;
}

/**
 * Apply the Articles screen's filter tab and search query to already-loaded
 * rows (task 3.2, design §5.2).
 *
 * Pure and client-side only — never touches the network. The filter keeps
 * rows matching the tab's status, then the (trimmed, case-insensitive)
 * query is matched as a substring against the row's visible text (title +
 * description/excerpt). A whitespace-only query matches everything.
 */
export function filterArticleRows(
  rows: ArticleRow[],
  filter: ArticleFilter,
  query: string,
): ArticleRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (filter === "draft" && row.status !== "draft") return false;
    if (filter === "published" && row.status !== "published") return false;
    if (needle !== "" && !visibleRowText(row).toLowerCase().includes(needle)) {
      return false;
    }
    return true;
  });
}

const EXCERPT_MAX_LENGTH = 140;

function usableStringField(post: ParsedPost, key: string): string | null {
  const field = post.fields.find((f) => f.key === key);
  if (field === undefined) return null;
  if (typeof field.value !== "string") return null;
  const text = field.value.trim();
  return text === "" ? null : text;
}
