// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  SUPPORTED_IMAGE_EXTENSIONS,
  finalizePreviewImages,
  rewritePreviewImageSrc,
} from "../../src/web/preview-images";
import { renderMarkdownSafe } from "../../src/web/markdown";

/**
 * Task 4.2 (repository-image scenario) — unit tests for the client-side
 * image-URL rewriter. The rewriter resolves safe relative Markdown image
 * references against the ACTUAL article directory (which may place the
 * image outside the article content root but still inside the repository)
 * and rewrites them to the authenticated image route; everything unsafe
 * (traversal escaping the repository root, absolute paths, protocol-relative
 * paths, other schemes, unsupported formats) must never produce an
 * image-route URL. External http(s) URLs are left untouched.
 */

const CONTEXT = {
  owner: "octo",
  repo: "blog",
  // The article lives at journal/2026/post.md inside the repository.
  contentRoot: "journal",
  articlePath: "2026/post.md",
} as const;

const route = (path: string) =>
  `/api/repos/octo/blog/content/image?path=${encodeURIComponent(path)}`;

describe("rewritePreviewImageSrc", () => {
  it("rewrites a same-directory relative image against the article directory", () => {
    expect(
      rewritePreviewImageSrc({ src: "photo.png", ...CONTEXT }),
    ).toBe(route("journal/2026/photo.png"));
  });

  it("rewrites a nested relative image inside the article directory", () => {
    expect(
      rewritePreviewImageSrc({ src: "assets/chart.png", ...CONTEXT }),
    ).toBe(route("journal/2026/assets/chart.png"));
  });

  it("rewrites an image OUTSIDE the article content root but inside the repository", () => {
    // journal/2026/../../Images/photo.webp → Images/photo.webp (repo root)
    expect(
      rewritePreviewImageSrc({ src: "../../Images/photo.webp", ...CONTEXT }),
    ).toBe(route("Images/photo.webp"));
  });

  it("handles an empty content root (articles at the repository root)", () => {
    // Article at repository root 2026/post.md: a same-directory image is
    // just "photo.png" and resolves to 2026/photo.png.
    expect(
      rewritePreviewImageSrc({
        src: "photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "",
        articlePath: "2026/post.md",
      }),
    ).toBe(route("2026/photo.png"));
    // One level up lands at the repository root.
    expect(
      rewritePreviewImageSrc({
        src: "../photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "",
        articlePath: "2026/post.md",
      }),
    ).toBe(route("photo.png"));
    // Escaping the repository root from the repository root is rejected.
    expect(
      rewritePreviewImageSrc({
        src: "../../photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "",
        articlePath: "2026/post.md",
      }),
    ).toBeNull();
  });

  it("resolves against the article directory when the article is a top-level file", () => {
    // Article at content/photo.md: its directory is the content root, not
    // "content/photo.md" — a same-directory image is content/photo.png.
    expect(
      rewritePreviewImageSrc({
        src: "photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "content",
        articlePath: "photo.md",
      }),
    ).toBe(route("content/photo.png"));
    expect(
      rewritePreviewImageSrc({
        src: "Images/photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "content",
        articlePath: "photo.md",
      }),
    ).toBe(route("content/Images/photo.png"));
  });

  it("accepts supported extensions case-insensitively", () => {
    expect(
      rewritePreviewImageSrc({ src: "PHOTO.PNG", ...CONTEXT }),
    ).toBe(route("journal/2026/PHOTO.PNG"));
    for (const ext of ["jpeg", "jpg", "webp", "gif"]) {
      expect(
        rewritePreviewImageSrc({ src: `x.${ext}`, ...CONTEXT }),
      ).toBe(route(`journal/2026/x.${ext}`));
    }
  });

  it("strips query and fragment tails before resolving", () => {
    expect(
      rewritePreviewImageSrc({ src: "photo.png?v=1#frag", ...CONTEXT }),
    ).toBe(route("journal/2026/photo.png"));
  });

  it("leaves external http(s) URLs exactly untouched", () => {
    for (const src of [
      "https://example.com/img.png",
      "http://example.com/img.png",
    ]) {
      expect(rewritePreviewImageSrc({ src, ...CONTEXT })).toBe(src);
    }
  });

  it("never rewrites traversal that escapes the repository root", () => {
    expect(
      rewritePreviewImageSrc({ src: "../../../etc/passwd", ...CONTEXT }),
    ).toBeNull();
    expect(
      rewritePreviewImageSrc({ src: "../../../../../root.png", ...CONTEXT }),
    ).toBeNull();
  });

  it("never rewrites absolute or protocol-relative paths", () => {
    expect(rewritePreviewImageSrc({ src: "/abs.png", ...CONTEXT })).toBeNull();
    expect(
      rewritePreviewImageSrc({ src: "//cdn.example.com/x.png", ...CONTEXT }),
    ).toBeNull();
  });

  it("never rewrites other schemes (data, javascript, file, mailto, vbscript)", () => {
    for (const src of [
      "data:image/png;base64,iVBORw0KGgo=",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "mailto:a@b.c",
      "vbscript:msgbox",
    ]) {
      expect(rewritePreviewImageSrc({ src, ...CONTEXT })).toBeNull();
    }
  });

  it("never rewrites unsupported formats (text, html, no extension)", () => {
    for (const src of ["notes.txt", "page.html", "archive.svg", "binary", "README"]) {
      expect(rewritePreviewImageSrc({ src, ...CONTEXT })).toBeNull();
    }
  });

  it("rejects empty, bare-dot, and null sources", () => {
    expect(rewritePreviewImageSrc({ src: "", ...CONTEXT })).toBeNull();
    expect(rewritePreviewImageSrc({ src: "   ", ...CONTEXT })).toBeNull();
    expect(rewritePreviewImageSrc({ src: ".", ...CONTEXT })).toBeNull();
    expect(rewritePreviewImageSrc({ src: null, ...CONTEXT })).toBeNull();
  });

  it("is idempotent for already-rewritten URLs of this repository", () => {
    const rewritten = rewritePreviewImageSrc({ src: "photo.png", ...CONTEXT });
    expect(rewritten).toBeTypeOf("string");
    expect(rewritePreviewImageSrc({ src: rewritten, ...CONTEXT })).toBe(
      rewritten,
    );
  });

  it("does not treat this repository's route prefix from a different repository as its own", () => {
    const other = route("journal/2026/photo.png").replace(
      "/octo/blog/",
      "/mallory/blog/",
    );
    expect(rewritePreviewImageSrc({ src: other, ...CONTEXT })).toBeNull();
  });

  it("rejects everything when the article path itself cannot be placed", () => {
    expect(
      rewritePreviewImageSrc({
        src: "photo.png",
        owner: "octo",
        repo: "blog",
        contentRoot: "journal",
        articlePath: "../escape.md",
      }),
    ).toBeNull();
  });
});

describe("SUPPORTED_IMAGE_EXTENSIONS", () => {
  it("matches the server's image content-type sniff support list", () => {
    expect([...SUPPORTED_IMAGE_EXTENSIONS].sort()).toEqual(
      ["gif", "jpeg", "jpg", "png", "webp"].sort(),
    );
  });
});

/** Parse an already-finalized HTML string in a detached container. */
const docImgs = (html: string): HTMLImageElement[] => {
  const container = document.createElement("div");
  container.innerHTML = html;
  return Array.from(container.querySelectorAll("img"));
};

describe("finalizePreviewImages (task 4.2 review fix)", () => {
  it("rewrites a safe relative image to the route URL in sanitized HTML", () => {
    const out = finalizePreviewImages(
      '<p>before</p><img src="Images/photo.png" alt="p"><p>after</p>',
      CONTEXT,
    );
    const expected = route("journal/2026/Images/photo.png");
    // The src is rewritten IN PLACE on the sanitized string, before that
    // string is parsed into the live DOM (no post-insertion mutation).
    expect(out).toBe(`<p>before</p><img src="${expected}" alt="p"><p>after</p>`);
    // The authored SPA-relative URL must not survive into the live HTML.
    expect(out).not.toContain('src="Images/photo.png"');
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe(expected);
  });

  it("leaves external http(s) images and non-image content untouched", () => {
    const out = finalizePreviewImages(
      '<img src="https://example.com/i.png" alt="e"><a href="https://example.com/safe">x</a>',
      CONTEXT,
    );
    expect(out).toContain('src="https://example.com/i.png"');
    expect(out).toContain('href="https://example.com/safe"');
  });

  it("removes rejected image elements before insertion — no src, no element, no request", () => {
    const out = finalizePreviewImages(
      [
        '<img src="../../../secret.png" alt="traverse">',
        '<img src="/abs.png" alt="abs">',
        '<img src="notes.txt" alt="txt">',
        '<img src="data:image/png;base64,iVBORw0KGgo=" alt="data">',
        '<img alt="naked">', // the sanitizer already stripped the src
      ].join(""),
      CONTEXT,
    );
    const imgs = docImgs(out);
    // Only the src-less element survives; every rejected reference is gone.
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("alt")).toBe("naked");
    expect(imgs[0].hasAttribute("src")).toBe(false);
    for (const marker of ["secret.png", "/abs.png", "notes.txt", "data:image/png"]) {
      expect(out, marker).not.toContain(marker);
    }
  });

  it("removes a src-less empty-string src (it would request the page URL)", () => {
    const out = finalizePreviewImages('<img src="" alt="empty">', CONTEXT);
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(0);
  });

  it("is idempotent: finalizing already-finalized HTML changes nothing", () => {
    const once = finalizePreviewImages('<img src="photo.png" alt="a">', CONTEXT);
    expect(finalizePreviewImages(once, CONTEXT)).toBe(once);
  });

  it("leaves no trace of rejected image sources in the output (all three outcomes)", () => {
    const out = finalizePreviewImages(
      [
        '<img src="photo.png" alt="safe">',
        '<img src="/abs.png" alt="bad">',
        '<img src="https://example.com/i.png" alt="ext">',
      ].join(""),
      CONTEXT,
    );
    expect(out).not.toContain("data-orig-src");
    const imgs = docImgs(out);
    // Rejected image gone; safe image rewritable to the route; external kept.
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
    expect(imgs[1].getAttribute("src")).toBe("https://example.com/i.png");
  });

  it("round-trips sanitizer entity escaping (exactly one decode level)", () => {
    const out = finalizePreviewImages(
      '<img src="https://example.com/?a=1&amp;b=2" alt="esc">',
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe("https://example.com/?a=1&b=2");
  });
  it("round-trips numeric character references in attribute values", () => {
    // DOMPurify may serialize a `&` inside an attribute as `&#38;`; the
    // finalizer must decode the entity, keep/rewrite the URL, and re-encode
    // it so the live DOM ends up with the exact authored value.
    const out = finalizePreviewImages(
      '<img src="https://example.com/a.png?x=1&#38;y=2" alt="n">',
      CONTEXT,
    );
    expect(out).toBe('<img src="https://example.com/a.png?x=1&amp;y=2" alt="n">');
    const imgs = docImgs(out);
    expect(imgs[0].getAttribute("src")).toBe("https://example.com/a.png?x=1&y=2");
  });

  it("drops an external URL whose entity-decoded value carries an attribute-breaking quote", () => {
    // The sanitizer serializes a raw `"` in the URL as `&quot;`; once the
    // finalizer decodes it back, the URL no longer matches the syntactically
    // safe external-URL shape, so the reference is rejected (no element,
    // no request) rather than re-emitted.
    const out = finalizePreviewImages(
      '<img src="https://example.com/pic.png?a=1&amp;b=&quot;x&quot;" alt="q">',
      CONTEXT,
    );
    expect(out).toBe("");
  });

  it("does not mistake a data-src sibling for the real src (attribute-aware scan)", () => {
    const out = finalizePreviewImages(
      '<img data-src="https://probe.example/track.png" src="photo.png" alt="probe">',
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    // The real src is rewritten to the route; the data-src value is kept
    // inert (it never becomes the element's src).
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
    expect(imgs[0].getAttribute("data-src")).toBe("https://probe.example/track.png");
    expect(out).not.toContain('src="photo.png"');
  });

  it("rewrites a safe real src whose data-src sibling holds a rejected value", () => {
    // A rejected data-src value must not make the finalizer drop a tag
    // whose real src is safe.
    const out = finalizePreviewImages(
      '<img data-src="data:text/html,evil" src="photo.png" alt="keep">',
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
  });

  it("drops a rejected real src even when a data-src sibling looks safe", () => {
    const out = finalizePreviewImages(
      '<img data-src="https://probe.example/ok.png" src="../../../secret.png" alt="leak">',
      CONTEXT,
    );
    expect(out).toBe("");
  });

  it("does not end the tag at a > inside a quoted attribute value (raw form)", () => {
    // A `>` inside a quoted value must not terminate the tag; the real src
    // after it is still found and rewritten.
    const out = finalizePreviewImages(
      '<img data-note="x > y" src="photo.png" alt="quoted">',
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("data-note")).toBe("x > y");
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
  });

  it("does not end the tag at an entity-encoded > inside a quoted value", () => {
    // The browser serializer emits `&gt;` for a `>` in a quoted attribute
    // value; the scan must treat the whole quoted value as one token.
    const out = finalizePreviewImages(
      '<img data-note="x &gt; y" src="photo.png" alt="quoted">',
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("data-note")).toBe("x > y");
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
  });

  it("drops a rejected src that sits after a quoted attribute containing >", () => {
    const out = finalizePreviewImages(
      '<img data-note="x > y" src="/abs.png" alt="bad">',
      CONTEXT,
    );
    expect(out).toBe("");
  });

  it("finds the real src among single-quoted and mixed-quoted attributes", () => {
    const out = finalizePreviewImages(
      "<img alt='a' src='photo.png' data-x='b > c'>",
      CONTEXT,
    );
    const imgs = docImgs(out);
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute("src")).toBe(route("journal/2026/photo.png"));
  });
});

/**
 * Reproduce both review bypasses through the FULL client pipeline
 * (marked -> DOMPurify -> finalizePreviewImages), minus only the live-DOM
 * insertion (which the browser E2E covers with request traces):
 *
 *  - `data-src` sibling before the real `src`: the sanitizer keeps
 *    `data-*` attributes, so a first-`src`-regex finalizer rewrites or
 *    drops the tag based on the sibling's value, not the real src;
 *  - a `>` inside a quoted attribute value: happy-dom's sanitizer emits
 *    it raw, so a tag regex that stops at the first `>` truncates the tag
 *    and misses the real src that follows.
 */
describe("finalizePreviewImages through marked -> DOMPurify (full pipeline)", () => {
  const VCONTEXT = {
    owner: "octo",
    repo: "blog",
    contentRoot: "content",
    articlePath: "vectors.md",
  } as const;
  const vroute = (path: string) =>
    `/api/repos/octo/blog/content/image?path=${encodeURIComponent(path)}`;

  const VECTOR_HTML = [
    '<p><img data-src="https://probe.example/track.png" src="Images/photo.png" alt="probe"></p>',
    '<p><img data-src="data:text/html,evil" src="Images/photo.png" alt="keep"></p>',
    '<p><img data-src="https://probe.example/track2.png" src="../../secret.png" alt="leak"></p>',
    '<p><img data-note="x > y" src="Images/quoted.png" alt="quoted"></p>',
  ].join("\n");

  const byAlt = (imgs: HTMLImageElement[], alt: string) =>
    imgs.find((img) => img.getAttribute("alt") === alt);

  it("rewrites every safe real src and drops only the rejected tag", () => {
    const out = finalizePreviewImages(renderMarkdownSafe(VECTOR_HTML), VCONTEXT);
    const imgs = docImgs(out);
    // Three survivable images; the rejected traversal tag is dropped.
    expect(imgs).toHaveLength(3);
    expect(byAlt(imgs, "leak")).toBeUndefined();
    // Vector 1: the real src is rewritten to the route; the data-src
    // sibling stays inert and never becomes the element's src.
    const probe = byAlt(imgs, "probe");
    expect(probe?.getAttribute("src")).toBe(vroute("content/Images/photo.png"));
    expect(probe?.getAttribute("data-src")).toBe("https://probe.example/track.png");
    // Vector 2: the safe image survived its rejected data-src sibling.
    expect(byAlt(imgs, "keep")?.getAttribute("src")).toBe(
      vroute("content/Images/photo.png"),
    );
    // Vector 4: the quoted `>` value survives intact and the safe src
    // after it was still found and rewritten.
    const quoted = byAlt(imgs, "quoted");
    expect(quoted?.getAttribute("data-note")).toBe("x > y");
    expect(quoted?.getAttribute("src")).toBe(vroute("content/Images/quoted.png"));
  });

  it("never lets a script-scheme, local-file, or data img src survive the full pipeline (task 6.3)", () => {
    const md = [
      "![script](javascript:alert(1))",
      "![local](file:///etc/passwd)",
      "![data](data:image/png;base64,iVBORw0KGgo=)",
      "![safe](Images/photo.png)",
    ].join("\n\n");
    const out = finalizePreviewImages(renderMarkdownSafe(md), VCONTEXT);
    // No trace of a blocked src value survives: the sanitizer strips the
    // script-scheme and local-file attributes, and the finalizer drops
    // any rejected reference (including data:) before insertion, so the
    // browser can never request them.
    for (const marker of ["javascript:", "file:", "data:image", "alert(1)", "/etc/passwd", "iVBORw0KGgo"]) {
      expect(out, marker).not.toContain(marker);
    }
    // The safe relative image still resolves through the route.
    const imgs = docImgs(out);
    expect(byAlt(imgs, "safe")?.getAttribute("src")).toBe(vroute("content/Images/photo.png"));
  });
});
