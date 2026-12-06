import { describe, expect, it } from "vitest";
import {
  SUPPORTED_IMAGE_EXTENSIONS,
  rewritePreviewImageSrc,
} from "../../src/web/preview-images";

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
