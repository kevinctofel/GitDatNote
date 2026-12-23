// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  buildImageMarkdown,
  escapeImageAltText,
  insertImageMarkdown,
  validateInsertImageUrl,
} from "../../src/web/image-insertion";
import { renderMarkdownSafe } from "../../src/web/markdown";
import { finalizePreviewImages } from "../../src/web/preview-images";

/** Mirrors INVALID_ABSOLUTE_URL_ERROR in src/web/image-insertion.ts. */
const INVALID_ABSOLUTE_URL_ERROR =
  "The image URL is not a valid absolute URL. Enter a complete address, e.g. https://example.com/i.png.";

describe("validateInsertImageUrl (task 6.1)", () => {
  it("accepts a valid http(s) URL and trims surrounding whitespace", () => {
    expect(validateInsertImageUrl("  https://example.com/i.png  ")).toEqual({
      ok: true,
      url: "https://example.com/i.png",
    });
    expect(validateInsertImageUrl("http://example.com/i.png")).toEqual({
      ok: true,
      url: "http://example.com/i.png",
    });
  });

  it("rejects a host-less URL (the platform parser refuses the empty authority)", () => {
    // The scheme regex alone would accept this; `new URL` throws on the
    // empty authority of a special scheme, so nothing unrenderable is
    // ever inserted.
    expect(validateInsertImageUrl("http://:8080/i.png")).toEqual({
      ok: false,
      error: INVALID_ABSOLUTE_URL_ERROR,
    });
  });

  it("rejects an empty authority before the platform parser can reinterpret it", () => {
    // `new URL("https:///path")` reinterprets the empty authority as host
    // "path" (probe-verified), so the explicit nonempty-authority check
    // runs before the parser, not after it.
    expect(validateInsertImageUrl("https:///path")).toEqual({
      ok: false,
      error: INVALID_ABSOLUTE_URL_ERROR,
    });
  });

  it("rejects an invalid port (the platform parser refuses it)", () => {
    for (const raw of [
      "https://example.com:99999/i.png",
      "https://example.com:abc/i.png",
    ]) {
      expect(validateInsertImageUrl(raw)).toEqual({
        ok: false,
        error: INVALID_ABSOLUTE_URL_ERROR,
      });
    }
  });

  it("accepts a valid URL and preserves its exact text (case, query, percent-encoding)", () => {
    const url = "https://Example.COM/i.png?alt=%20cat&size=large";
    expect(validateInsertImageUrl(url)).toEqual({ ok: true, url });
  });

  it("accepts URLs with balanced parentheses (Wikipedia-style)", () => {
    expect(
      validateInsertImageUrl("https://en.wikipedia.org/wiki/Foo_(bar).png"),
    ).toEqual({
      ok: true,
      url: "https://en.wikipedia.org/wiki/Foo_(bar).png",
    });
  });

  it("rejects an empty or whitespace-only URL with a specific prompt", () => {
    expect(validateInsertImageUrl("")).toEqual({
      ok: false,
      error: "Enter an image URL.",
    });
    expect(validateInsertImageUrl("   ")).toEqual({
      ok: false,
      error: "Enter an image URL.",
    });
  });

  it("rejects non-http(s) and relative URLs with the scheme requirement", () => {
    for (const raw of [
      "ftp://example.com/i.png",
      "example.com/i.png",
      "/images/i.png",
      "images/i.png",
      "data:image/png;base64,AAAA",
      "//example.com/i.png",
    ]) {
      expect(validateInsertImageUrl(raw)).toEqual({
        ok: false,
        error: "The image URL must start with http:// or https://.",
      });
    }
  });

  it("rejects an uppercase scheme, matching the preview pipeline's acceptance set", () => {
    // isHttpUrl is case-sensitive; accepting HTTPS:// here would insert a
    // URL the preview finalizer silently drops.
    expect(validateInsertImageUrl("HTTPS://EXAMPLE.COM/I.PNG")).toEqual({
      ok: false,
      error: "The image URL must start with http:// or https://.",
    });
  });

  it("rejects internal whitespace with a percent-encoding hint", () => {
    expect(validateInsertImageUrl("https://example.com/a b.png")).toEqual({
      ok: false,
      error:
        "The image URL cannot contain spaces. Percent-encode spaces as %20.",
    });
    expect(validateInsertImageUrl("https://example.com/a\tb.png")).toEqual({
      ok: false,
      error:
        "The image URL cannot contain spaces. Percent-encode spaces as %20.",
    });
  });

  it("rejects quote and angle-bracket characters", () => {
    for (const raw of [
      'https://example.com/"q".png',
      "https://example.com/it's.png",
      "https://example.com/<tag>.png",
    ]) {
      expect(validateInsertImageUrl(raw)).toEqual({
        ok: false,
        error:
          "The image URL cannot contain quote or angle-bracket characters.",
      });
    }
  });

  it("rejects backslashes (escape characters in Markdown destinations)", () => {
    expect(validateInsertImageUrl("https://example.com/a\\b.png")).toEqual({
      ok: false,
      error: "The image URL cannot contain backslashes.",
    });
  });

  it("rejects control characters", () => {
    expect(
      validateInsertImageUrl("https://example.com/i\u0001.png"),
    ).toEqual({
      ok: false,
      error: "The image URL cannot contain control characters.",
    });
    expect(
      validateInsertImageUrl("https://example.com/i\u007F.png"),
    ).toEqual({
      ok: false,
      error: "The image URL cannot contain control characters.",
    });
  });

  it("rejects unbalanced parentheses in both directions", () => {
    // Probe-verified: marked truncates a destination at an unmatched `)`
    // (`![alt](https://ex.com/a)b.png)` renders src `https://ex.com/a`
    // plus stray text `b.png)`), and an unclosed `(` breaks the link.
    expect(validateInsertImageUrl("https://example.com/a(b.png")).toEqual({
      ok: false,
      error: "The image URL contains unbalanced parentheses.",
    });
    expect(validateInsertImageUrl("https://example.com/a)b.png)")).toEqual({
      ok: false,
      error: "The image URL contains unbalanced parentheses.",
    });
  });
});

describe("escapeImageAltText (task 6.1)", () => {
  it("encodes the structure-breaking characters as HTML references", () => {
    expect(escapeImageAltText("A cat")).toBe("A cat");
    expect(escapeImageAltText("a[b]c")).toBe("a&#91;b&#93;c");
    expect(escapeImageAltText("a\\b")).toBe("a&#92;b");
    // Ampersand is encoded first, so a user-typed `[`/`]`/`\` never
    // combines with an entity introducer: `a\[b` encodes to
    // `a&#92;&#91;b`, which decodes once to exactly `a\[b`.
    expect(escapeImageAltText("a\\[b")).toBe("a&#92;&#91;b");
    expect(escapeImageAltText("")).toBe("");
  });

  it("encodes ampersands but passes quotes and angle brackets through (sanitizer-safe)", () => {
    // Probe-verified through marked + DOMPurify: quotes and angle brackets
    // render literally inside the quoted attribute, and `&amp;` decodes
    // once to `&` — none of them need structural escaping.
    expect(escapeImageAltText('a"b&c<d>e')).toBe('a"b&amp;c<d>e');
  });
});

describe("buildImageMarkdown (task 6.1)", () => {
  it("builds the bare ![alt](url) form", () => {
    expect(buildImageMarkdown("https://example.com/i.png", "A cat")).toBe(
      "![A cat](https://example.com/i.png)",
    );
  });

  it("encodes the alt text and supports an empty alt (decorative)", () => {
    expect(buildImageMarkdown("https://example.com/i.png", "a[b]")).toBe(
      "![a&#91;b&#93;](https://example.com/i.png)",
    );
    expect(buildImageMarkdown("https://example.com/i.png", "")).toBe(
      "![](https://example.com/i.png)",
    );
  });
});

describe("insertImageMarkdown (task 6.1)", () => {
  it("splices at the caret and reports the position just past the insertion", () => {
    // Position 5 in "Hello world" is between "Hello" and the space.
    const result = insertImageMarkdown("Hello world", 5, 5, "![alt](u)");
    expect(result.text).toBe("Hello![alt](u) world");
    expect(result.caret).toBe(5 + "![alt](u)".length);
  });

  it("replaces the current selection", () => {
    const result = insertImageMarkdown("Hello world", 0, 5, "![alt](u)");
    expect(result.text).toBe("![alt](u) world");
  });

  it("clamps out-of-range and inverted positions", () => {
    expect(insertImageMarkdown("abc", 99, 99, "X").text).toBe("abcX");
    expect(insertImageMarkdown("abc", -5, -1, "X").text).toBe("Xabc");
    expect(insertImageMarkdown("abc", 2, 1, "X").text).toBe("abXc");
    expect(insertImageMarkdown("", 0, 0, "X")).toEqual({
      text: "X",
      caret: 1,
    });
  });
});

describe("inserted Markdown through the real preview pipeline (task 6.1)", () => {
  const CTX = {
    owner: "octo",
    repo: "blog",
    contentRoot: "",
    articlePath: "alpha.md",
  };

  function renderedImage(markdown: string): HTMLImageElement | null {
    const html = finalizePreviewImages(renderMarkdownSafe(markdown), CTX);
    const doc = new DOMParser().parseFromString(html, "text/html");
    return doc.querySelector("img");
  }

  /** Asserts alt text survives the real pipeline character-for-character. */
  function roundTrips(alt: string): void {
    const img = renderedImage(
      buildImageMarkdown("https://example.com/i.png", alt),
    );
    expect(img).not.toBeNull();
    expect(img!.getAttribute("alt")).toBe(alt);
  }

  it("renders an inserted image with the authored URL and alt text", () => {
    const md = buildImageMarkdown("https://example.com/i.png", "A cat");
    const img = renderedImage(md);
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("https://example.com/i.png");
    expect(img!.getAttribute("alt")).toBe("A cat");
  });

  it("keeps a balanced-parenthesis URL intact end to end", () => {
    // The probe-verified failure mode: marked truncates an unbalanced or
    // angle-wrapped destination, so the dialog never accepts those.
    const md = buildImageMarkdown(
      "https://en.wikipedia.org/wiki/Foo_(bar).png",
      "Foo",
    );
    const img = renderedImage(md);
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe(
      "https://en.wikipedia.org/wiki/Foo_(bar).png",
    );
  });

  it("renders quotes, ampersands, angle brackets, and brackets literally", () => {
    const md = buildImageMarkdown("https://example.com/i.png", 'a"b&c<d>[e]f');
    const img = renderedImage(md);
    expect(img).not.toBeNull();
    expect(img!.getAttribute("alt")).toBe('a"b&c<d>[e]f');
  });

  it("round-trips literal backslashes exactly — mid-text, trailing, repeated, alone", () => {
    // The old backslash-escaping doubled literal backslashes (`a\b`
    // rendered as `a\\b`) and could not represent a trailing backslash
    // at all: raw `![a\]` does not even parse as an image (probe).
    // Character-reference encoding round-trips every form exactly.
    roundTrips("a\\b");
    roundTrips("a\\");
    roundTrips("a\\\\b");
    roundTrips("\\");
  });

  it("round-trips a backslash adjacent to a bracket exactly", () => {
    roundTrips("a\\[b");
    roundTrips("a\\]b");
    roundTrips("\\[b]");
    roundTrips("[\\]");
  });

  it("round-trips entity-like literal text exactly", () => {
    // `&amp;` must render as the literal text `&amp;` — the ampersand
    // is encoded first, so the pipeline decodes exactly once — not `&`.
    roundTrips("&amp;");
    roundTrips("a&amp;b");
    roundTrips("a&#92;b");
    roundTrips("&");
  });

  it("renders an empty alt as an empty attribute (not an omitted one)", () => {
    const md = buildImageMarkdown("https://example.com/i.png", "");
    const img = renderedImage(md);
    expect(img).not.toBeNull();
    expect(img!.hasAttribute("alt")).toBe(true);
    expect(img!.getAttribute("alt")).toBe("");
  });
});