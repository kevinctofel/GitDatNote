import DOMPurify from "dompurify";
import { Marked } from "marked";

const marked = new Marked({ gfm: true, breaks: false });

/**
 * Explicit tag allowlist for the Markdown preview (task 4.2 review fix).
 *
 * The preview's content surface is the Task 4.2 set: headings, paragraphs,
 * links, lists, emphasis, code, and images. Everything else is NOT on the
 * allowlist, so its tags are stripped before the HTML reaches the live DOM
 * — in particular media elements (`audio`, `video`, `source`, `track`,
 * `picture`) and other resource-loading elements (`iframe`, `object`,
 * `embed`, `script`, `form`, `svg`, `math`, …). Media is the review
 * concern: `<video src>`, `<audio src>`, and `<source src>` make the
 * browser fetch the resource when the sanitized HTML is inserted into the
 * live DOM, and the image finalizer (which governs only `<img>` URLs)
 * never sees those URLs — an uncontrolled preview request surface.
 *
 * One more subtlety: `<input>` is on the allowlist for GFM task-list
 * checkboxes, and DOMPurify does not validate attributes per tag — so
 * `src` (allowed for `<img>`) would also survive on an authored
 * `<input type="image" src="...">`, which becomes an active image control
 * whose src the live DOM fetches on insertion. The
 * `uponSanitizeAttribute` hook below strips `src` — and any non-checkbox
 * `type` — from every input, closing that path at the sanitizer layer
 * (real-browser request trace: tests/e2e/article-editor-images.spec.ts).
 *
 * The allowlist is layered on DOMPurify's core protections (which always
 * drop `on*` event handlers and dangerous URI schemes such as
 * `javascript:`/`vbscript:`). The application-foundation spec requires
 * scripts, event handlers, javascript:/data: URIs, and embedded
 * script/iframe/object tags to be neutralized; an explicit allowlist makes
 * that intent structural instead of depending on a forbid list keeping up
 * with every resource-loading element the default profile permits.
 */
const DOMPURIFY_ALLOWED_TAGS: string[] = [
  // headings
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  // paragraphs
  "p",
  "br",
  // links
  "a",
  // lists (GFM task-list checkboxes are disabled <input>s marked renders
  // inside <li>; without a form or formaction they can do nothing)
  "ul",
  "ol",
  "li",
  "input",
  // emphasis and inline text
  "strong",
  "b",
  "em",
  "i",
  "s",
  "del",
  "ins",
  "mark",
  "sub",
  "sup",
  // code
  "code",
  "pre",
  // images — the only element the image finalizer governs
  "img",
];

/**
 * Explicit attribute allowlist. Everything else is stripped with its
 * value — including `srcset` (a secondary image-request vector), `style`,
 * and `formaction`. Inert `data-*`/`aria-*` attributes keep DOMPurify's
 * default allowance (they can neither load resources nor execute code);
 * the image finalizer must treat them as inert siblings, never as src
 * (verified end-to-end by the VECTOR_MD e2e test). `src` is safe on
 * `<img>` — the only element the image finalizer governs — because the
 * input hook below strips `src` from every `<input>`; `width`/`height`
 * are inert dimensions, not URLs; `class` is needed for marked's
 * language class on fenced code blocks; `type`/`checked`/`disabled` are
 * inert task-list checkbox state (a non-checkbox `type` is stripped by
 * the input hook, so no input can be an active image control).
 */
const DOMPURIFY_ALLOWED_ATTR: string[] = [
  // links
  "href",
  // links — set only by the external-link hook below, never authored
  "target",
  "rel",
  // links and images
  "title",
  // images only (img is the only allowed tag with src)
  "src",
  "alt",
  "width",
  "height",
  // fenced-code language classes
  "class",
  // ordered lists / list items
  "start",
  "reversed",
  "value",
  // task-list checkboxes (inert state, no URL, no action)
  "type",
  "checked",
  "disabled",
];

const purify = typeof window !== "undefined" ? DOMPurify(window) : DOMPurify;

/**
 * Input request boundary (task 4.2 review fix).
 *
 * `<input>` is on the tag allowlist only so GFM task-list checkboxes can
 * render — marked renders them as inert `<input type="checkbox" disabled>`.
 * But `src` is on the attribute allowlist (for `<img>`), and DOMPurify
 * does not validate attributes per tag: an authored
 * `<input type="image" src="...">` survives sanitization and becomes an
 * active image control in the live DOM, whose src the browser fetches on
 * insertion — a resource request the image finalizer never governs.
 *
 * This hook closes that path at the sanitizer layer:
 * - `src` is stripped from EVERY input — no input may carry a
 *   resource-loading URL;
 * - `type` is stripped unless it is `checkbox`, so no input can be an
 *   active image control (an untyped input defaults to an inert text
 *   field, and no form tag is allowed to submit it);
 * - the inert GFM task-list checkbox keeps its `type="checkbox"` and
 *   `disabled` state exactly as marked renders it.
 *
 * Verified against the live DOM with a real-browser request trace in
 * tests/e2e/article-editor-images.spec.ts ("excluded image input").
 */
purify.addHook("uponSanitizeAttribute", (currentNode, hookEvent) => {
  if (currentNode.nodeName.toUpperCase() !== "INPUT") return;
  if (hookEvent.attrName === "src") {
    hookEvent.keepAttr = false;
  } else if (
    hookEvent.attrName === "type" &&
    hookEvent.attrValue !== "checkbox"
  ) {
    hookEvent.keepAttr = false;
  }
});

/**
 * External-link behavior (task 4.5): preview links that point outside the
 * site — absolute `http(s):` or protocol-relative `//` URLs — open in a
 * new tab and carry `rel="noopener noreferrer"` so the new tab gets no
 * `window.opener` reference or referrer. Links whose href is relative to
 * the site (e.g. `/n/some-article`), a fragment, or any other scheme are
 * left untouched, so intra-site navigation stays in-tab.
 *
 * The attributes are set on the node during `uponSanitizeElement` — before
 * DOMPurify's per-attribute pass — and survive it because `target`/`rel`
 * are on the allowlist above. The hook only ever adds them to external
 * links; a relative link opens a new tab only if the author wrote
 * `target` into their own Markdown (the allowlist keeps authored values on
 * `<a>`, matching Eleventy's own rendered pages).
 */
purify.addHook("uponSanitizeElement", (currentNode, hookEvent) => {
  if (hookEvent.tagName !== "a") return;
  const node = currentNode as Element;
  const href = node.getAttribute("href");
  if (href && /^(?:https?:)?\/\//i.test(href)) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

/**
 * Render Markdown to HTML, sanitized so that unsanitized rendered Markdown
 * can never reach the DOM. Callers assign only this result (optionally
 * finalized for image sources — see `MarkdownPreview`) to a scoped element.
 */
export function renderMarkdownSafe(markdown: string): string {
  // `async: false` keeps this synchronous; the cast is safe because of that.
  const html = marked.parse(markdown, { async: false }) as string;
  return purify.sanitize(html, {
    ALLOWED_TAGS: DOMPURIFY_ALLOWED_TAGS,
    ALLOWED_ATTR: DOMPURIFY_ALLOWED_ATTR,
  });
}
