import { validateContentPath } from "../shared/validate";

/**
 * The image formats the preview's repository-image route serves.
 * Shared with the server's `sniffImageContentType` support list: png,
 * jpeg, jpg, webp, gif (case-insensitive extension).
 */
export const SUPPORTED_IMAGE_EXTENSIONS = [
  "png",
  "jpeg",
  "jpg",
  "webp",
  "gif",
] as const;

/**
 * Task 4.2 (repository-image scenario) — client-side resolution of a
 * Markdown image reference in the article preview.
 *
 * Given the `src` of an image element in the sanitized preview (DOMPurify
 * has already run; external `http(s)` URLs are left untouched by this
 * function, preserving the existing external-image behavior) and the
 * selected repository context, this returns:
 *
 * - the authenticated image route URL
 *   (`/api/repos/{owner}/{repo}/content/image?path=…`) for a safe
 *   repository-relative reference: a relative path (not absolute, not
 *   protocol-relative, not another scheme) whose extension is supported.
 *   The reference is resolved against the ACTUAL article directory: the
 *   article's content-root-relative path is canonicalized to its
 *   repository-relative directory first, then the image reference is
 *   resolved inside that directory. This allows images that live outside
 *   the article content root but still inside the repository, while the
 *   shared validator rejects any traversal that escapes the repository
 *   root — the server re-validates independently and remains the
 *   authoritative gate.
 * - `null` for anything that must NOT be rewritten: absolute or
 *   protocol-relative paths (which would resolve against the app origin,
 *   not the repository), other schemes (data:, javascript:, file:, …),
 *   unsupported extensions, references that fail validation, and article
 *   paths the app cannot place inside the repository.
 *
 * The function is idempotent: a src that is already the image route for
 * this repository is returned unchanged, so re-running the rewrite pass
 * (the preview re-renders as the user types) never breaks it.
 * External URLs pass through unchanged — they never produce `null`.
 */
export function rewritePreviewImageSrc(input: {
  readonly src: string | null;
  readonly owner: string;
  readonly repo: string;
  /** The repository's configured content root (server-provided). */
  readonly contentRoot: string;
  /** The article's path relative to the content root. */
  readonly articlePath: string;
}): string | null {
  const src = input.src;
  if (src === null) {
    return null;
  }

  const rewritten = imageRouteUrl(input.owner, input.repo);
  // The route URL ends with `path=`; any previously rewritten src for
  // this repository is strictly longer than that prefix (the path value
  // is never empty). A plain prefix test is therefore the exact, safe
  // idempotency check.
  if (src.startsWith(rewritten) && src.length > rewritten.length) {
    // Already rewritten for this repository — idempotent no-op.
    return src;
  }

  const trimmed = src.trim();
  if (trimmed === "") {
    return null;
  }
  // External http(s) URLs keep the existing behavior (untouched).
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  // Any other scheme (data:, javascript:, file:, mailto:, vbscript:, …)
  // is not a repository-relative reference — reject.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  }
  // Protocol-relative (//host/…) and absolute (/abs) paths resolve
  // against the app origin, not the repository — reject.
  if (trimmed.startsWith("//") || trimmed.startsWith("/")) {
    return null;
  }

  // Strip any query/fragment tail before resolving: the repository
  // Contents API has no notion of those, and the route carries only the
  // canonical repository-relative path.
  const pathPart = trimmed.split(/[?#]/)[0] ?? "";
  if (pathPart === "" || pathPart === ".") {
    return null;
  }

  // Resolve against the actual article directory: canonicalize the
  // article's content-root-relative path to its repository-relative
  // directory, then resolve the image reference inside that directory.
  // `validateContentPath` never folds `..` across its root/relative
  // boundary, so the join is canonicalized here (a `..` that would
  // escape the repository root is rejected) and the shared validator
  // re-gates the combined repository-root-relative path (control
  // characters, backslashes, absolute paths, non-emptiness). The server
  // re-validates independently and remains the authoritative gate.
  const article = validateContentPath(
    input.contentRoot,
    input.articlePath,
    "file",
  );
  if (!article.ok) {
    return null;
  }
  const slash = article.repositoryPath.lastIndexOf("/");
  const articleDir = slash === -1 ? "" : article.repositoryPath.slice(0, slash);
  const combined = canonicalJoin(articleDir, pathPart);
  if (combined === null || combined === "") {
    return null;
  }
  const image = validateContentPath("", combined, "file");
  if (!image.ok) {
    return null;
  }

  const dot = image.repositoryPath.lastIndexOf(".");
  const ext =
    dot === -1 ? "" : image.repositoryPath.slice(dot + 1).toLowerCase();
  if (!(SUPPORTED_IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
    return null;
  }

  // `rewritten` already ends with `?path=`.
  return `${rewritten}${encodeURIComponent(image.repositoryPath)}`;
}

/**
 * Canonicalize `root + relative` together, segment by segment: `.` and
 * empty segments are dropped, `..` pops a preceding segment, and a `..`
 * with nothing left to pop means the reference escapes the repository
 * root. Returns `null` on escape; otherwise the joined canonical
 * segments (possibly empty, which the caller maps to a rejection).
 */
function canonicalJoin(root: string, relative: string): string | null {
  const segments: string[] = [];
  for (const segment of `${root}/${relative}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.join("/");
}

function imageRouteUrl(owner: string, repo: string): string {
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/content/image?path=`;
}
