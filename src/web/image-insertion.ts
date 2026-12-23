/**
 * Insert Image dialog support (task 6.1, design §8): URL validation and
 * Markdown construction as pure string transformations, so the dialog's
 * contract is unit-testable without a DOM.
 *
 * The two rules that keep inserted Markdown honest:
 *
 * 1. Validation mirrors the preview pipeline. `finalizePreviewImages`
 *    keeps an `<img>` only when its src survives `isHttpUrl` (absolute
 *    http/https, no whitespace, quotes, or angle brackets); anything else
 *    is dropped before it reaches the live DOM. The dialog therefore
 *    accepts exactly that set — a URL the preview would silently drop can
 *    never be inserted. Two stricter checks are layered on top because
 *    marked (the Markdown parser) mangles them even when the finalizer
 *    would keep the tag:
 *      - backslashes are escape characters in Markdown destinations;
 *      - unbalanced parentheses truncate the destination (probe-verified:
 *        `![alt](https://ex.com/a)b.png)` renders src `https://ex.com/a`
 *        plus stray text `b.png)`), while balanced ones survive intact
 *        (`![alt](https://ex.com/Foo_(bar).png)` keeps the full URL).
 *    An explicit, nonempty authority must immediately follow the scheme
 *    separator — checked before the platform parser, because
 *    `new URL("https:///path")` reinterprets the empty authority as host
 *    "path" (probe-verified). Finally the platform URL parser (`new URL`)
 *    must accept the result as a parseable absolute http(s) URL with a
 *    hostname: host-less forms the scheme regex alone would accept
 *    (`http://:8080/x.png`) and malformed ports (`:99999`, `:abc`) are
 *    rejected.
 *
 * 2. Alt text is HTML-escaped structurally so the rendered `alt` is
 *    character-for-character what the user typed. `&`, `[`, `]`, and
 *    `\` become character references (`&amp;`, `&#91;`, `&#93;`,
 *    `&#92;` — ampersand first, so the introducers are never re-encoded);
 *    the preview pipeline decodes references exactly once inside the
 *    attribute. That keeps literal backslashes — including a trailing one
 *    or one adjacent to a bracket, which backslash-escaping corrupts or
 *    cannot represent at all (probe-verified: raw `![a\]` does not even
 *    parse as an image) — and entity-like text such as `&amp;` exact.
 *    Quotes and angle brackets pass through as-is (probe-verified to
 *    render literally in the quoted attribute) and remain the
 *    sanitizer's concern — the DOMPurify allowlist is untouched.
 */

import { isHttpUrl } from "./preview-images";

export type InsertImageUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string };

/** Error for URLs the platform parser refuses (host-less, bad port, …). */
const INVALID_ABSOLUTE_URL_ERROR =
  "The image URL is not a valid absolute URL. Enter a complete address, e.g. https://example.com/i.png.";

/**
 * Validates the Insert Image dialog's URL field.
 *
 * Accepts only absolute, lowercase-scheme `http:`/`https:` URLs free of
 * whitespace, quotes, angle brackets, backslashes, control characters,
 * and unbalanced parentheses, with an explicit nonempty authority right
 * after the scheme separator, and that the platform URL parser accepts
 * as a parseable absolute URL with a hostname. Returns the trimmed URL
 * — verbatim, never re-serialized — on success, or a specific, actionable
 * error message (design §9.6 — no raw codes) on failure.
 */
export function validateInsertImageUrl(raw: string): InsertImageUrlValidation {
  const url = raw.trim();
  if (url === "") {
    return { ok: false, error: "Enter an image URL." };
  }
  if (!/^https?:\/\//.test(url)) {
    return {
      ok: false,
      error: "The image URL must start with http:// or https://.",
    };
  }
  // An explicit, nonempty authority must immediately follow the scheme
  // separator. Checked before the platform parser on purpose: the WHATWG
  // parser reinterprets `https:///path`'s empty authority as host "path"
  // (probe-verified), so leaving it to `new URL` below would accept text
  // that is not a URL at all.
  const authority = url.slice(url.indexOf("://") + 3).split(/[/?#]/)[0];
  if (authority === "") {
    return { ok: false, error: INVALID_ABSOLUTE_URL_ERROR };
  }
  if (/\s/.test(url)) {
    return {
      ok: false,
      error: "The image URL cannot contain spaces. Percent-encode spaces as %20.",
    };
  }
  // The preview finalizer's exact acceptance set (no quotes or angle
  // brackets); wider acceptance here would insert Markdown the preview
  // silently drops.
  if (!isHttpUrl(url)) {
    return {
      ok: false,
      error:
        "The image URL cannot contain quote or angle-bracket characters.",
    };
  }
  if (url.includes("\\")) {
    return {
      ok: false,
      error: "The image URL cannot contain backslashes.",
    };
  }
  if (hasControlCharacters(url)) {
    return {
      ok: false,
      error: "The image URL cannot contain control characters.",
    };
  }
  if (!areParensBalanced(url)) {
    return {
      ok: false,
      error: "The image URL contains unbalanced parentheses.",
    };
  }
  // The platform parser — the same WHATWG parsing the browser uses —
  // must accept the URL as a parseable absolute URL. This rejects the
  // host-less forms the scheme regex alone would accept (`http://:8080/x.png`)
  // and malformed ports (`:99999`, `:abc`). The accepted text is returned
  // verbatim (never `parsed.href`), preserving case, query strings, and
  // percent-encoding exactly as typed.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: INVALID_ABSOLUTE_URL_ERROR };
  }
  // For http(s) the parser guarantees a non-empty hostname; assert the
  // requirement explicitly rather than leaning on that guarantee.
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname === ""
  ) {
    return { ok: false, error: INVALID_ABSOLUTE_URL_ERROR };
  }
  return { ok: true, url };
}

/** True when `url` contains a C0 or DEL control character. */
function hasControlCharacters(url: string): boolean {
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** True when every `)` in `url` has a matching earlier `(`. */
function areParensBalanced(url: string): boolean {
  let depth = 0;
  for (const char of url) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * Escapes alt text for the `![alt](url)` structure with HTML character
 * references so the rendered `alt` round-trips exactly: `&` → `&amp;`,
 * `[` → `&#91;`, `]` → `&#93;`, `\` → `&#92;` (ampersand first, so the
 * entity introducers are never re-encoded). The preview pipeline decodes
 * references exactly once in the attribute, so literal backslashes —
 * including trailing and repeated ones and ones adjacent to brackets —
 * and entity-like text such as `&amp;` survive character-for-character.
 * Quotes and angle brackets pass through as-is (probe-verified) and
 * remain the sanitizer's concern.
 */
export function escapeImageAltText(alt: string): string {
  return alt
    .replaceAll("&", "&amp;")
    .replaceAll("[", "&#91;")
    .replaceAll("]", "&#93;")
    .replaceAll("\\", "&#92;");
}

/**
 * Builds the portable Markdown for an image reference. Always the bare
 * `![alt](url)` form: probe-verified that marked truncates destinations
 * wrapped in angle brackets when they contain parentheses, while the bare
 * form keeps balanced-parenthesis URLs intact.
 */
export function buildImageMarkdown(url: string, alt: string): string {
  return `![${escapeImageAltText(alt)}](${url})`;
}

/**
 * Splices `markdown` into `body`, replacing the [start, end) selection and
 * returning the new text plus the caret position just past the insertion.
 * Out-of-range positions are clamped into the body.
 */
export function insertImageMarkdown(
  body: string,
  start: number,
  end: number,
  markdown: string,
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, body.length));
  const to = Math.max(from, Math.min(end, body.length));
  return {
    text: body.slice(0, from) + markdown + body.slice(to),
    caret: from + markdown.length,
  };
}