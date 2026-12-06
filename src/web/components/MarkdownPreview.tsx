import { useEffect, useRef } from "react";
import { renderMarkdownSafe } from "../markdown";
import { rewritePreviewImageSrc } from "../preview-images";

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
 * with an explicit conservative allowlist, design D-05); unsanitized
 * rendered Markdown is never assigned to `innerHTML`.
 *
 * After sanitization, every link with an absolute `http(s)` href receives
 * `target="_blank"` and `rel="noopener noreferrer"` (design §5.4: external
 * links open in a new tab and never navigate the app away). The effect only
 * touches `a[href]` attributes on the already-sanitized DOM — it never
 * introduces new elements.
 *
 * Task 4.2 (repository-image scenario): when the optional repository
 * context is provided, a second post-commit pass rewrites ONLY safe
 * repository-relative image URLs to the authenticated image route,
 * resolving each reference against the actual article directory (images
 * may live outside the article content root but inside the repository).
 * The existing sanitizer and external-image behavior are preserved:
 * external http(s) URLs are left untouched, and unsafe references
 * (absolute, protocol-relative, other schemes, unsupported extensions,
 * traversal escaping the repository root) never produce an image-route
 * URL.
 */
export function MarkdownPreview({
  markdown,
  className,
  repoOwner,
  repoName,
  repoContentRoot,
  articlePath,
}: MarkdownPreviewProps) {
  const html = renderMarkdownSafe(markdown);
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

  // Task 4.2: rewrite safe repository-relative image srcs to the
  // authenticated image route. Same post-commit pattern as the link pass;
  // it only touches img `src` attributes on the already-sanitized DOM and
  // never introduces elements. The rewriter is idempotent, so re-runs as
  // the article text (or the selected repository) changes are safe.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (
      repoOwner === undefined ||
      repoName === undefined ||
      repoContentRoot === undefined ||
      articlePath === undefined
    ) {
      return;
    }
    const context = {
      owner: repoOwner,
      repo: repoName,
      contentRoot: repoContentRoot,
      articlePath,
    };
    for (const img of Array.from(root.querySelectorAll<HTMLImageElement>("img"))) {
      const next = rewritePreviewImageSrc({ src: img.getAttribute("src"), ...context });
      if (next !== null && next !== img.getAttribute("src")) {
        img.setAttribute("src", next);
      }
    }
  }, [html, repoOwner, repoName, repoContentRoot, articlePath]);

  return (
    <article
      ref={rootRef}
      className={className ? `markdown-preview ${className}` : "markdown-preview"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
