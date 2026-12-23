/**
 * Client-side preview-image helpers (Task 4.2).
 *
 * A preview renders only `http(s)` URLs (external) and authenticated image
 * routes for repository-relative references. Markdown `![](src)` and raw
 * `<img src>` both reach the preview; the helpers below classify and
 * rewrite `src` values so that the only image URLs ever inserted into the
 * live DOM are (a) external `http(s)` URLs exactly as authored and (b) the
 * app's own authenticated image route. Everything else (data URLs,
 * `javascript:`, protocol-relative URLs, non-image files, `..` or absolute
 * paths) is dropped before the preview is inserted, so no authored
 * repository-relative, absolute, data, or traversal URL is ever requested.
 *
 * The pipeline is (in `markdown.ts`, with finalization called from
 * `MarkdownPreview`):
 *
 *   marked -> DOMPurify allowlist -> finalizePreviewImages (a pure string
 *   transformation) -> the preview element's `innerHTML` (React's
 *   `dangerouslySetInnerHTML`).
 *
 * Request-trace findings (verified in a real browser, 2026-12-06):
 *
 * - DOMPurify's detached parse initiates no image or media requests: it
 *   parses inside a `createHTMLDocument` document, which has no browsing
 *   context and never initiates resource loads (probed against a local
 *   image route, an external URL, and `video`/`audio` `src`).
 * - What does request is the main document: both a detached-container parse
 *   and attribute assignment on a detached element initiate resource
 *   loads, and the live-DOM insertion parse requests whatever `src` values
 *   the inserted HTML contains.
 *
 * The pipeline therefore only has to guarantee that the finalized HTML
 * contains no authored URLs at all:
 *
 * 1. `rewritePreviewImageSrc` resolves syntactically safe, supported,
 *    repository-relative references against the article directory (content
 *    root + article path) and rewrites them to the image route; external
 *    `http(s)` URLs keep their authored value; every other reference is
 *    rejected (returns `null`).
 * 2. `finalizePreviewImages` applies that rewrite to the sanitized string
 *    before it is parsed into the live DOM. It is a pure string
 *    transformation (no DOM), so it cannot initiate a request in any
 *    browser. Rejected references are dropped as whole `<img>` tags, so
 *    the live-DOM parse only ever sees safe route URLs, external `http(s)`
 *    URLs, or no image element at all.
 * 3. DOMPurify runs with `FORBID_ATTR: ["srcset"]` (see `markdown.ts`):
 *    `srcset` is an image-request vector (its URLs load on insertion into
 *    the live DOM) and Markdown image syntax only ever produces `src`, so
 *    the preview has no legitimate use for it.
 */

/** File extensions the server will serve as images (Task 3.9). */
export const SUPPORTED_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"] as const;

function isSupportedImageExtension(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  const extension = path.slice(dot + 1).toLowerCase();
  return (SUPPORTED_IMAGE_EXTENSIONS as readonly string[]).includes(extension);
}

/**
 * Normalize a `src` value: trim surrounding whitespace (authors often add a
 * trailing space before the closing paren or bracket). Empty after trimming
 * is treated as "no src".
 */
export function normalizePreviewImageSrc(src: string | null | undefined): string | null {
  if (src === null || src === undefined) return null;
  const trimmed = src.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve a syntactically safe, supported, repository-relative image src
 * to the app's authenticated image route. Returns `null` when the src is
 * not repository-relative.
 *
 * Repository-relative srcs must satisfy all of:
 *   - no scheme, no `//` prefix, no leading `/`
 *   - no backslash, no control characters
 *   - after the reference is joined with the article directory and `..`
 *     segments are normalized, the result must stay inside the repository
 *     root — `..` in the reference is allowed only that far, which is what
 *     lets an image live outside the article directory (even outside the
 *     content root) while still inside the repository
 *   - the final path has a supported image extension
 *
 * Already-rewritten route URLs of THIS repository are returned unchanged
 * (idempotency); a route URL of a different repository falls through to
 * the absolute-path rejection.
 *
 * (The server re-validates; this is the client-side gate.)
 */
export function resolvePreviewImageSrc(
  src: string,
  context: {
    readonly owner: string;
    readonly repo: string;
    readonly contentRoot: string;
    readonly articlePath: string;
  },
): string | null {
  const trimmed = src.trim();
  if (trimmed.length === 0) return null;

  // Idempotency: an already-rewritten route URL of this repository is
  // returned as-is; a route URL from a different repository does not
  // match the prefix and falls through to the absolute-path rejection.
  const ownRoutePrefix = `/api/repos/${context.owner}/${context.repo}/content/image?path=`;
  if (trimmed.startsWith(ownRoutePrefix)) return trimmed;

  // Reject schemes and protocol-relative URLs.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  if (trimmed.startsWith("//")) return null;

  // Reject absolute paths (leading slash).
  if (trimmed.startsWith("/")) return null;

  // Reject backslashes and control characters (C0 range).
  if (/[\\]/.test(trimmed)) return null;
  if (Array.from(trimmed).some((ch) => ch.charCodeAt(0) < 0x20)) return null;

  // Strip query and fragment tails (they have no meaning for a repository
  // file reference; the image route takes a plain path).
  const cut = trimmed.search(/[?#]/);
  const rel = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
  if (rel.length === 0) return null;

  // The article is a file; its directory is everything before the last
  // slash (empty when the file sits directly in the content root).
  const articleSlash = context.articlePath.lastIndexOf("/");
  const articleDir = articleSlash < 0 ? "" : context.articlePath.slice(0, articleSlash);

  // Join the article directory (content root + article directory) with the
  // reference, normalizing `..` segments along the way.
  const dirSegs = [
    ...context.contentRoot.split("/"),
    ...articleDir.split("/"),
  ].filter((s) => s !== "" && s !== ".");
  if (dirSegs.includes("..")) return null;

  const stack = [...dirSegs];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null; // escaped the repository root
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;

  // Require a supported image extension on the final path.
  if (!isSupportedImageExtension(stack[stack.length - 1])) return null;

  return `/api/repos/${context.owner}/${context.repo}/content/image?path=${encodeURIComponent(stack.join("/"))}`;
}

export interface PreviewImageSrcContext {
  readonly owner: string;
  readonly repo: string;
  readonly contentRoot: string;
  readonly articlePath: string;
}

/**
 * A `src` value is safe for the preview when it is either an external
 * `http(s)` URL (kept as authored) or a syntactically safe, supported,
 * repository-relative reference (rewritten to the authenticated image
 * route). Everything else is rejected.
 */
export function rewritePreviewImageSrc(args: {
  readonly src: string;
  readonly owner: string;
  readonly repo: string;
  readonly contentRoot: string;
  readonly articlePath: string;
}): string | null {
  const src = normalizePreviewImageSrc(args.src);
  if (src === null) return null;
  if (isHttpUrl(src)) return src;
  return resolvePreviewImageSrc(src, {
    owner: args.owner,
    repo: args.repo,
    contentRoot: args.contentRoot,
    articlePath: args.articlePath,
  });
}

export interface PreviewImageContext {
  readonly owner: string;
  readonly repo: string;
  readonly contentRoot: string;
  readonly articlePath: string;
}

/**
 * Attribute-aware tag scanning (task 4.2 review fix). The finalizer scans
 * raw tag strings instead of matching tags with a regex, because two regex
 * shortcuts are unsound:
 *
 *  - Stopping a tag at the first `>` breaks when a quoted attribute value
 *    contains `>` (e.g. `data-note="x > y"`): the tag is truncated and a
 *    real `src` that appears after the in-value `>` is never found.
 *  - Searching for the first `src` in a tag matches the `src` tail of a
 *    `data-src` sibling and rewrites or drops the tag based on the
 *    sibling's value instead of the element's real `src`.
 *
 * `findTagEnd` walks a tag attribute by attribute, skipping quoted values
 * whole, so a tag ends only at its real closing `>`. `findSrcAttr` walks
 * the same attribute list and returns the first attribute whose name is
 * exactly `src` — never the `src` tail of a `data-src` or any other
 * attribute — along with the span of its serialized `name="value"` text so
 * the rewrite can splice into the sanitized string in place.
 */

function isAttrSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

/**
 * Find the closing `>` of the opening tag that starts at `lt`. Quoted
 * attribute values are skipped whole, so a `>` inside a quoted value does
 * not end the tag early.
 */
function findTagEnd(html: string, lt: number): number {
  let quote = "";
  for (let i = lt + 1; i < html.length; i++) {
    const ch = html.charAt(i);
    if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  // Malformed (no closing `>`): treat the rest of the string as the tag.
  return html.length - 1;
}

interface SrcAttrSpan {
  readonly value: string;
  /** Offset of the `src` name within the tag's attribute list. */
  readonly spanStart: number;
  /** Offset just past the attribute's value (or name) in the list. */
  readonly spanEnd: number;
}

/**
 * Walk a raw attribute list (the text after an opening tag's name) and
 * return the span of the first attribute whose name is exactly `src`.
 * Quoted values are consumed whole, so a value may legally contain `>`,
 * `<`, `&`, `=`, or even the literal text `src` without breaking the scan.
 * Returns `null` when the tag has no `src` attribute of its own.
 */
function findSrcAttr(attrs: string): SrcAttrSpan | null {
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && isAttrSpace(attrs.charAt(i))) i++;
    if (i >= attrs.length) return null;
    const ch = attrs.charAt(i);
    if (ch === ">" || ch === "/") return null;
    const nameStart = i;
    while (i < attrs.length) {
      const c = attrs.charAt(i);
      if (isAttrSpace(c) || c === "=" || c === "/" || c === "<" || c === ">") break;
      i++;
    }
    const name = attrs.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < attrs.length && isAttrSpace(attrs.charAt(j))) j++;
    if (j >= attrs.length || attrs.charAt(j) === ">" || attrs.charAt(j) === "/") {
      // A valueless attribute (the sanitizer never emits these).
      if (name === "src") return { value: "", spanStart: nameStart, spanEnd: i };
      i = j;
      continue;
    }
    if (attrs.charAt(j) !== "=") {
      // Not an attribute boundary; step past one character and rescan.
      i++;
      continue;
    }
    j++; // consume `=`
    while (j < attrs.length && isAttrSpace(attrs.charAt(j))) j++;
    let value: string;
    let valueEnd: number;
    const qc = j < attrs.length ? attrs.charAt(j) : "";
    if (qc === '"' || qc === "'") {
      let k = j + 1;
      while (k < attrs.length && attrs.charAt(k) !== qc) k++;
      value = attrs.slice(j + 1, k);
      valueEnd = k < attrs.length ? k + 1 : attrs.length;
    } else {
      let k = j;
      while (
        k < attrs.length &&
        !isAttrSpace(attrs.charAt(k)) &&
        attrs.charAt(k) !== ">" &&
        attrs.charAt(k) !== "/"
      ) {
        k++;
      }
      value = attrs.slice(j, k);
      valueEnd = k;
    }
    if (name === "src") return { value, spanStart: nameStart, spanEnd: valueEnd };
    i = valueEnd;
  }
  return null;
}

/**
 * Decode the named and numeric character references a browser (or
 * DOMPurify's serializer) emits in an attribute value back to the raw URL
 * string. Handles `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`/`&apos;`, and
 * decimal/hex numeric references — the full set an HTML serializer can
 * emit for a URL.
 */
function decodeHtmlEntities(value: string): string {
  const NAMED_RE = /&(amp|lt|gt|quot|apos|#39|#[xX]27|#[0-9]+|#[xX][0-9a-fA-F]+);/g;
  return value.replace(NAMED_RE, (match) => {
    const body = match.slice(1, -1);
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
    }
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return match;
  });
}

/**
 * Encode a URL string back into the HTML-attribute-value form a serializer
 * emits: `&`, `"`, `<`, `>` become their named references (single quotes
 * need no escaping inside a double-quoted attribute).
 */
function encodeHtmlAttrValue(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Finalize a sanitized Markdown/HTML string before it is parsed into the
 * live DOM. Walks the string tag by tag (attribute-aware: a `>` inside a
 * quoted attribute value never ends a tag) and, for each `<img>` tag, finds
 * the element's real `src` attribute — never the `src` tail of a `data-src`
 * sibling — and rewrites its value with `rewritePreviewImageSrc`: safe
 * repository-relative references become the authenticated image route;
 * external `http(s)` URLs are kept (with their entity decoding resolved, so
 * percent-encoded schemes like `https%3A%2F%2F...` are restored); rejected
 * references drop the whole `<img>` tag. An `img` tag with no `src`
 * attribute (the sanitizer stripped it) is left untouched.
 *
 * This is a pure string transformation — it never parses or mutates a DOM,
 * so it cannot initiate a request in any browser, and the live-DOM parse
 * of the returned string only ever sees safe route URLs, external `http(s)`
 * URLs, or no image element at all.
 */
export function finalizePreviewImages(
  sanitizedHtml: string,
  context: PreviewImageContext,
): string {
  if (!sanitizedHtml) return sanitizedHtml;
  let out = "";
  let cursor = 0;
  for (;;) {
    const lt = sanitizedHtml.indexOf("<", cursor);
    if (lt < 0) {
      out += sanitizedHtml.slice(cursor);
      break;
    }
    const gt = findTagEnd(sanitizedHtml, lt);
    out += sanitizedHtml.slice(cursor, lt);
    const openTag = sanitizedHtml.slice(lt, gt + 1);
    const fifth = openTag.charAt(4);
    if (
      openTag.startsWith("<img") &&
      (fifth === "" || fifth === ">" || isAttrSpace(fifth))
    ) {
      const found = findSrcAttr(openTag.slice(4));
      if (found === null) {
        // No src attribute (the sanitizer stripped it) — keep the tag
        // as-is; it carries no URL the browser can request.
        out += openTag;
      } else {
        const authored = decodeHtmlEntities(found.value);
        const resolved = rewritePreviewImageSrc({ src: authored, ...context });
        if (resolved !== null) {
          out +=
            openTag.slice(0, found.spanStart + 4) +
            `src="${encodeHtmlAttrValue(resolved)}"` +
            openTag.slice(found.spanEnd + 4);
        }
        // resolved === null: rejected reference — drop the whole tag so
        // no element, no src, and no request reach the live DOM.
      }
    } else {
      out += openTag;
    }
    cursor = gt + 1;
  }
  return out;
}

/**
 * True when `src` is an absolute `http:` or `https:` URL.
 *
 * Exported for the Insert Image dialog (task 6.1), which validates its URL
 * field against exactly this acceptance set: an image inserted here must
 * render in the preview, and the preview finalizer keeps only http(s) srcs
 * without whitespace, quotes, or angle brackets.
 */
export function isHttpUrl(src: string): boolean {
  return /^https?:\/\/[^\s"'<>]+$/.test(src);
}
