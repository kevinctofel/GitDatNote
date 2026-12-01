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
