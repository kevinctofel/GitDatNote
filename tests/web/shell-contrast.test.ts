import { test } from "vitest";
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

/**
 * GitDatNote 2.0 — Task 2.4 shell accessibility pass: WCAG contrast audit of
 * every shell-chrome text/non-text token pairing in src/web/components/
 * shell.css, evaluated against the REAL token values (design.md §3) for all
 * six palettes in both light and dark modes.
 *
 * Thresholds (WCAG 2.2):
 * - 1.4.3 text: 4.5:1 for body-size text (all shell labels below are ≤ 14px,
 *   so none qualify as "large text").
 * - 1.4.11 non-text: 3:1 for focus indicators and state-cue icons.
 *
 * Hover backgrounds use the CSS color-mix(in srgb, --shell-tint 55%,
 * transparent) compositing over the panel surface, exactly as the browser
 * resolves it (sRGB channel blend with alpha over the opaque background).
 */

const hexToRgb = (hex: string): [number, number, number] => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null) throw new Error(`not a #RRGGBB hex: ${hex}`);
  return [
    parseInt(m[1].slice(0, 2), 16),
    parseInt(m[1].slice(2, 4), 16),
    parseInt(m[1].slice(4, 6), 16),
  ];
};

/** CSS color-mix(in srgb, fg p%, transparent) resolved over opaque bg. */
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

interface Pairing {
  label: string;
  fg: string;
  bg: string;
  threshold: 4.5 | 3;
}

/**
 * The --shell-active-cue token from shell.css: --accent-strong in light,
 * the raw --accent in dark (accent-strong only reaches 2.37–2.61:1 on the
 * dark tints), with the scoped lavender-dark exception falling back to
 * --text-primary (12.1:1).
 */
const activeCue = (palette: string, mode: "light" | "dark"): string => {
  if (mode === "dark" && palette === "lavender") return "--text-primary";
  return mode === "light" ? "--accent-strong" : "--accent";
};

/**
 * One shell pairing per palette/mode. `tint` is the mode-dependent
 * --shell-tint (accent-soft light / accent-soft-dark dark, per shell.css)
 * and `hoverBg` is the 55% tint mix over the panel surface.
 */
const pairingsFor = (
  v: (name: string) => string,
  tint: string,
  hoverBg: string,
  palette: string,
  mode: "light" | "dark",
): Pairing[] => [
  // Navigation (sidebar + drawer), 14px/500 labels.
  { label: "nav item label (default)", fg: v("--text-secondary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "nav item label (hover)", fg: v("--text-primary"), bg: hoverBg, threshold: 4.5 },
  { label: "nav item label (active)", fg: v("--text-primary"), bg: tint, threshold: 4.5 },
  { label: "nav active inset bar (non-text)", fg: v(activeCue(palette, mode)), bg: tint, threshold: 3 },
  // Prominent Connect GitHub action (label unchanged on hover).
  { label: "Connect GitHub label", fg: v("--text-on-accent-strong"), bg: v("--accent-strong"), threshold: 4.5 },
  // Brand wordmark (20px/700).
  { label: "brand wordmark", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  // Repository area (12px labels, 14px select).
  { label: "repo area label", fg: v("--text-secondary"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo select text", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "repo idle/loading/empty text", fg: v("--text-secondary"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo error message", fg: v("--error"), bg: v("--surface-sunken"), threshold: 4.5 },
  { label: "repo error retry button", fg: v("--text-primary"), bg: v("--surface-panel"), threshold: 4.5 },
  // Selected-repository label (12px/500) in top bar + screen headers.
  { label: "selected-repo label (top bar/panel)", fg: v("--text-secondary"), bg: v("--surface-panel"), threshold: 4.5 },
  { label: "selected-repo label (screen header/app)", fg: v("--text-secondary"), bg: v("--surface-app"), threshold: 4.5 },
  // Read-only badge (12px/600 text): --text-primary on --warning-soft after
  // the task 2.4 fix (raw --warning measured 4.12:1 in light mode).
  { label: "read-only badge (fixed pairing)", fg: v("--text-primary"), bg: v("--warning-soft"), threshold: 4.5 },
  // Screen placeholders (h1 20px/700, body 14px).
  { label: "screen h1", fg: v("--text-primary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "screen body / connect screen", fg: v("--text-secondary"), bg: v("--surface-app"), threshold: 4.5 },
  { label: "Help link (keyboard focusable)", fg: v("--text-primary"), bg: v("--surface-app"), threshold: 4.5 },
  // Tablet icon rail (44px icon buttons; icons are non-text 3:1).
  { label: "rail icon (default, non-text)", fg: v("--text-secondary"), bg: v("--surface-panel"), threshold: 3 },
  { label: "rail icon (hover, non-text)", fg: v("--text-primary"), bg: hoverBg, threshold: 3 },
  { label: "rail icon (active, non-text)", fg: v(activeCue(palette, mode)), bg: tint, threshold: 3 },
  // Approved focus indicator: 2px --focus-ring with 2px offset (non-text).
  { label: "focus ring on panel", fg: v("--focus-ring"), bg: v("--surface-panel"), threshold: 3 },
  { label: "focus ring on app surface", fg: v("--focus-ring"), bg: v("--surface-app"), threshold: 3 },
];

test("shell chrome contrast passes for every palette and mode", () => {
  const failures: string[] = [];
  const minimums = new Map<string, number>();

  for (const palette of PALETTES) {
    for (const mode of ["light", "dark"] as const) {
      const tokens: Record<string, string> = {
        ...SHARED_TOKENS,
        ...NEUTRAL_TOKENS[mode],
        ...STATE_TOKENS[mode],
        ...ACCENT_TOKENS[palette],
        "--accent-on-app": ACCENT_ON_APP_TOKENS[palette][mode],
        "--focus-ring": resolveFocusRing(palette, mode),
      };
      const v = (name: string) => toHex(resolveColor(name, tokens));
      const tint = v(mode === "light" ? "--accent-soft" : "--accent-soft-dark");
      const panel = v("--surface-panel");
      const hoverBg = toHex(mixHex(tint, panel, 55));

      for (const p of pairingsFor(v, tint, hoverBg, palette, mode)) {
        const ratio = contrastRatio(p.fg, p.bg);
        const key = `${p.label} [${palette}/${mode}]`;
        const prev = minimums.get(p.label) ?? Infinity;
        minimums.set(p.label, Math.min(prev, ratio));
        if (ratio < p.threshold) {
          failures.push(
            `${key}: ${ratio.toFixed(2)}:1 < ${p.threshold}:1 (${p.fg} on ${p.bg})`,
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`Shell contrast failures:\n  ${failures.join("\n  ")}`);
  }
  console.log(
    "Shell contrast minimums (worst across 12 palette/mode combos):\n  " +
      [...minimums.entries()]
        .map(([k, r]) => `${k}: ${r.toFixed(2)}:1`)
        .join("\n  "),
  );
});
