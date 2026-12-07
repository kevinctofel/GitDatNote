// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";

// DOMPurify cannot run under this project's happy-dom test environment: its
// iframe-based sandbox reads `window.defaultView.console`, which happy-dom's
// Window leaves null (and read-only, so it cannot be corrected). Under
// happy-dom DOMPurify therefore returns garbled output and crashes on
// `<iframe>` input. In a real browser DOMPurify sanitizes correctly.
//
// These tests therefore stand in for DOMPurify with a deterministic sanitizer
// and verify the PIPELINE CONTRACT that this codebase owns:
//   marked output is always routed through DOMPurify.sanitize, and the
//   sanitized result — never the raw rendered Markdown — is what is returned
//   (and is the only thing `MarkdownPreview` assigns to the DOM).
const sanitizeMock = vi.hoisted(() => vi.fn());
const addHookMock = vi.hoisted(() => vi.fn());

vi.mock("dompurify", () => ({
  default: () => ({ sanitize: sanitizeMock, addHook: addHookMock }),
}));

import { renderMarkdownSafe } from "../../src/web/markdown";

beforeEach(() => {
  sanitizeMock.mockReset();
});

describe("renderMarkdownSafe pipeline (marked -> DOMPurify -> DOM)", () => {
  it("runs marked and routes the rendered HTML through DOMPurify.sanitize", () => {
    sanitizeMock.mockImplementation((html: string) => "SANITIZED[" + html + "]");
    const out = renderMarkdownSafe("# Hello\n\nSome **bold** text.");

    // marked produced real HTML, and DOMPurify received exactly that HTML.
    expect(sanitizeMock).toHaveBeenCalledTimes(1);
    const passed = sanitizeMock.mock.calls[0][0] as string;
    expect(passed).toContain("<strong>bold</strong>");
    expect(passed).toContain("Hello");

    // The returned value is exactly DOMPurify's output: the raw rendered
    // Markdown never escapes to the caller.
    expect(out).toBe("SANITIZED[" + passed + "]");
    expect(out).not.toContain("**bold**");
  });

  it("returns DOMPurify's sanitized result for malicious Markdown (never the raw render)", () => {
    // Deterministic stand-in for DOMPurify: strip <script> blocks, on* handlers,
    // javascript: URLs, forbidden embed tags, and inline style attributes.
    sanitizeMock.mockImplementation((html: string) =>
      html
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/\son\w+\s*=\s*"[^"]*"/gi, "")
        .replace(/href\s*=\s*"javascript:[^"]*"/gi, "")
        .replace(/<(?:iframe|object|embed)\b[\s\S]*?(?:\/>|<\/(?:iframe|object|embed)>)/gi, "")
        .replace(/\sstyle\s*=\s*"[^"]*"/gi, ""),
    );

    expect(
      renderMarkdownSafe("Hello <script>alert('xss')</script> world"),
    ).not.toContain("<script>");
    expect(
      renderMarkdownSafe('![x](y) <img src=x onerror="alert(1)">'),
    ).not.toContain("onerror");
    expect(renderMarkdownSafe("[click](javascript:alert(1))")).not.toContain(
      "javascript:",
    );
    const embed = renderMarkdownSafe(
      '<iframe src="https://evil.test"></iframe><object data="x"></object>',
    );
    expect(embed).not.toContain("<iframe");
    expect(embed).not.toContain("<object");
  });

  it("passes the explicit tag/attribute allowlist through to DOMPurify.sanitize", () => {
    sanitizeMock.mockImplementation((html: string) => html);
    renderMarkdownSafe("hi");
    const opts = sanitizeMock.mock.calls[0][1] as Record<string, unknown>;
    // Task 4.2 content surface: headings, paragraphs, links, lists,
    // emphasis, code, images.
    expect(opts.ALLOWED_TAGS).toEqual(
      expect.arrayContaining([
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "p",
        "br",
        "a",
        "ul",
        "ol",
        "li",
        "strong",
        "em",
        "code",
        "pre",
        "img",
      ]),
    );
    // Media and other resource-loading elements are NOT on the allowlist —
    // the preview request boundary (task 4.2 review fix).
    for (const tag of [
      "video",
      "audio",
      "source",
      "track",
      "picture",
      "iframe",
      "object",
      "embed",
      "script",
      "style",
      "form",
      "svg",
      "math",
    ]) {
      expect(opts.ALLOWED_TAGS).not.toContain(tag);
    }
    expect(opts.ALLOWED_ATTR).toEqual(
      expect.arrayContaining([
        "href",
        "src",
        "alt",
        "title",
        "class",
        "width",
        "height",
      ]),
    );
    // No secondary image-request or resource vector survives.
    for (const attr of ["srcset", "style", "formaction", "data-src"]) {
      expect(opts.ALLOWED_ATTR).not.toContain(attr);
    }
  });

  it("hooks the sanitizer so no input can carry a resource-loading src or become an image control", () => {
    sanitizeMock.mockImplementation((html: string) => html);
    renderMarkdownSafe("hi");
    // The module registers the input boundary on the DOMPurify instance at
    // import time; capture the hook it registered.
    const calls = addHookMock.mock.calls.filter(
      ([h]) => h === "uponSanitizeAttribute",
    );
    expect(calls).toHaveLength(1);
    const hook = calls[0][1] as (
      node: Node,
      data: { attrName: string; attrValue: string | null; keepAttr: boolean },
    ) => void;
    const input = document.createElement("input");
    const img = document.createElement("img");
    const kept = (node: Node, attrName: string, attrValue: string | null) => {
      const data = { attrName, attrValue, keepAttr: true };
      hook(node, data);
      return data.keepAttr;
    };
    // src is stripped from every input, whatever its type — no input may
    // retain a resource-loading URL.
    expect(kept(input, "src", "https://x.example/a.png")).toBe(false);
    // Non-checkbox types are stripped (no active image control); the GFM
    // task-list checkbox keeps its type.
    expect(kept(input, "type", "image")).toBe(false);
    expect(kept(input, "type", "submit")).toBe(false);
    expect(kept(input, "type", "checkbox")).toBe(true);
    // Inert checkbox state passes through untouched.
    expect(kept(input, "checked", "checked")).toBe(true);
    expect(kept(input, "disabled", "")).toBe(true);
    // No effect on other elements: img keeps its src.
    expect(kept(img, "src", "a.png")).toBe(true);
  });

  it("drops srcset attributes before the output reaches the DOM (no secondary image requests)", () => {
    // Simulates DOMPurify honoring the explicit ALLOWED_ATTR list, which
    // does not include srcset — a real-browser request trace confirmed that
    // a sanitized <img srcset=...> inserted into the live DOM initiates a
    // request for the srcset URL, so the attribute must not survive
    // sanitization.
    sanitizeMock.mockImplementation((html: string) =>
      html.replace(/\ssrcset\s*=\s*"[^"]*"/gi, ""),
    );
    const out = renderMarkdownSafe(
      '<img src="a.png" srcset="https://img.example/l.png 1x" alt="x">',
    );
    expect(out).not.toContain("srcset");
    expect(out).not.toContain("img.example");
  });
});
