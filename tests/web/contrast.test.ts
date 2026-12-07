import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  ACCENT_ON_APP_TOKENS,
  ACCENT_TOKENS,
  NEUTRAL_TOKENS,
  PALETTES,
  SHARED_TOKENS,
  STATE_TOKENS,
  resolveFocusRing,
} from "../../src/web/theme/tokens";
import type { Palette, ThemeMode } from "../../src/web/theme/tokens";
import {
  contrastRatio,
  relativeLuminance,
  resolveColor,
} from "./contrast";

/**
 * Task 1.2 — WCAG 2.2 AA contrast validation for the implemented tokens.
 *
 * Source of truth: the published TypeScript token exports in
 * `src/web/theme/tokens.ts` (SHARED_TOKENS, NEUTRAL_TOKENS, STATE_TOKENS,
 * ACCENT_TOKENS, ACCENT_ON_APP_TOKENS, resolveFocusRing).
 * CSS-variable references such as `--focus-ring: var(--accent)` are resolved
 * to the selected palette's actual colors before any calculation.
 *
 * All ratios are unrounded for assertions; rounding appears only in the
 * human-readable matrix log. Thresholds are the Task 1.2 requirements:
 * primary-button label (`--text-on-accent-strong`) on `--accent-strong`
 * ≥ 4.5:1, body text on `--surface-app` / `--surface-panel` ≥ 4.5:1,
 * accent icon/large text (`--accent-on-app`) on neutral surfaces ≥ 3:1,
 * focus ring (`--focus-ring`) ≥ 3:1 against adjacent neutral surfaces.
 *
 * Task 1.2 scoped exceptions — the raw brand accent is not appropriate for
 * every foreground pairing:
 * - Primary buttons use the dedicated `--text-on-accent-strong` token
 *   (#FFFFFF both modes) — NOT the general-purpose `--text-inverse`
 *   token, which measures below 4.5:1 in 10 of the 12 palette × mode
 *   combinations (see the "regression pairing" describe below).
 * - Accent icons/large text and focus rings in Clay light: raw Clay
 *   #B68774 measures 2.91:1 on the light app surface #F7F6FA, so the
 *   approved Clay `--accent-strong` (#926C5D, 4.31:1) is used there via
 *   `ACCENT_ON_APP_TOKENS` / `resolveFocusRing`. All other combinations
 *   keep the raw accent.
 *
 * NOTE: this is token-level color contrast only. Full rendered focus-indicator
 * accessibility (2px ring dimensions, offset, interaction with component
 * backgrounds) is verified by the later UI accessibility pass (Task 2.4 /
 * 7.2), not here.
 */

const MODES: readonly ThemeMode[] = ["light", "dark"];

/** Flat resolved token map for one palette × mode combination. */
function tokenMapFor(palette: Palette, mode: ThemeMode): Record<string, string> {
  return {
    ...SHARED_TOKENS,
    ...NEUTRAL_TOKENS[mode],
    ...STATE_TOKENS[mode],
    ...ACCENT_TOKENS[palette],
    // Task 1.2 semantic tokens (design.md §3.1): each measured context
    // uses the dedicated foreground token the design now prescribes —
    // not raw --accent or the general-purpose --text-inverse.
    "--accent-on-app": ACCENT_ON_APP_TOKENS[palette][mode],
    "--focus-ring": resolveFocusRing(palette, mode),
  };
}

interface ContrastRow {
  palette: Palette;
  mode: ThemeMode;
  check: string;
  fgToken: string;
  bgToken: string;
  /** Resolved foreground color (#RRGGBB). */
  fg: string;
  /** Resolved background color (#RRGGBB). */
  bg: string;
  /** Unrounded WCAG contrast ratio. */
  ratio: number;
  /** Required minimum ratio. */
  min: number;
}

function computeRow(
  palette: Palette,
  mode: ThemeMode,
  check: string,
  fgToken: string,
  bgToken: string,
  min: number,
): ContrastRow {
  const tokens = tokenMapFor(palette, mode);
  const fg = resolveColor(fgToken, tokens);
  const bg = resolveColor(bgToken, tokens);
  return {
    palette,
    mode,
    check,
    fgToken,
    bgToken,
    fg,
    bg,
    ratio: contrastRatio(fg, bg),
    min,
  };
}

/** Human-readable failure message identifying every relevant value. */
function rowMessage(row: ContrastRow): string {
  return (
    `palette=${row.palette} mode=${row.mode} check="${row.check}": ` +
    `foreground ${row.fgToken} resolved to ${row.fg} on background ` +
    `${row.bgToken} resolved to ${row.bg} = ${row.ratio.toFixed(6)}:1, ` +
    `required >= ${row.min}:1`
  );
}

/**
 * The six required Task 1.2 checks, each measuring the SEMANTIC foreground
 * token the updated design contract prescribes for that context
 * (design.md §3.1):
 * - primary-button label: dedicated `--text-on-accent-strong` (#FFFFFF both
 *   modes) — NOT the general-purpose `--text-inverse` token, which measures
 *   below 4.5:1 in 10 of the 12 palette × mode combinations (see the
 *   "regression pairing" describe below)
 * - body text: `--text-primary`
 * - accent icons/large text on `--surface-app`: `--accent-on-app` (raw
 *   `--accent` in 11 of 12 combinations; the approved Clay
 *   `--accent-strong` in the scoped Clay light exception)
 * - accent icons/large text on `--surface-panel`: raw `--accent` (all 12
 *   combinations pass 3:1 on the panel surface)
 * - focus ring: `--focus-ring` (raw accent in 11 of 12 combinations; the
 *   approved Clay `--accent-strong` in the scoped Clay light exception)
 */
const CHECKS: ReadonlyArray<{
  check: string;
  fgToken: string;
  bgToken: string;
  min: number;
}> = [
  {
    check: "primary-button label on --accent-strong",
    fgToken: "--text-on-accent-strong",
    bgToken: "--accent-strong",
    min: 4.5,
  },
  {
    check: "body text on --surface-panel",
    fgToken: "--text-primary",
    bgToken: "--surface-panel",
    min: 4.5,
  },
  {
    check: "--accent icon/large text on --surface-panel",
    fgToken: "--accent",
    bgToken: "--surface-panel",
    min: 3,
  },
  {
    check: "--accent-on-app icon/large text on --surface-app",
    fgToken: "--accent-on-app",
    bgToken: "--surface-app",
    min: 3,
  },
  {
    check: "focus ring on --surface-panel",
    fgToken: "--focus-ring",
    bgToken: "--surface-panel",
    min: 3,
  },
  {
    check: "focus ring on --surface-app",
    fgToken: "--focus-ring",
    bgToken: "--surface-app",
    min: 3,
  },
];

/** Complete matrix: 6 palettes × 2 modes × 6 checks = 72 rows. */
const ROWS: ContrastRow[] = [];
for (const palette of PALETTES) {
  for (const mode of MODES) {
    for (const c of CHECKS) {
      ROWS.push(computeRow(palette, mode, c.check, c.fgToken, c.bgToken, c.min));
    }
  }
}

describe("WCAG contrast calculator correctness", () => {
  it("black on white is exactly 21:1", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBe(21);
  });

  it("identical colors are exactly 1:1", () => {
    expect(contrastRatio("#000000", "#000000")).toBe(1);
    expect(contrastRatio("#FFFFFF", "#FFFFFF")).toBe(1);
    expect(contrastRatio("#8271C8", "#8271C8")).toBe(1);
  });

  it("is symmetric in its two arguments", () => {
    expect(contrastRatio("#F7F6FA", "#597664")).toBe(
      contrastRatio("#597664", "#F7F6FA"),
    );
    expect(contrastRatio("#17161B", "#7566B4")).toBe(
      contrastRatio("#7566B4", "#17161B"),
    );
  });

  it("relative luminance of pure gray #808080 lies between 0 and 0.5", () => {
    // sRGB linearization is non-linear: #808080 is below 0.5 luminance.
    const l = relativeLuminance("#808080");
    expect(l).toBeGreaterThan(0);
    expect(l).toBeLessThan(0.5);
  });

  it("reproduces the design.md §3.1 white-on-strong measurements (±0.01)", () => {
    // These pin the calculator to the design document's own measurements
    // against pure white — establishing that the calculator, not the
    // tokens, is the variable when the implemented inverse-text label
    // differs from pure white.
    const documented: ReadonlyArray<[Palette, number]> = [
      ["lavender", 4.87],
      ["sage", 5.0],
      ["ocean", 4.54],
      ["slate", 4.62],
      ["clay", 4.64],
      ["teal", 4.76],
    ];
    for (const [palette, expected] of documented) {
      const strong = ACCENT_TOKENS[palette]["--accent-strong"];
      const ratio = contrastRatio("#FFFFFF", strong);
      expect(
        Math.abs(ratio - expected),
        `white on ${palette} --accent-strong ${strong}: measured ${ratio.toFixed(
          4,
        )} vs documented ${expected}`,
      ).toBeLessThan(0.01);
    }
  });
});

describe("token reference resolution", () => {
  it("resolves --focus-ring and --accent-on-app per the Task 1.2 scoped exception", () => {
    for (const palette of PALETTES) {
      for (const mode of MODES) {
        // Raw accent everywhere except the one scoped combination
        // (Clay light), where the approved Clay --accent-strong stands in.
        const expected =
          palette === "clay" && mode === "light"
            ? ACCENT_TOKENS.clay["--accent-strong"]
            : ACCENT_TOKENS[palette]["--accent"];
        expect(
          resolveColor("--focus-ring", tokenMapFor(palette, mode)),
          `focus-ring ${palette} ${mode}`,
        ).toBe(expected);
        expect(
          resolveColor("--accent-on-app", tokenMapFor(palette, mode)),
          `accent-on-app ${palette} ${mode}`,
        ).toBe(expected);
      }
    }
  });

  it("resolves chains of var() references", () => {
    expect(
      resolveColor("--a", { "--a": "var(--b)", "--b": "var(--c)", "--c": "#ABCDEF" }),
    ).toBe("#ABCDEF");
  });

  it("fails on a missing token reference", () => {
    expect(() =>
      resolveColor("--does-not-exist", { "--a": "#111111" }),
    ).toThrow(/missing token reference: --does-not-exist/);
  });

  it("fails when a referenced token is absent from the map", () => {
    expect(() =>
      resolveColor("--a", { "--a": "var(--absent)" }),
    ).toThrow(/missing token reference: --absent/);
  });

  it("fails on cyclic variable references", () => {
    expect(() =>
      resolveColor("--a", { "--a": "var(--b)", "--b": "var(--a)" }),
    ).toThrow(/cyclic token reference: --a -> --b -> --a/);
  });

  it("fails on unsupported var() fallback forms", () => {
    expect(() =>
      resolveColor("--a", { "--a": "var(--b, #FFFFFF)", "--b": "#111111" }),
    ).toThrow(/unresolvable or unsupported color value for --a/);
  });

  it("fails on invalid color formats", () => {
    expect(() =>
      resolveColor("--bad", { "--bad": "not-a-color" }),
    ).toThrow(/unresolvable or unsupported color value for --bad/);
    expect(() => relativeLuminance("zzz")).toThrow(/invalid hex color/);
    expect(() => relativeLuminance("#12345")).toThrow(/invalid hex color/);
  });
});

describe("independently verified reference pairs (WCAG formula)", () => {
  // Externally verified values of the standard WCAG 2.x contrast formula
  // for exact color pairs. These pin the calculator independently of any
  // token export and reproduce the Task 1.2 reference evidence:
  //   #201E26 on #FFFFFF  ≈ 16.46913:1
  //   #EDEBEF on #201F26  ≈ 13.79389:1
  //   #8271C8 on #FFFFFF  ≈ 4.08144:1
  //   #8271C8 on #F7F6FA  ≈ 3.79332:1
  //   #B68774 on #F7F6FA  ≈ 2.91012:1
  const pairs: ReadonlyArray<[string, string, number]> = [
    ["#201E26", "#FFFFFF", 16.46913],
    ["#EDEBEF", "#201F26", 13.79389],
    ["#8271C8", "#FFFFFF", 4.08144],
    ["#8271C8", "#F7F6FA", 3.79332],
    ["#B68774", "#F7F6FA", 2.91012],
  ];
  for (const [fg, bg, expected] of pairs) {
    it(`${fg} on ${bg} is ${expected}:1`, () => {
      expect(contrastRatio(fg, bg), `${fg} on ${bg}`).toBeCloseTo(expected, 4);
    });
  }
});

describe("matrix invariants (regression guards)", () => {
  // Guards against the two defects found in the previously reported matrix:
  // body-on-panel contrast varying across palettes, and accent/ring
  // measurements collapsing to identical panel and app values.
  it("body-on-panel contrast is identical across all palettes within each mode", () => {
    for (const mode of MODES) {
      const bodyRows = ROWS.filter(
        (r) => r.mode === mode && r.check === "body text on --surface-panel",
      );
      const first = bodyRows[0].ratio;
      for (const row of bodyRows) {
        expect(
          row.ratio,
          `body-on-panel in ${mode} ${row.palette} = ${row.ratio} differs from ` +
            `${first} (${row.fgToken}=${row.fg} on ${row.bgToken}=${row.bg}); ` +
            `the neutral tokens are palette-independent`,
        ).toBe(first);
      }
    }
  });

  it("panel and app surfaces are measured independently in both modes", () => {
    for (const mode of MODES) {
      const panel = NEUTRAL_TOKENS[mode]["--surface-panel"];
      const app = NEUTRAL_TOKENS[mode]["--surface-app"];
      expect(panel, `${mode} surface tokens`).not.toBe(app);
      for (const palette of PALETTES) {
        // (panel foreground token, app foreground token) pairs — the app
        // accent row uses the semantic --accent-on-app token (Task 1.2).
        for (const [panelFg, appFg] of [
          ["--accent", "--accent-on-app"],
          ["--focus-ring", "--focus-ring"],
        ]) {
          const onPanel = ROWS.find(
            (r) =>
              r.mode === mode &&
              r.palette === palette &&
              r.fgToken === panelFg &&
              r.bgToken === "--surface-panel",
          )!;
          const onApp = ROWS.find(
            (r) =>
              r.mode === mode &&
              r.palette === palette &&
              r.fgToken === appFg &&
              r.bgToken === "--surface-app",
          )!;
          expect(
            onPanel.ratio,
            `${mode} ${palette}: ${panelFg} on panel (${onPanel.bg}) = ${onPanel.ratio} ` +
              `equals ${appFg} on app (${onApp.bg}) = ${onApp.ratio} although the ` +
              `surfaces differ`,
          ).not.toBe(onApp.ratio);
        }
      }
    }
  });
});

describe("regression pairing: general-purpose inverse text on --accent-strong (Task 1.2)", () => {
  // The design contract prescribes the dedicated `--text-on-accent-strong`
  // token (#FFFFFF both modes, ≥ 4.5:1 in all 12 combinations) for
  // primary-button labels. These guards document WHY the general-purpose
  // `--text-inverse` token must not be substituted for that pairing: in
  // the 10 combinations below it measures below 4.5:1 against
  // `--accent-strong` (only lavender light at 4.52:1 and sage light at
  // 4.65:1 pass). The inverse token remains correct for its own
  // general-purpose contexts — it is a different semantic token.
  const INV_PAIRING_FAILURES: ReadonlyArray<{ palette: Palette; mode: ThemeMode }> = [
    { palette: "ocean", mode: "light" },
    { palette: "slate", mode: "light" },
    { palette: "clay", mode: "light" },
    { palette: "teal", mode: "light" },
    { palette: "lavender", mode: "dark" },
    { palette: "sage", mode: "dark" },
    { palette: "ocean", mode: "dark" },
    { palette: "slate", mode: "dark" },
    { palette: "clay", mode: "dark" },
    { palette: "teal", mode: "dark" },
  ];

  it.each(INV_PAIRING_FAILURES)(
    "fails for $palette/$mode: --text-inverse on --accent-strong < 4.5:1",
    ({ palette, mode }) => {
      const inv = NEUTRAL_TOKENS[mode]["--text-inverse"];
      const bg = ACCENT_TOKENS[palette]["--accent-strong"];
      expect(
        contrastRatio(inv, bg),
        `${palette}/${mode}: --text-inverse ${inv} on --accent-strong ${bg}`,
      ).toBeLessThan(4.5);
      // The prescribed token in the current matrix row still passes.
      const row = ROWS.find(
        (r) =>
          r.mode === mode &&
          r.palette === palette &&
          r.check === "primary-button label on --accent-strong",
      )!;
      expect(
        row.ratio,
        `${palette}/${mode}: prescribed --text-on-accent-strong row`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each([
    { palette: "lavender", mode: "light" },
    { palette: "sage", mode: "light" },
  ])(
    "passes for $palette/$mode: --text-inverse on --accent-strong >= 4.5:1",
    ({ palette, mode }) => {
      const inv = NEUTRAL_TOKENS[mode]["--text-inverse"];
      const bg = ACCENT_TOKENS[palette]["--accent-strong"];
      expect(
        contrastRatio(inv, bg),
        `${palette}/${mode}: --text-inverse ${inv} on --accent-strong ${bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});

describe("WCAG contrast matrix: all six palettes × both modes (Task 1.2)", () => {
  for (const row of ROWS) {
    it(
      `[${row.mode} ${row.palette}] ${row.check}: ${row.fgToken} on ${row.bgToken} >= ${row.min}:1`,
      () => {
        expect(row.ratio, rowMessage(row)).toBeGreaterThanOrEqual(row.min);
      },
    );
  }
});

describe("measured contrast values (recorded evidence)", () => {
  it("logs the full 72-row palette × mode matrix with unrounded ratios", () => {
    const lines: string[] = [];
    for (const row of ROWS) {
      lines.push(
        [
          row.palette.padEnd(9),
          row.mode.padEnd(6),
          row.check.padEnd(42),
          `${row.fgToken}=${row.fg} on ${row.bgToken}=${row.bg}`,
          `${row.ratio.toFixed(4)}:1 (need >=${row.min}:1)`,
          row.ratio >= row.min ? "PASS" : "FAIL",
        ].join(" "),
      );
    }
    console.log(`\nWCAG contrast matrix (6 palettes × 2 modes × 6 checks):\n${lines.join("\n")}\n`);
    expect(ROWS.length).toBe(72);
  });
});

/**
 * Task 1.4 regression guard — Settings entry contrast pairing.
 *
 * Parses the ACTUAL `.settings-entry` rule from the component CSS (not the
 * token values in isolation) and verifies the button's real
 * foreground/background token pairing is the approved Task 1.2 pairing
 * (`--text-on-accent-strong` on `--accent-strong`) reaching WCAG AA 4.5:1
 * across all six palettes and both appearance modes. The token-based hover
 * shadow and shared 2px focus-ring behavior are asserted preserved.
 */
const SETTINGS_CSS = readFileSync(
  new URL("../../src/web/components/settings.css", import.meta.url),
  "utf8",
);

/** Declarations (property → value) of the base `.settings-entry` rule. */
function settingsEntryRule(): Record<string, string> {
  // The first `.settings-entry {` occurrence is the base rule; the
  // `:hover` and `:focus-visible` variants carry different selectors.
  const match = /\.settings-entry\s*\{([^}]*)\}/.exec(SETTINGS_CSS);
  if (match === null) {
    throw new Error("base .settings-entry rule not found in settings.css");
  }
  const declarations: Record<string, string> = {};
  for (const chunk of match[1].split(";")) {
    const idx = chunk.indexOf(":");
    if (idx === -1) continue;
    declarations[chunk.slice(0, idx).trim()] = chunk.slice(idx + 1).trim();
  }
  return declarations;
}

function requireDecl(declarations: Record<string, string>, prop: string): string {
  const value = declarations[prop];
  if (value === undefined) {
    throw new Error(`missing ${prop} declaration in .settings-entry rule`);
  }
  return value;
}

/** The bare `var(--token)` name inside a declaration. */
function tokenOf(declaration: string): string {
  const varMatch = /^var\((--[a-z0-9-]+)\)$/.exec(declaration);
  if (varMatch === null) {
    throw new Error(`declaration is not a bare token var(): ${declaration}`);
  }
  return varMatch[1];
}

describe("Settings entry contrast pairing (task 1.4 regression)", () => {
  const ENTRY_RULE = settingsEntryRule();

  it("uses the approved pairing: --text-on-accent-strong label on an --accent-strong fill and border", () => {
    expect(requireDecl(ENTRY_RULE, "color")).toBe("var(--text-on-accent-strong)");
    expect(requireDecl(ENTRY_RULE, "background")).toBe("var(--accent-strong)");
    expect(requireDecl(ENTRY_RULE, "border")).toBe("1px solid var(--accent-strong)");
  });

  it("hover uses the token-based --shadow-md lift and leaves the approved base pairing untouched; focus ring preserved", () => {
    // The hover must be a shadow lift — exactly `box-shadow: var(--shadow-md)`
    // and no filter: a brightness() filter dims the whole element, white
    // label included, which dropped the Ocean hover pairing to ~4.32:1.
    const hoverMatch = /\.settings-entry:hover\s*\{([^}]*)\}/.exec(SETTINGS_CSS);
    if (hoverMatch === null) {
      throw new Error(".settings-entry:hover rule not found in settings.css");
    }
    const hoverDecls: Record<string, string> = {};
    for (const chunk of hoverMatch[1].split(";")) {
      const idx = chunk.indexOf(":");
      if (idx === -1) continue;
      hoverDecls[chunk.slice(0, idx).trim()] = chunk.slice(idx + 1).trim();
    }
    expect(
      hoverDecls["box-shadow"],
      "hover must lift with the --shadow-md token",
    ).toBe("var(--shadow-md)");
    expect("filter" in hoverDecls, "hover must not apply a filter").toBe(false);
    // The approved Task 1.2 pairing on the base rule is unchanged.
    expect(requireDecl(ENTRY_RULE, "color")).toBe("var(--text-on-accent-strong)");
    expect(requireDecl(ENTRY_RULE, "background")).toBe("var(--accent-strong)");
    // Shared focus-ring behavior unchanged.
    expect(SETTINGS_CSS).toMatch(/\.settings-entry:focus-visible/);
    expect(SETTINGS_CSS).toMatch(
      /outline:\s*2px solid var\(--focus-ring\);\s*outline-offset:\s*2px;/,
    );
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "label contrast for $palette/$mode is >= 4.5:1",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const fg = resolveColor(tokenOf(requireDecl(ENTRY_RULE, "color")), tokens);
      const bg = resolveColor(tokenOf(requireDecl(ENTRY_RULE, "background")), tokens);
      expect(
        contrastRatio(fg, bg),
        `${palette}/${mode}: entry label ${fg} on entry fill ${bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});

/**
 * Task 2.3 regression guard — Connect GitHub hover pairing.
 *
 * Parses the ACTUAL `.shell-connect-action` base rule and its `:hover`
 * variant from the shell component CSS (not token values in isolation) and
 * verifies the hover state keeps the approved Task 1.2 pairing
 * (`--text-on-accent-strong` on `--accent-strong`) in every palette × mode:
 * the hover adds only a non-color `--shadow-md` lift and must not override
 * the fill, override the label, or apply a filter (a brightness()-style
 * filter dims the white label and broke the Ocean pairing in task 1.4).
 */
const SHELL_CSS = readFileSync(
  new URL("../../src/web/components/shell.css", import.meta.url),
  "utf8",
);

/** Declarations (property → value) of one shell.css rule by selector. */
function shellRule(selector: string): Record<string, string> {
  // Anchored at line start with `\s*{` so only the bare rule matches —
  // the `svg`, `:hover`, and `:focus-visible` variants carry more text
  // between the selector and the brace.
  const match = new RegExp(`^${selector}\\s*\\{([^}]*)\\}`, "m").exec(SHELL_CSS);
  if (match === null) {
    throw new Error(`rule ${selector} not found in shell.css`);
  }
  const declarations: Record<string, string> = {};
  for (const chunk of match[1].split(";")) {
    const idx = chunk.indexOf(":");
    if (idx === -1) continue;
    declarations[chunk.slice(0, idx).trim()] = chunk.slice(idx + 1).trim();
  }
  return declarations;
}

describe("Connect GitHub hover pairing (task 2.3 regression)", () => {
  const CONNECT_RULE = shellRule("\\.shell-connect-action");
  const HOVER_RULE = shellRule("\\.shell-connect-action:hover");

  it("hover keeps the approved pairing: only a --shadow-md lift, no fill, label, or filter override", () => {
    expect(
      HOVER_RULE["box-shadow"],
      "hover must lift with the --shadow-md token",
    ).toBe("var(--shadow-md)");
    expect("background" in HOVER_RULE, "hover must not override the fill").toBe(false);
    expect("color" in HOVER_RULE, "hover must not override the label").toBe(false);
    expect("filter" in HOVER_RULE, "hover must not apply a filter").toBe(false);
    // The approved Task 1.2 pairing on the base rule is intact, and the
    // shared 2px focus-ring behavior is preserved.
    expect(requireDecl(CONNECT_RULE, "color")).toBe("var(--text-on-accent-strong)");
    expect(requireDecl(CONNECT_RULE, "background")).toBe("var(--accent-strong)");
    expect(SHELL_CSS).toMatch(/\.shell-connect-action:focus-visible/);
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "hover label contrast for $palette/$mode is >= 4.5:1",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      // The hover rule changes no colors, so the effective hover pairing
      // is exactly the base rule's declared pairing.
      const fg = resolveColor(tokenOf(requireDecl(CONNECT_RULE, "color")), tokens);
      const bg = resolveColor(tokenOf(requireDecl(CONNECT_RULE, "background")), tokens);
      expect(
        contrastRatio(fg, bg),
        `${palette}/${mode}: hover label ${fg} on hover fill ${bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});

/**
 * Task 3.2 regression guard — filter tab and Clear-search text pairings.
 *
 * Parses the ACTUAL article-list.css rules (base tab, selected tab, both
 * Clear buttons, no-match card) — not token values in isolation — and
 * verifies, in every palette × mode:
 *  - default tab label:   --text-secondary on --surface-app    >= 4.5:1
 *  - selected tab label:  --text-primary   on --surface-app    >= 4.5:1
 *  - header Clear label:  --text-primary   on --surface-app    >= 4.5:1
 *  - no-match Clear:      --text-primary   on the card's own
 *                         background (--surface-panel)          >= 4.5:1
 *  - selected underline (non-text): --accent-on-app on
 *    --surface-app                                              >= 3:1
 *    (semantic token: raw accent, or the approved Clay
 *    --accent-strong in the scoped Clay light exception)
 *
 * The selected state must stay distinguishable without the label color:
 * the 2px accent underline + font-weight 600 + aria-selected="true".
 * (The previous --accent-on-app / --accent-strong text values were below
 * 4.5:1 as normal text in 7 of 12 combinations for the selected tab, and in
 * 8 of 12 on the app surface and 8 of 12 on the panel for the Clear
 * buttons.)
 */
const ARTICLE_LIST_CSS = readFileSync(
  new URL("../../src/web/components/article-list.css", import.meta.url),
  "utf8",
);

/** Declarations (property → value) of one article-list.css rule by selector. */
function articleRule(selector: string): Record<string, string> {
  // Anchored at line start with `\s*{` so only the bare rule matches —
  // `:hover`, `[aria-selected]`, and multi-selector continuations carry
  // more text between the selector and the brace.
  const match = new RegExp(`^${selector}\\s*\\{([^}]*)\\}`, "m").exec(ARTICLE_LIST_CSS);
  if (match === null) {
    throw new Error(`rule ${selector} not found in article-list.css`);
  }
  const declarations: Record<string, string> = {};
  for (const chunk of match[1].split(";")) {
    const idx = chunk.indexOf(":");
    if (idx === -1) continue;
    declarations[chunk.slice(0, idx).trim()] = chunk.slice(idx + 1).trim();
  }
  return declarations;
}

describe("Filter tab + Clear text pairings (task 3.2 regression)", () => {
  const TAB_RULE = articleRule("\\.article-filter-tab");
  const TAB_SELECTED_RULE = articleRule("\\.article-filter-tab\\[aria-selected=\\\"true\"\\]");
  const CLEAR_RULE = articleRule("\\.article-search-clear,\\s*\\.article-no-match-clear");
  const NO_MATCH_RULE = articleRule("\\.article-no-match");

  it("declares the approved >= 4.5:1 normal-text pairings and the non-color selected cues", () => {
    // Normal-text pairs use the approved body-text tokens.
    expect(requireDecl(TAB_RULE, "color")).toBe("var(--text-secondary)");
    expect(requireDecl(TAB_SELECTED_RULE, "color")).toBe("var(--text-primary)");
    expect(requireDecl(CLEAR_RULE, "color")).toBe("var(--text-primary)");
    // Selected state stays distinguishable via non-color cues: the accent
    // underline, weight, and aria-selected (markup) — never text color alone.
    expect(requireDecl(TAB_SELECTED_RULE, "border-bottom-color")).toBe("var(--accent-on-app)");
    expect(requireDecl(TAB_SELECTED_RULE, "font-weight")).toBe("600");
    // The no-match Clear sits on the card's own surface.
    expect(requireDecl(NO_MATCH_RULE, "background")).toBe("var(--surface-panel)");
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "tab + Clear text pairings for $palette/$mode clear WCAG thresholds",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const surfaceApp = resolveColor("--surface-app", tokens);
      const noMatchBg = resolveColor(
        tokenOf(requireDecl(NO_MATCH_RULE, "background")),
        tokens,
      );

      const checks: Array<[string, string, string, number]> = [
        ["default tab label", resolveColor(tokenOf(requireDecl(TAB_RULE, "color")), tokens), surfaceApp, 4.5],
        ["selected tab label", resolveColor(tokenOf(requireDecl(TAB_SELECTED_RULE, "color")), tokens), surfaceApp, 4.5],
        ["header Clear label", resolveColor(tokenOf(requireDecl(CLEAR_RULE, "color")), tokens), surfaceApp, 4.5],
        ["no-match Clear label", resolveColor(tokenOf(requireDecl(CLEAR_RULE, "color")), tokens), noMatchBg, 4.5],
        ["selected tab underline (non-text)", resolveColor(tokenOf(requireDecl(TAB_SELECTED_RULE, "border-bottom-color")), tokens), surfaceApp, 3.0],
      ];

      for (const [label, fg, bg, min] of checks) {
        expect(
          contrastRatio(fg, bg),
          `${palette}/${mode}: ${label} ${fg} on ${bg}`,
        ).toBeGreaterThanOrEqual(min);
      }
    },
  );
});

/**
 * Task 3.3 regression guard — New Article / Create draft button pairings.
 *
 * Parses the ACTUAL `.article-new-toggle` and `.article-new-form-submit`
 * rules (base, `:hover`, and `:focus-visible`) from article-list.css —
 * not token values in isolation — and verifies, in every palette × mode:
 *  - both buttons retain the approved `--text-on-accent-strong` on
 *    `--accent-strong` pairing in base, hover, and focus states (>= 4.5:1);
 *  - the hover is a non-color affordance: exactly a `--shadow-md` lift
 *    with no fill, label, or filter override (a brightness()-style filter
 *    dims the white label and broke the Ocean pairing in task 1.4) — the
 *    same non-color hover the Settings and Connect GitHub buttons use;
 *  - the keyboard focus indicator stays distinct and visible: a 2px
 *    `--focus-ring` outline with a 2px offset, >= 3:1 against the adjacent
 *    surface.
 *
 * The computed hover/focus colors in a real browser are additionally
 * verified by the mocked-browser Playwright flow in
 * tests/e2e/connection-flow.spec.ts ("verify computed hover/focus colors").
 */
describe("New Article / Create draft button pairings (task 3.3 regression)", () => {
  const TOGGLE_RULE = articleRule("\\.article-new-toggle");
  const TOGGLE_HOVER_RULE = articleRule("\\.article-new-toggle:hover:not\\(:disabled\\)");
  const SUBMIT_RULE = articleRule("\\.article-new-form-submit");
  const SUBMIT_HOVER_RULE = articleRule("\\.article-new-form-submit:hover:not\\(:disabled\\)");

  it("both buttons retain the approved pairing with a non-color hover lift and a distinct focus ring", () => {
    for (const [name, rule] of [
      ["toggle", TOGGLE_RULE],
      ["submit", SUBMIT_RULE],
    ] as const) {
      expect(requireDecl(rule, "color"), `${name} label`).toBe("var(--text-on-accent-strong)");
      expect(requireDecl(rule, "background"), `${name} fill`).toBe("var(--accent-strong)");
      expect(requireDecl(rule, "border"), `${name} border`).toBe("1px solid var(--accent-strong)");
    }
    for (const [name, rule] of [
      ["toggle hover", TOGGLE_HOVER_RULE],
      ["submit hover", SUBMIT_HOVER_RULE],
    ] as const) {
      expect(
        rule["box-shadow"],
        `${name} must lift with the --shadow-md token`,
      ).toBe("var(--shadow-md)");
      expect("background" in rule, `${name} must not override the fill`).toBe(false);
      expect("color" in rule, `${name} must not override the label`).toBe(false);
      expect("filter" in rule, `${name} must not apply a filter`).toBe(false);
    }
    // Distinct, visible keyboard focus indicator preserved on both.
    expect(ARTICLE_LIST_CSS).toMatch(/\.article-new-toggle:focus-visible/);
    expect(ARTICLE_LIST_CSS).toMatch(/\.article-new-form-submit:focus-visible/);
    expect(ARTICLE_LIST_CSS).toMatch(
      /outline:\s*2px solid var\(--focus-ring\);\s*outline-offset:\s*2px;/,
    );
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "effective hover/focus pairings for $palette/$mode clear WCAG thresholds",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const surfaceApp = resolveColor("--surface-app", tokens);
      const ring = resolveColor("--focus-ring", tokens);
      for (const [name, rule] of [
        ["toggle", TOGGLE_RULE],
        ["submit", SUBMIT_RULE],
      ] as const) {
        // The hover rule changes no colors, so the effective hover and
        // focus pairing is exactly the base rule's declared pairing.
        const fg = resolveColor(tokenOf(requireDecl(rule, "color")), tokens);
        const bg = resolveColor(tokenOf(requireDecl(rule, "background")), tokens);
        expect(
          contrastRatio(fg, bg),
          `${palette}/${mode}: ${name} hover/focus label ${fg} on ${bg}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(ring, surfaceApp),
          `${palette}/${mode}: ${name} focus ring ${ring} on --surface-app`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    },
  );
});

/**
 * Review/task-4.1 regression guard — editor visible text pairings.
 *
 * The review found the editor's breadcrumb text, Title field label, and
 * blob-SHA text declared with `--text-tertiary`. None of those elements
 * paints a local background — the editor header, the writing column, and
 * the status line all sit on the app surface the body rule in index.css
 * paints (`--surface-app`). On that surface `--text-tertiary` measures
 * below 4.5:1 in light mode, so the declarations move to the approved
 * `--text-secondary` body-text token, which clears 4.5:1 on `--surface-app`
 * in every palette × mode combination.
 *
 * This guard parses the ACTUAL article-list.css declarations (not token
 * values in isolation) and verifies, in every palette × mode:
 *  - breadcrumb text, Title label, and blob-SHA text: declared
 *    `--text-secondary`, no local background, and >= 4.5:1 resolved
 *    against `--surface-app`;
 *  - the truthful disabled-control styling is unchanged: Preview and
 *    Publish stay muted `--text-tertiary` on `--surface-sunken` with
 *    `cursor: not-allowed` (disabled text is exempt from the normal-text
 *    floor and must keep reading as unavailable), and the Details
 *    inspector toggle stays an ENABLED control (`--text-secondary`,
 *    `cursor: pointer`).
 *
 * The computed pairings in a real (mocked) browser are additionally
 * verified by the Playwright flow in tests/e2e/article-list.spec.ts
 * ("editor visible text computed pairings (review/task-4.1)").
 */
describe("Editor visible text pairings (review/task-4.1 regression)", () => {
  const CRUMBS_RULE = articleRule("\\.article-editor-crumbs");
  const TITLE_LABEL_RULE = articleRule("\\.article-editor-title-label");
  const SHA_RULE = articleRule("\\.article-editor-sha");
  // Task 4.3: Publish became the live primary action — the approved
  // primary-button pairing (--text-on-accent-strong on --accent-strong),
  // the same pairing the New Article submit uses. The caret split remains
  // the unavailable advanced-options placeholder with honest muted styling.
  const PUBLISH_PRIMARY_RULE = articleRule("\\.article-editor-publish-primary");
  const PUBLISH_CARET_RULE = articleRule("\\.article-editor-publish-caret");
  const INSPECTOR_TOGGLE_RULE = articleRule(
    "\\.article-editor-inspector-toggle",
  );

  const VISIBLE_TEXT_RULES = [
    ["breadcrumb text", CRUMBS_RULE],
    ["Title label", TITLE_LABEL_RULE],
    ["blob-SHA text", SHA_RULE],
  ] as const;

  it("visible editor text declares --text-secondary and paints no local background", () => {
    for (const [name, rule] of VISIBLE_TEXT_RULES) {
      expect(requireDecl(rule, "color"), `${name} color`).toBe(
        "var(--text-secondary)",
      );
      expect(
        "background" in rule,
        `${name} must sit on the app surface, not a local background`,
      ).toBe(false);
    }
  });

  it("Publish uses the approved primary-button pairing; the caret split stays the muted placeholder; the inspector toggle stays enabled", () => {
    // Task 4.3: Publish is a live action and declares the exact primary-
    // button pairing Task 1.2 approved (label on strong accent) — never
    // a muted or disabled look while enabled.
    expect(requireDecl(PUBLISH_PRIMARY_RULE, "color")).toBe(
      "var(--text-on-accent-strong)",
    );
    expect(requireDecl(PUBLISH_PRIMARY_RULE, "background")).toBe(
      "var(--accent-strong)",
    );
    expect(requireDecl(PUBLISH_PRIMARY_RULE, "cursor")).toBe("pointer");
    // The advanced-options caret (a later task) keeps its truthful
    // muted/unavailable styling.
    expect(requireDecl(PUBLISH_CARET_RULE, "color")).toBe(
      "var(--text-tertiary)",
    );
    expect(requireDecl(PUBLISH_CARET_RULE, "background")).toBe(
      "var(--surface-sunken)",
    );
    expect(requireDecl(PUBLISH_CARET_RULE, "cursor")).toBe("not-allowed");
    // The Details inspector toggle is a working control and keeps its
    // enabled styling (no local surface — it sits on the panel/app surface).
    expect(requireDecl(INSPECTOR_TOGGLE_RULE, "color")).toBe(
      "var(--text-secondary)",
    );
    expect(requireDecl(INSPECTOR_TOGGLE_RULE, "background")).toBe("none");
    expect(requireDecl(INSPECTOR_TOGGLE_RULE, "cursor")).toBe("pointer");
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "Publish primary label clears 4.5:1 on its strong accent for $palette/$mode",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const fg = resolveColor(tokenOf(requireDecl(PUBLISH_PRIMARY_RULE, "color")), tokens);
      const bg = resolveColor(tokenOf(requireDecl(PUBLISH_PRIMARY_RULE, "background")), tokens);
      expect(
        contrastRatio(fg, bg),
        `${palette}/${mode}: publish label ${fg} on ${bg}`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "visible editor text on --surface-app clears 4.5:1 for $palette/$mode",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const surfaceApp = resolveColor("--surface-app", tokens);
      for (const [name, rule] of VISIBLE_TEXT_RULES) {
        const fg = resolveColor(tokenOf(requireDecl(rule, "color")), tokens);
        expect(
          contrastRatio(fg, surfaceApp),
          `${palette}/${mode}: ${name} ${fg} on app surface ${surfaceApp}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});

/**
 * Task 4.2 regression guard — the Write/Preview segmented toggle and the
 * sanitized preview pane.
 *
 * Parses the ACTUAL article-list.css rules for the new controls (not token
 * values in isolation) and verifies, in every palette × mode:
 *  - the unpressed mode button: --text-secondary on --surface-sunken >= 4.5:1
 *    (a working enabled control — never styled as unavailable);
 *  - the pressed mode button:   --text-primary   on --surface-panel  >= 4.5:1;
 *  - the preview pane body:     --text-primary   on --surface-panel  >= 4.5:1;
 *  - the preview H1/H2 accent:  --accent-on-app  on --surface-panel  >= 3:1
 *    (large/bold text; --accent-on-app is the design §3.1 semantic token for
 *    accent large/bold text on a neutral surface).
 */
describe("Write/Preview toggle + preview pane pairings (task 4.2 regression)", () => {
  const MODE_BUTTON_RULE = articleRule("\\.article-editor-mode-button");
  const MODE_BUTTON_PRESSED_RULE = articleRule(
    "\\.article-editor-mode-button\\[aria-pressed=\\\"true\\\"\\]",
  );
  const PREVIEW_PANE_RULE = articleRule("\\.article-editor-preview");
  const PREVIEW_HEADING_RULE = articleRule(
    "\\.article-editor-preview \\.markdown-preview h1,\\s*\\.article-editor-preview \\.markdown-preview h2",
  );

  it("mode buttons are working enabled controls and the pane declares its approved pairings", () => {
    // Unpressed segment: an enabled control on the muted fill.
    expect(requireDecl(MODE_BUTTON_RULE, "color")).toBe("var(--text-secondary)");
    expect(requireDecl(MODE_BUTTON_RULE, "background")).toBe("var(--surface-sunken)");
    expect(requireDecl(MODE_BUTTON_RULE, "cursor")).toBe("pointer");
    // Pressed segment: the active mode reads on the panel surface.
    expect(requireDecl(MODE_BUTTON_PRESSED_RULE, "color")).toBe("var(--text-primary)");
    expect(requireDecl(MODE_BUTTON_PRESSED_RULE, "background")).toBe("var(--surface-panel)");
    // The preview pane mirrors the writing column's frame with a neutral body
    // on the panel surface; only the headings take the accent.
    expect(requireDecl(PREVIEW_PANE_RULE, "color")).toBe("var(--text-primary)");
    expect(requireDecl(PREVIEW_PANE_RULE, "background")).toBe("var(--surface-panel)");
    expect(requireDecl(PREVIEW_HEADING_RULE, "color")).toBe("var(--accent-on-app)");
  });

  it.each(PALETTES.flatMap((palette) => MODES.map((mode) => ({ palette, mode }))))(
    "toggle + preview pairings for $palette/$mode clear WCAG thresholds",
    ({ palette, mode }) => {
      const tokens = tokenMapFor(palette, mode);
      const sunken = resolveColor("--surface-sunken", tokens);
      const panel = resolveColor("--surface-panel", tokens);
      const checks: Array<[string, string, string, number]> = [
        ["unpressed mode button label", resolveColor("--text-secondary", tokens), sunken, 4.5],
        ["pressed mode button label", resolveColor("--text-primary", tokens), panel, 4.5],
        ["preview pane body", resolveColor("--text-primary", tokens), panel, 4.5],
        ["preview H1/H2 accent (large text)", resolveColor("--accent-on-app", tokens), panel, 3.0],
      ];
      for (const [label, fg, bg, min] of checks) {
        expect(
          contrastRatio(fg, bg),
          `${palette}/${mode}: ${label} ${fg} on ${bg}`,
        ).toBeGreaterThanOrEqual(min);
      }
    },
  );
});
