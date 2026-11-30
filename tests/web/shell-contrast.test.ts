/**
 * GitDatNote 2.0 — shell chrome contrast audit (UI Task 2.4, test-only).
 *
 * Audits the task 2.3/2.4 approved shell token pairings against WCAG 2.2
 * thresholds across all six palettes × light/dark. The nav/rail label and
 * icon declarations (default, hover, active) and the --shell-active-cue
 * override chain are DERIVED from the real src/web/components/shell.css, so
 * this audit tracks the shipped CSS instead of a separately hardcoded copy
 * of those choices. Token values come from src/web/theme/tokens.ts (the
 * exact TS mirror of tokens.css); no browser is required.
 *
 * Thresholds (WCAG 2.2 SC 1.4.3 / 1.4.11):
 *  - 4.5:1 — normal text (< 18pt / < 14pt bold)
 *  - 3:1   — large text (>= 18pt / >= 14pt bold) and non-text UI components
 *
 * Approved shell choices (design.md §5.1 / §9, tasks 2.3–2.4), as declared in
 * shell.css:
 *  - Nav labels:    --text-secondary (default) / --text-primary (hover, active)
 *  - Nav active cue: --shell-active-cue inset bar + tint + bold (non-color cue)
 *  - --shell-active-cue: --accent-strong (light) / --accent (dark) /
 *    --text-primary (dark lavender) — the approved dark-lavender exception,
 *    because the accent does not reliably clear 3:1 on the accent-soft-dark
 *    tint there.
 *  - Hover/active backgrounds: color-mix(in srgb, tint 55%|100%, ...)
 *  - Focus ring:      --focus-ring (2px outline, 2px offset)
 *
 * The rail's active icon color is --shell-active-cue itself, so the cue
 * pairing doubles as the active-rail icon pairing.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import {
  ACCENT_ON_APP_TOKENS,
  ACCENT_TOKENS,
  NEUTRAL_TOKENS,
  PALETTES,
  SHARED_TOKENS,
  STATE_TOKENS,
  resolveFocusRing,
} from "../../src/web/theme/tokens";
import { contrastRatio, resolveColor } from "./contrast";

const SHELL_CSS_PATH = resolve(__dirname, "../../src/web/components/shell.css");

const hexToRgb = (hex: string): [number, number, number] => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null) throw new Error(`not a #RRGGBB hex: ${hex}`);
  return [
    parseInt(m[1].slice(0, 2), 16),
    parseInt(m[1].slice(2, 4), 16),
    parseInt(m[1].slice(4, 6), 16),
  ];
};

/** SRGB channel mix used by the approved color-mix(in srgb, tint 55%, …) hover/active backgrounds. */
const mixHex = (fg: string, bg: string, pctPct: number): string => {
  const a = hexToRgb(fg);
  const b = hexToRgb(bg);
  const p = pctPct / 100;
  const ch = (x: number, y: number) => Math.round(x * p + y * (1 - p));
  return `rgb(${ch(a[0], b[0])}, ${ch(a[1], b[1])}, ${ch(a[2], b[2])})`;
};

const toHex = (c: string): string => {
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(c);
  if (m === null) throw new Error(`not hex or rgb(): ${c}`);
  return `#${m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
};

interface CssRule {
  selector: string;
  /** declaration name -> value (later declarations win) */
  decls: Map<string, string>;
}

/**
 * Minimal deterministic CSS rule parser (same shape as the one in
 * tests/web/tokens.test.ts): comments are stripped, braces are walked, and
 * each rule is returned with its full declarations. @media-scoped rules are
 * tagged with their condition, so exact-selector lookups below only match
 * the attribute-driven rules the app actually applies (never the
 * prefers-color-scheme duplicates).
 */
function parseCssRules(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];

  function walk(text: string, media: string | null): void {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) break;
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const header = text.slice(i, open).trim();
      const body = text.slice(open + 1, j - 1);
      if (header.startsWith("@media")) {
        walk(body, `@media ${header.slice(6).trim()}`);
      } else if (header) {
        const selector = media ? `${media} >> ${header}` : header;
        const decls = new Map<string, string>();
        for (const m of body.matchAll(/(^|[{;\s])([a-z-]+)\s*:\s*([^;]+);/g)) {
          decls.set(m[2], m[3].trim());
        }
        rules.push({ selector, decls });
      }
      i = j;
    }
  }

  walk(source, null);
  return rules;
}

const SHELL_RULES = parseCssRules(readFileSync(SHELL_CSS_PATH, "utf8"));

/** The declaration of `prop` on the rule whose selector is exactly `selector`. */
function declFor(selector: string, prop: string): string {
  const rule = SHELL_RULES.find((r) => r.selector === selector);
  if (rule === undefined) {
    throw new Error(`selector not found in shell.css: ${selector}`);
  }
  const value = rule.decls.get(prop);
  if (value === undefined) {
    throw new Error(`"${prop}" is not declared on ${selector} in shell.css`);
  }
  return value;
}

/** A declaration of the form `var(--token)` → the referenced token name. */
function tokenRef(selector: string, prop: string): string {
  const value = declFor(selector, prop);
  const m = /^var\((--[a-z0-9-]+)\)$/i.exec(value);
  if (m === null) {
    throw new Error(
      `expected a var() token reference for ${prop} on ${selector}, got: ${value}`,
    );
  }
  return m[1];
}

/*
 * The shell.css-derived declarations audited below. Reading them at module
 * scope fails loudly (with the offending selector) if shell.css ever stops
 * declaring one of these properties.
 */
const NAV_DEFAULT_LABEL = tokenRef(".shell-nav-item:not(.settings-entry)", "color");
const NAV_HOVER_LABEL = tokenRef(".shell-nav-item:not(.settings-entry):hover", "color");
const NAV_ACTIVE_LABEL = tokenRef(
  '.shell-nav-item:not(.settings-entry)[aria-current="page"]',
  "color",
);
const RAIL_DEFAULT_ICON = tokenRef(".shell-rail-item", "color");
const RAIL_HOVER_ICON = tokenRef(".shell-rail-item:hover", "color");
const RAIL_ACTIVE_ICON = tokenRef('.shell-rail-item[aria-current="page"]', "color");
const TINT_LIGHT = tokenRef(".app-shell", "--shell-tint");
const TINT_DARK = tokenRef(':root[data-theme="dark"] .app-shell', "--shell-tint");
const CUE_LIGHT = tokenRef(".app-shell", "--shell-active-cue");
const CUE_DARK = tokenRef(':root[data-theme="dark"] .app-shell', "--shell-active-cue");
const CUE_LAVENDER_DARK = tokenRef(
  ':root[data-theme="dark"][data-palette="lavender"] .app-shell',
  "--shell-active-cue",
);

/** Which --shell-active-cue declaration applies for a palette/mode. */
const cueFor = (palette: string, mode: "light" | "dark"): string =>
  mode === "light" ? CUE_LIGHT : palette === "lavender" ? CUE_LAVENDER_DARK : CUE_DARK;

/** Which --shell-tint declaration applies for a mode. */
const tintFor = (mode: "light" | "dark"): string =>
  mode === "light" ? TINT_LIGHT : TINT_DARK;

/** The full token table for a palette/mode (same table the shipped CSS uses).
 * The two shell.css component tokens are included with their cascade-resolved
 * values so that declarations like `color: var(--shell-active-cue)` resolve
 * exactly as the browser computes them. */
const tokensFor = (
  palette: string,
  mode: "light" | "dark",
): Record<string, string> => ({
  ...SHARED_TOKENS,
  ...NEUTRAL_TOKENS[mode],
  ...STATE_TOKENS[mode],
  ...ACCENT_TOKENS[palette],
  "--accent-on-app": ACCENT_ON_APP_TOKENS[palette][mode],
  "--focus-ring": resolveFocusRing(palette, mode),
  "--shell-tint": `var(${tintFor(mode)})`,
  "--shell-active-cue": `var(${cueFor(palette, mode)})`,
});

interface Pairing {
  label: string;
  fg: string;
  bg: string;
  threshold: number;
}

interface NavState {
  navDefault: string;
  navHover: string;
  navActive: string;
  railDefault: string;
  railHover: string;
  railActive: string;
  cue: string;
  tint: string;
  hoverBg: string;
}

const pairingsFor = (v: (name: string) => string, n: NavState): Pairing[] => [
  { label: "nav item label (default)", fg: n.navDefault, bg: v("--surface-panel"), threshold: 4.5 },
  { label: "nav item label (hover)", fg: n.navHover, bg: n.hoverBg, threshold: 4.5 },
  { label: "nav item label (active)", fg: n.navActive, bg: n.tint, threshold: 4.5 },
  { label: "nav active inset bar (non-text)", fg: n.cue, bg: n.tint, threshold: 3 },
  { label: "Connect GitHub label", fg: v("--text-on-accent-strong"), bg: v("--accent-strong"), threshold: 4.5 },
  { label: "brand wordmark", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "repo area label", fg: v("--text-secondary"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo select text", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "repo idle/loading/empty text", fg: v("--text-secondary"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo error message", fg: v("--error"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo error retry button", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "selected-repo label (top bar/panel)", fg: v("--text-secondary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "selected-repo label (screen header/app)", fg: v("--text-secondary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "read-only badge (fixed pairing)", fg: v("--text-primary"), bg: v("--warning-soft"), threshold: 4.5 },
  { label: "screen h1", fg: v("--text-primary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "screen body / connect screen", fg: v("--text-secondary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "Help link (keyboard focusable)", fg: v("--text-primary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "rail icon (default, non-text)", fg: n.railDefault, bg: v("--surface-panel"), threshold: 3 },
  { label: "rail icon (hover, non-text)", fg: n.railHover, bg: n.hoverBg, threshold: 3 },
  { label: "rail icon (active, non-text)", fg: n.railActive, bg: n.tint, threshold: 3 },
  { label: "focus ring on panel", fg: v("--focus-ring"), bg: v("--surface-panel"), threshold: 3 },
  { label: "focus ring on app surface", fg: v("--focus-ring"), bg: v("--surface-app"), threshold: 3 },
];

test("shell chrome contrast passes for every palette and mode", () => {
  const failures: string[] = [];

  for (const palette of PALETTES) {
    for (const mode of ["light", "dark"] as const) {
      const tokens = tokensFor(palette, mode);
      const v = (name: string) => toHex(resolveColor(name, tokens));
      const tint = v(tintFor(mode));
      const cue = v(cueFor(palette, mode));
      const hoverBg = toHex(mixHex(tint, v("--surface-panel"), 55));

      for (const p of pairingsFor(v, {
        navDefault: v(NAV_DEFAULT_LABEL),
        navHover: v(NAV_HOVER_LABEL),
        navActive: v(NAV_ACTIVE_LABEL),
        railDefault: v(RAIL_DEFAULT_ICON),
        railHover: v(RAIL_HOVER_ICON),
        railActive: v(RAIL_ACTIVE_ICON),
        cue,
        tint,
        hoverBg,
      })) {
        const ratio = contrastRatio(p.fg, p.bg);
        if (ratio < p.threshold) {
          failures.push(
            `${p.label} [${palette}/${mode}]: ${ratio.toFixed(2)}:1 < ${p.threshold}:1 (${p.fg} on ${p.bg})`,
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`Contrast failures:\n  ${failures.join("\n  ")}`);
  }
});

test("active nav label and inset cue hold WCAG thresholds (derived from shell.css)", () => {
  // Focused regression guard for the task 2.4 fix: if the active nav label
  // or the --shell-active-cue override were changed in shell.css to a token
  // that fails its threshold, this assertion fails with the exact pairing
  // — even if every other chrome pairing still passes.
  const failures: string[] = [];

  for (const palette of PALETTES) {
    for (const mode of ["light", "dark"] as const) {
      const tokens = tokensFor(palette, mode);
      const v = (name: string) => toHex(resolveColor(name, tokens));
      const tint = v(tintFor(mode));
      const labelHex = v(NAV_ACTIVE_LABEL);
      const cueHex = v(cueFor(palette, mode));

      const labelRatio = contrastRatio(labelHex, tint);
      const cueRatio = contrastRatio(cueHex, tint);
      if (labelRatio < 4.5) {
        failures.push(
          `active nav label [${palette}/${mode}]: ${labelRatio.toFixed(2)}:1 < 4.5:1 (${labelHex} on ${tint})`,
        );
      }
      if (cueRatio < 3) {
        failures.push(
          `active inset cue [${palette}/${mode}]: ${cueRatio.toFixed(2)}:1 < 3:1 (${cueHex} on ${tint})`,
        );
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`Active nav/cue contrast failures:\n  ${failures.join("\n  ")}`);
  }
});

test("nav and rail hover/active backgrounds match the audited tint backgrounds (derived from shell.css)", () => {
  // The contrast calculation above models the hover background as the 55%
  // --shell-tint mix over the panel surface and the active background as
  // --shell-tint itself. These assertions pin that modeling to the CSS
  // actually shipped: if the hover mix ratio or the active background in
  // shell.css changed, this fails — the audit's background assumptions can
  // never silently drift from the real declarations.
  const HOVER_BG = "color-mix(in srgb, var(--shell-tint) 55%, transparent)";
  const ACTIVE_BG = "var(--shell-tint)";

  expect(declFor(".shell-nav-item:not(.settings-entry):hover", "background")).toBe(HOVER_BG);
  expect(declFor(".shell-rail-item:hover", "background")).toBe(HOVER_BG);
  expect(declFor('.shell-nav-item:not(.settings-entry)[aria-current="page"]', "background")).toBe(ACTIVE_BG);
  expect(declFor('.shell-rail-item[aria-current="page"]', "background")).toBe(ACTIVE_BG);
});
