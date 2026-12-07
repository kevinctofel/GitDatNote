import { useEffect, useRef } from "react";
import { renderMarkdownSafe } from "../markdown";
import { finalizePreviewImages } from "../preview-images";

interface MarkdownPreviewProps {
  /** Raw Markdown source. */
  markdown: string;
  className?: string;
  /** The selected repository's owner (image-route context, task 4.2). */
  repoOwner?: string;
  /** The selected repository's name (image-route context, task 4.2). */
  repoName?: string;
  /** The repository's configured content root (server-provided). */
  repoContentRoot?: string;
  /** The article's path relative to the content root. */
  articlePath?: string;
}

/**
 * Renders Markdown into a scoped element. The only HTML ever assigned to the
 * DOM is the sanitized output of `renderMarkdownSafe` (marked → DOMPurify
 * with an explicit tag and attribute allowlist covering exactly the Task
 * 4.2 content surface — headings, paragraphs, links, lists, emphasis,
 * code, and images — design D-05); unsanitized
 * rendered Markdown or raw Markdown is never assigned to `innerHTML`.
 *
 * Image references (task 4.2) are finalized by `finalizePreviewImages`, a
 * pure string transformation (no DOM), applied to the sanitized HTML
 * before it reaches the live preview:
 *  - safe, supported, repository-relative images enter the live DOM with
 *    their authenticated image-route URL (resolved against the actual
 *    article directory — images may live outside the article content root
 *    but inside the repository), so no preliminary request to the authored
 *    SPA-relative URL can ever fire;
 *  - every other image reference is REJECTED by dropping its `<img>` tag
 *    from the string before insertion — no src, no element, no request;
 *  - external http(s) images are left untouched (existing behavior);
 *  - `srcset` and every other non-allowlisted resource-bearing attribute
 *    are stripped by the sanitizer (see `markdown.ts`); inert `data-*`/
 *    `aria-*` attributes keep DOMPurify's default allowance, and the
 *    finalizer treats them as inert siblings — so no secondary
 *    image-request vector reaches the live DOM; media elements
 *    (`<video>`, `<audio>`, `<source>`, …) and other resource-loading
 *    elements are likewise stripped before insertion, so the preview
 *    makes no requests outside the image policy (task 4.2 review fix);
 *  - `<input>` survives only as inert GFM task-list checkboxes: the
 *    sanitizer's `uponSanitizeAttribute` hook strips `src` from every
 *    input and any non-checkbox `type`, so no input can retain a
 *    resource-loading src or become an active image control (task 4.2
 *    review fix; real-browser request trace in
 *    tests/e2e/article-editor-images.spec.ts).
 * A real-browser request trace verified that DOMPurify's detached parse
 * initiates no image or media requests; what requests is the live-DOM
 * insertion parse, which now only ever sees the finalized URLs above.
 * Without repository context the sanitized HTML is used as-is.
 *
 * After sanitization, every link with an absolute `http(s)` href receives
 * `target="_blank"` and `rel="noopener noreferrer"` (design §5.4: external
 * links open in a new tab and never navigate the app away). The effect only
 * touches `a[href]` attributes on the already-sanitized DOM — it never
 * introduces new elements.
 */
export function MarkdownPreview({
  markdown,
  className,
  repoOwner,
  repoName,
  repoContentRoot,
  articlePath,
}: MarkdownPreviewProps) {
  // Image references are finalized as a pure string transformation on the
  // sanitized HTML, BEFORE the string is parsed into the live preview, so
  // the live DOM only ever receives safe route URLs, external http(s)
  // URLs, or no image element at all.
  const sanitized = renderMarkdownSafe(markdown);
  const html =
    repoOwner !== undefined &&
    repoName !== undefined &&
    repoContentRoot !== undefined &&
    articlePath !== undefined
      ? finalizePreviewImages(sanitized, {
          owner: repoOwner,
          repo: repoName,
          contentRoot: repoContentRoot,
          articlePath,
        })
      : sanitized;
  const rootRef = useRef<HTMLElement>(null);

  // Design §5.4: external links open in a new tab with noopener/noreferrer.
  // Runs after React commits the sanitized HTML (dangerouslySetInnerHTML is
  // applied during commit, before effects), keyed to the sanitized output.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>("a"))) {
      const href = link.getAttribute("href") ?? "";
      if (href.startsWith("http://") || href.startsWith("https://")) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
      }
    }
  }, [html]);

  return (
    <article
      ref={rootRef}
      className={className ? `markdown-preview ${className}` : "markdown-preview"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
