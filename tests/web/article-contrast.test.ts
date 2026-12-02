/**
 * GitDatNote 2.0 — Articles screen contrast regression (task 3.1, test-only).
 *
 * Focused checks against the ACTUAL CSS/token pairings of article-list.css:
 * the Article date, the Draft and Published status badges, and the
 * list-level error text must all measure >= 4.5:1 in both appearance modes
 * (WCAG 2.2 §1.4.3, normal text).
 *
 * These tests read the real component stylesheet and the approved design
 * tokens (no palette values are re-declared here), so any future change to
 * a pairing in article-list.css — or to an approved token it references —
 * that drops a pairing below 4.5:1 fails this suite. They complement
 * tests/web/contrast.test.ts, which pins the token values themselves.
 */

import { readFileSync } from "node:fs";

import { describe, it, expect } from "vitest";

import {
  ACCENT_TOKENS,
  NEUTRAL_TOKENS,
  SHARED_TOKENS,
  STATE_TOKENS,
  type ThemeMode,
} from "../../src/web/theme/tokens";
import { contrastRatio, resolveColor, type TokenMap } from "./contrast";

const MODES: readonly ThemeMode[] = ["light", "dark"];

const ARTICLE_CSS = readFileSync(
  new URL("../../src/web/components/article-list.css", import.meta.url),
  "utf8",
);

/** Approved token map for a mode (default palette: lavender). */
function tokensForMode(mode: ThemeMode): TokenMap {
  return {
    ...SHARED_TOKENS,
    ...NEUTRAL_TOKENS[mode],
    ...STATE_TOKENS[mode],
    ...ACCENT_TOKENS.lavender,
  };
}

/**
 * The token name referenced by a CSS declaration value (`var(--token)`).
 * `resolveColor` takes a token NAME and resolves it through the approved
 * token map; the raw `var(...)` expression from the CSS is not accepted.
 */
function tokenRef(value: string | undefined, where: string): string {
  const match = /^var\((--[a-z0-9-]+)\)$/.exec(value ?? "");
  if (match === null) {
    throw new Error(
      `expected a var(--token) value in ${where}, got ${JSON.stringify(value)}`,
    );
  }
  return match[1];
}

/** Declarations (property -> value) of one rule, by exact selector. */
function declarationsFor(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (match === null) {
    throw new Error(`rule ${selector} not found in article-list.css`);
  }
  // Strip comments first: ratios like "4.5:1" inside a comment would
  // otherwise be parsed as (garbage) declarations.
  const declarations: Record<string, string> = {};
  for (const decl of match[2].replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const index = decl.indexOf(":");
    if (index === -1) continue;
    declarations[decl.slice(0, index).trim()] = decl.slice(index + 1).trim();
  }
  return declarations;
}

interface Pairing {
  foreground: string;
  background: string;
}

/**
 * Resolve a text/background pairing from the real CSS for a mode. When the
 * element's own rule sets no background (the date inherits it), the pairing
 * falls back to the owning container's rule — e.g. the row's panel surface,
 * exactly what the browser paints behind the text.
 */
function pairing(
  selector: string,
  fallbackBackgroundSelector: string,
  mode: ThemeMode,
): Pairing {
  const tokens = tokensForMode(mode);
  const decls = declarationsFor(ARTICLE_CSS, selector);
  const hasOwnBackground =
    decls["background"] !== undefined ||
    decls["background-color"] !== undefined;
  const backgroundDecls = hasOwnBackground
    ? decls
    : declarationsFor(ARTICLE_CSS, fallbackBackgroundSelector);
  const foregroundToken = tokenRef(decls["color"], `${selector} color`);
  const backgroundToken = tokenRef(
    backgroundDecls["background"] ?? backgroundDecls["background-color"],
    `${selector} background`,
  );
  return {
    foreground: resolveColor(foregroundToken, tokens),
    background: resolveColor(backgroundToken, tokens),
  };
}

function ratio(pairing: Pairing): number {
  return contrastRatio(pairing.foreground, pairing.background);
}

describe("article-list.css: text pairings meet 4.5:1 in both modes", () => {
  it("Article date on the row panel (light & dark)", () => {
    for (const mode of MODES) {
      // The date sets no background: the painted surface behind it is the
      // list panel (.article-row itself is transparent).
      const p = pairing(".article-date", ".article-list", mode);
      expect(ratio(p), mode).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("Published badge on its success-soft fill (light & dark)", () => {
    for (const mode of MODES) {
      const p = pairing(".article-badge-published", ".article-row", mode);
      expect(ratio(p), mode).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("Draft badge on its sunken fill (light & dark)", () => {
    for (const mode of MODES) {
      const p = pairing(".article-badge-draft", ".article-row", mode);
      expect(ratio(p), mode).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("list-level error text on its error-soft fill (light & dark)", () => {
    for (const mode of MODES) {
      const p = pairing(".article-error p", ".article-error", mode);
      expect(ratio(p), mode).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("article-list.css: pairings keep their approved semantics", () => {
  it("the Published badge keeps its green identity (success-soft fill)", () => {
    for (const mode of MODES) {
      const tokens = tokensForMode(mode);
      const decls = declarationsFor(ARTICLE_CSS, ".article-badge-published");
      expect(resolveColor(tokenRef(decls["background"], ".article-badge-published background"), tokens)).toBe(
        resolveColor("--success-soft", tokens),
      );
    }
  });

  it("the Article date sits on the panel surface (not a recolored row)", () => {
    for (const mode of MODES) {
      const tokens = tokensForMode(mode);
      const decls = declarationsFor(ARTICLE_CSS, ".article-date");
      // The date rule itself sets no background: it inherits the list panel.
      expect(decls["background"]).toBeUndefined();
      expect(decls["background-color"]).toBeUndefined();
      const listDecls = declarationsFor(ARTICLE_CSS, ".article-list");
      expect(
        resolveColor(tokenRef(listDecls["background"], ".article-list background"), tokens),
      ).toBe(resolveColor("--surface-panel", tokens));
    }
  });
});
