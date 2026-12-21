/**
 * Article date domain tests (task 3.1, design §5.2, spec "Article list").
 *
 * The row date is sourced only from the front-matter `date` field and must
 * never drift from the front-matter day because of timezone handling:
 *
 * - a bare date (`2026-01-05`) is a calendar day, not an instant — it must
 *   carry local calendar components (2026-01-05) in every timezone;
 * - a date-time with an explicit zone is an absolute instant (checked via
 *   UTC epoch);
 * - a zone-less date-time is local time;
 * - invalid values throw InvalidFrontMatterError (never silently missing).
 */
import { describe, expect, it } from "vitest";
import {
  filterArticleRows,
  formatArticleDate,
  InvalidFrontMatterError,
  parseArticleRow,
  sortArticleRows,
} from "../../src/web/articles";

function rowFor(markdown: string) {
  return parseArticleRow("post.md", markdown);
}

function withDate(value: string) {
  return `---
title: "Dated"
date: ${value}
---
Body.
`;
}

describe("parseArticleRow — front-matter date semantics", () => {
  it("returns a null date when the field is absent", () => {
    expect(rowFor("---\ntitle: \"Undated\"\n---\nBody.\n").date).toBeNull();
  });

  it("treats a bare date as a calendar day with local components (no drift)", () => {
    const date = rowFor(withDate("2026-01-05")).date;
    expect(date).not.toBeNull();
    expect(date!.getFullYear()).toBe(2026);
    expect(date!.getMonth()).toBe(0);
    expect(date!.getDate()).toBe(5);
  });

  it("renders a bare date exactly as the front-matter day", () => {
    const date = rowFor(withDate("2026-01-05")).date!;
    // Same formatter, same value as the component uses for the row: the
    // rendered text must equal the rendering of the local calendar day.
    expect(formatArticleDate(date)).toBe(formatArticleDate(new Date(2026, 0, 5)));
  });

  it("treats a Z date-time as an absolute instant (UTC epoch)", () => {
    const date = rowFor(withDate("2026-01-05T09:00:00Z")).date!;
    expect(date.getTime()).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));
  });

  it("treats an offset date-time as an absolute instant (UTC epoch)", () => {
    const date = rowFor(withDate("2026-01-05T09:30:00+05:30")).date!;
    expect(date.getTime()).toBe(Date.UTC(2026, 0, 5, 4, 0, 0));
  });

  it("treats a compact offset (+0530) as an absolute instant", () => {
    const date = rowFor(withDate("2026-01-05T09:30:00+0530")).date!;
    expect(date.getTime()).toBe(Date.UTC(2026, 0, 5, 4, 0, 0));
  });

  it("treats a zone-less date-time as local time", () => {
    const date = rowFor(withDate("2026-01-05T09:30:15")).date!;
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(0);
    expect(date.getDate()).toBe(5);
    expect(date.getHours()).toBe(9);
    expect(date.getMinutes()).toBe(30);
    expect(date.getSeconds()).toBe(15);
  });

  it("accepts the single-space separator Eleventy files sometimes carry", () => {
    const date = rowFor(withDate("2026-01-05 09:30:00")).date!;
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(0);
    expect(date.getDate()).toBe(5);
    expect(date.getHours()).toBe(9);
    expect(date.getMinutes()).toBe(30);
  });

  it.each([
    "2026-13-01", // impossible month
    "2026-02-30", // impossible day
    "2026-01-05T25:00:00", // impossible hour
    "2026-01-05T09:00:00+25:00", // impossible offset
    "2026/01/05", // not ISO 8601
    "not-a-date",
  ])("throws InvalidFrontMatterError for invalid date value %s", (value) => {
    expect(() => rowFor(withDate(value))).toThrow(InvalidFrontMatterError);
  });
});

describe("sortArticleRows — dated before undated in both orders", () => {
  const dated = parseArticleRow("a.md", withDate("2026-01-05"));
  const undated = parseArticleRow("b.md", "---\ntitle: \"B\"\n---\nBody.\n");

  it("keeps undated rows last for newest and oldest", () => {
    expect(sortArticleRows([undated, dated], "newest").map((r) => r.path)).toEqual([
      "a.md",
      "b.md",
    ]);
    expect(sortArticleRows([undated, dated], "oldest").map((r) => r.path)).toEqual([
      "a.md",
      "b.md",
    ]);
  });
});

/**
 * Client-side filter + search domain tests (task 3.2, design §5.2).
 *
 * The fixture mixes draft and published rows: one published row carries no
 * description, so search must fall back to the safe excerpt text.
 */
describe("filterArticleRows — task 3.2 client-side filter + search", () => {
  const draftA = parseArticleRow(
    "alpha.md",
    "---\ntitle: \"Alpha: First Post\"\ndescription: \"The very first article.\"\ndate: \"2026-01-05\"\ndraft: true\n---\n\nBody A.",
  );
  const publishedB = parseArticleRow(
    "beta.md",
    "---\ntitle: \"Beta: Second Post\"\ndate: \"2026-02-10\"\n---\n\nBeta body with bold text.",
  );
  const draftG = parseArticleRow(
    "gamma-draft.md",
    "---\ntitle: \"Gamma: Draft Notes\"\ndescription: \"Draft notes about gamma.\"\ndate: \"2026-03-01\"\ndraft: true\n---\n\nBody G.",
  );
  const rows = [draftA, publishedB, draftG];

  it("the all filter keeps every row", () => {
    expect(filterArticleRows(rows, "all", "").map((r) => r.path)).toEqual([
      "alpha.md",
      "beta.md",
      "gamma-draft.md",
    ]);
  });

  it("the draft filter keeps only draft rows", () => {
    expect(filterArticleRows(rows, "draft", "").map((r) => r.path)).toEqual([
      "alpha.md",
      "gamma-draft.md",
    ]);
  });

  it("the published filter keeps only published rows", () => {
    expect(filterArticleRows(rows, "published", "").map((r) => r.path)).toEqual([
      "beta.md",
    ]);
  });

  it("search matches titles case-insensitively", () => {
    expect(filterArticleRows(rows, "all", "GAMMA").map((r) => r.path)).toEqual([
      "gamma-draft.md",
    ]);
  });

  it("search matches descriptions", () => {
    expect(filterArticleRows(rows, "all", "the very first").map((r) => r.path)).toEqual([
      "alpha.md",
    ]);
  });

  it("search falls back to the excerpt when there is no description", () => {
    expect(filterArticleRows(rows, "all", "bold").map((r) => r.path)).toEqual([
      "beta.md",
    ]);
  });

  it("filter and search combine (intersection)", () => {
    expect(filterArticleRows(rows, "draft", "gamma").map((r) => r.path)).toEqual([
      "gamma-draft.md",
    ]);
    expect(filterArticleRows(rows, "published", "gamma")).toEqual([]);
    expect(filterArticleRows(rows, "draft", "beta")).toEqual([]);
  });

  it("a whitespace-only query matches everything", () => {
    expect(filterArticleRows(rows, "draft", "   ").map((r) => r.path)).toEqual([
      "alpha.md",
      "gamma-draft.md",
    ]);
  });

  it("returns no rows when nothing matches", () => {
    expect(filterArticleRows(rows, "all", "zzz")).toEqual([]);
  });
});

describe("parseArticleRow — embedded U+FEFF body and invalid front matter", () => {
  it("produces a row for a body with embedded U+FEFF (the article is not hidden)", () => {
    // The RogTop repro: a published article with U+FEFF scattered through the
    // body. The row parses (no throw); the excerpt is derived from the body.
    const markdown =
      `---\ntitle: "A Week"\ndescription: "It has been a week."\ndate: 2022-12-04\n---\n` +
      `It\uFEFF has\uFEFF been\uFEFF a\uFEFF week\uFEFF.\n`;
    const row = parseArticleRow("2022-12-04-its-been-a-week.md", markdown);
    expect(row.title).toBe("A Week");
    expect(row.date instanceof Date).toBe(true);
    expect(row.date?.getUTCFullYear()).toBe(2022);
    expect(row.status).toBe("published");
    // The excerpt reflects the (U+FEFF-bearing) body text.
    expect(row.excerpt).toContain("week");
  });

  it("throws InvalidFrontMatterError naming the file (never the file's content)", () => {
    // A genuinely invalid front matter is surfaced per file: the error names
    // the file and a fixed parser reason, never the file's content — so it is
    // safe to display as a warning while the other rows still render.
    const broken = `---\ntitle: "Broken"\nunterminated: front matter\n`;
    try {
      parseArticleRow("broken.md", broken);
      expect.unreachable("parseArticleRow should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidFrontMatterError);
      expect((err as InvalidFrontMatterError).message).toContain("broken.md");
      expect((err as InvalidFrontMatterError).message).toContain("front matter");
      // No file content leaks into the message.
      expect((err as InvalidFrontMatterError).message).not.toContain(
        "unterminated: front matter",
      );
    }
  });
});
