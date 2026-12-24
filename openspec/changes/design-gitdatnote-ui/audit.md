# Accessibility audit — design-gitdatnote-ui

## Task 7.2 — WCAG 2.2 AA acceptance pass against design.md §9

Status: **independent review passed — task finalized locally.** The approved artifact is `gitdatnote-task-7.2-review-v2.diff` (5 files, 45,779 B); the Task 7.2 checkbox in `tasks.md` is marked complete with a Done evidence annotation. No push, promotion, or deployment was performed.

### Method

- Baseline: `review/task-7.2` created from `03717fa0d87ef3a19153a6338ec683ba4474ae7f`, verified identical to the live `feat/gitdatnote-2` tip before starting.
- **Baseline established before any correction** (task instruction). Five probe rounds (A, A2–A5) ran as headless-Chromium scripts (`playwright-core`, dev server, mocked repository routes; scripts and JSON kept outside the repo in the Hermes profile cache — not part of CI) plus source/markup reads and one read-only vision pass over `docs/Design/GitDatNote 2.0 UI Showcase.png` (the primary visual authority; hash-checked, unmodified).
- Every probe was **re-run on 2026-12-24 after the corrections** and its findings re-confirmed before this file was written. All numbers cited here come from those re-runs.
- Evidence classes used below:
  - **automated-test** — assertions in the repo's suites (Vitest/Playwright), re-run for this task.
  - **probe** — measured in a real browser during this audit (out-of-repo scripts).
  - **existing-test** — coverage established by earlier tasks, re-run here.
  - **source-review** — verified by reading code/markup only.
  - **task-7.1-evidence** — recorded in `tasks.md` Task 7.1; three distinct classes: ordinary viewport reflow (320/768/1024/1280 px, no overflow + keyboard/touch operation), emulated CSS zoom (`responsive-pass.spec.ts`, CSS `zoom: 2` at a half-width viewport with `deviceScaleFactor` 2 plus a 1280 px starting-width flow), and native 200% zoom (headed Chromium, XTEST-driven; probe evidence outside the repo).
- **v2 correction pass (2026-12-24, per independent review):** focus-ring assertions strengthened (solid outline style asserted in both palette tests; the Clay test asserts the active theme is light and the palette is Clay, and that the resolved `--focus-ring` equals `--accent-strong`); browser fixtures hardened (a single awaited catch-all `/api/` handler dispatching by exact pathname and method, unexpected requests and content mutations recorded and blocked, asserted empty per test); the D2 mutation redone with the corrected method below; two verification gaps closed with automated tests (Insert Image focus trap; rail tooltip reduced motion at a rail-present viewport). The full gate battery was re-run afterward, including Playwright with `--workers=2`.
- No accessibility tooling was added: `axe-core` is not installed and no dependency was introduced; measured assertions were used instead. **This audit does not claim full WCAG 2.2 AA conformance** — it verifies the eleven acceptance criteria of design.md §9 by the methods listed.

### Baseline findings (pre-fix): nine candidates, seven retracted

| # | Candidate | Disposition | Evidence |
|---|-----------|-------------|----------|
| D1 | Global `:focus-visible` ring hardcodes `#0b5fff` (`src/web/index.css`), bypassing the `--focus-ring` token | **Confirmed — fixed** | probe: 11 elements measured `rgb(11, 95, 255)` across Articles, editor (docked), and disconnected screens |
| D2 | Theme and accent changes applied silently (no status announcement) | **Confirmed — fixed** | probe: `changedRegions: []` for both a theme change and a palette change |
| — | Inspector Escape/trap broken | Retracted — works | probe: focus moves to `.article-editor-inspector-close` on open; Escape and Close restore focus to `.article-editor-inspector-toggle`; `aria-expanded` tracks open state |
| — | Kebab row menu Escape broken | Retracted — works | probe: `aria-expanded` false→true→false; Escape closes and focus rests on the kebab; the earlier `menuOpen` reading was a container false positive (the menu element stays `display: block` and is hidden another way) |
| — | Date input has no focus ring | Retracted — probe artifact | computed style read under programmatic focus does not reflect `:focus-visible`; under real keyboard Tab the ring measures `2px solid rgb(130, 113, 200)`, offset 2px |
| — | Settings hub traps focus | Retracted — correct ARIA tablist | probe: full keyboard cycle with wraparound (14 stops measured), roving `tabindex [0,−1,−1,−1,−1,−1]`, ArrowRight automatic activation (`aria-selected=true`) |
| — | Onboarding wizard lacks a focus trap | Retracted — by design | probe: `.app-shell` is absent during the wizard (page replacement, not an overlay); `role="dialog"` + labelled focusables; Escape deliberately does not dismiss (explicit actions only) |
| — | Skeletons animate under reduced motion | Retracted — by design | zero `@keyframes`/`animation:` declarations in `src/web`; 16 skeleton elements static in both motion contexts (`animatedCount: 0`); static placeholder intent documented at `article-list.css:414` |
| — | Accent-swatch selection conveyed by color alone | Retracted — by design | `Current` text marker + `aria-pressed` + border/tint; matches the showcase mockup's ring + tint + checkmark selection treatment |

Two further label candidates (title input, sort select) were retracted after markup reads: the title input has a visible `<label htmlFor>` (`ArticleList.tsx:2251`) and the sort select is wrapped in `<label class="article-sort">`.

Lesson recorded: computed-style reads under programmatic focus and single-channel name extraction produced most false candidates; each was re-tested against ground truth (real keyboard Tab, markup reads) before disposition.

### Corrections applied

**D1 — focus-ring token (`src/web/index.css`).** The global `:focus-visible` fallback now reads `outline: 2px solid var(--focus-ring)` (was hardcoded `#0b5fff`). The token is always defined at `:root` (`tokens.css`) and carries the approved Clay light-mode exception (`--accent-strong`; the raw Clay accent measures 2.91:1 against the light surface, below the 3:1 requirement). Component-scoped `:focus-visible` rules continue to override where present. The other `#0b5fff` hits in the file are button/banner styling, out of scope, untouched. Post-fix probe: **0 offenders** — Articles (13 stops), editor docked (27), disconnected (7), settings (5); every measured ring `2px` with offset `2px`. The single `noRing` reading is the date input under programmatic focus (known artifact; real-Tab ring verified above).

**D2 — appearance announcements (`src/web/components/settings/AppearanceTab.tsx`).** An always-mounted `sr-only` `role="status"` region (polite) now announces every theme and accent change — `"<Label> theme applied"` / `"<Palette> accent applied"` — set in the same handlers that mutate state. `AppearanceTab` is the only consumer of `setMode`/`setPalette`, so this covers every change path with no provider change. Post-fix probe: both changes produce the expected region update; the save flow is unchanged (`Unsaved changes` → `Saved ✓`, exactly one PUT with the expected SHA and CSRF header).

**Regression tests.**
- `tests/web/settings.test.tsx` — new unit test: the region is mounted and empty initially; Dark click → `"Dark theme applied"` + `data-theme="dark"`; Clay swatch → `"Clay accent applied"` + `data-palette="clay"`.
- `tests/e2e/accessibility.spec.ts` (new, 5 tests) — (1) keyboard-Tab to the list sort select and the row kebab: the rendered ring is solid, 2px wide, offset 2px, equals the resolved `--focus-ring` token, and is not the legacy hardcode; (2) Clay light mode: the test first asserts the active theme is light and the palette is Clay, then that the resolved `--focus-ring` equals `--accent-strong` and the rendered ring is solid 2px/offset 2px; (3) Settings → Appearance: the polite region announces the Dark theme and the Clay accent, with `aria-pressed` and root attributes verified; (4) Insert Image dialog: a real Tab cycle visits every focusable exactly once and returns to the URL field, both trap boundaries wrap (Tab at the last focusable → first; Shift+Tab at the first → last), Escape dismisses, and focus is restored to the opening toolbar button; (5) rail tooltip at an 800 px viewport (the 640–1023 px band where the rail renders): real keyboard focus reveals the tooltip with a 0.12 s transition under normal motion, and under emulated `prefers-reduced-motion: reduce` the reveal is instant (`transition-duration: 0s`, opacity 1 immediately).

  Fixture hardening: a single awaited catch-all `/api/` route handler dispatches every request by exact pathname and method — known endpoints are mocked, every other request is recorded and blocked, and each test asserts the unexpected-request and content-mutation logs are empty, so a passing test proves the flow used exactly the intended API surface and wrote nothing.

**Mutation verification (corrected method, 2026-12-24).**
- Reverting D1 (token → `#0b5fff`): both ring e2e tests fail (RC=1); the announcement test is unaffected.
- Reverting D2 — the v1 description ("initial announcement non-empty") tested only the initial state, not whether subsequent announcements occur. The corrected mutation **removes the `setAnnouncement` update calls while the live region stays mounted and initially empty**:
  - Round A — both announcement updates removed: the unit test fails (`expected '' to be 'Dark theme applied'`; 1 failed | 14 passed, RC=1) and the e2e announcement test fails (region stays `""`; 1 failed | 4 passed, RC=1) — the missing **theme** announcement is detected by both suites.
  - Round B — only the accent update removed (theme announcement intact): the unit test fails (`expected 'Dark theme applied' to be 'Clay accent applied'`, RC=1) and the e2e test fails (region stays on the theme announcement, RC=1) — the missing **accent** announcement is detected by both suites.
  - In every round the ring tests are unaffected. After each round the file was restored and verified byte-identical (`cmp` + SHA-256 `47e406c1…` equal before mutation and after restore).

### Criterion results (design.md §9)

| # | Criterion | Status | Method | Findings |
|---|-----------|--------|--------|----------|
| 1 | Full keyboard access | **Pass** | probe, existing-test | Every audited screen walked by real keyboard: Tab sweeps (Articles 13 stops, editor docked 27, disconnected 7, settings hub full cycle with wrap + roving tabs/swatches); Enter/Space operation verified (kebab, row navigation, save via Enter); focus traps and restoration: inspector (trap + restore on Escape/Close), shell drawer (trap + restore), Insert Image dialog (automated trap test: full real-Tab cycle visiting every focusable once, both boundary wraps, Escape dismissal, focus restoration to the opening toolbar button), onboarding (page replacement — no trap needed); no keyboard dead ends found |
| 2 | Visible focus (2px ring, 2px offset, ≥3:1, both modes; Clay exception) | **Pass (after D1)** | probe, automated-test | Pre-fix: 11 elements under the hardcoded `#0b5fff` fallback. Post-fix: 0 offenders; all rings 2px/offset 2px. Token contrast ≥3:1 against adjacent colors asserted per palette×mode in `tests/web/contrast.test.ts` (automated-test); rendered ring verified in the default and Clay-light palettes (probe + new e2e tests — both assert the rendered outline is solid, 2px wide, 2px offset; the Clay test first asserts the active theme is light and the palette is Clay, then that the resolved `--focus-ring` equals `--accent-strong`); `--accent-strong` exception implemented (`tokens.ts` `resolveFocusRing`) and covered by e2e test 2 |
| 3 | Accessible labels; errors linked via `aria-describedby` | **Pass** | source-review, probe | Title input: visible `<label htmlFor>` (`ArticleList.tsx:2251`); sort select wrapped in `<label class="article-sort">`; date/status/description each labelled; icon-only controls labelled (row action `Open … in the editor`, kebab `Article actions for …`, drawer `Open menu`/`Close menu`); validation errors associated via `aria-describedby` + field-scoped `aria-invalid` (Task 6.2, existing-test); probe name inventories found no unlabeled interactive elements on audited screens |
| 4 | Text contrast (body ≥4.5:1, large ≥3:1, every palette×mode) | **Pass** | automated-test | `contrast.test.ts` asserts the thresholds for all 12 palette×mode combinations with documented exceptions: `--text-inverse` fails 10/12 raw → replaced by `--text-on-accent-strong` (`#FFFFFF`); raw Clay accent 2.91:1 → approved `--accent-strong` 4.31:1. `shell-contrast.test.ts` and `article-contrast.test.ts` extend coverage to shell and article surfaces. Limitation: rendered per-pixel text contrast was not measured beyond these suites |
| 5 | Errors specific, visible, actionable (no raw codes) | **Pass** | existing-test, probe | Save failure announces the server message with a working retry and loses no edits (`article-editor-save.spec.ts`); Insert Image validation messages are specific and actionable (`Enter alt text describing the image…`, `The image URL is not a valid absolute URL…` — `article-editor-insert-image.spec.ts`); error surfaces use `role="alert"` (assertive); fixtures assert the error envelope renders as friendly text, never a raw code |
| 6 | Status changes announced (polite; assertive for errors) | **Pass (after D2)** | probe, automated-test, existing-test | List loading: `sr-only role="status"` "Loading articles…" (`ArticleList.tsx:3506`, source-review + probe); save: "Unsaved changes" → "Saving…" → "Saved ✓" via `role="status"` (probe + existing-test); errors: `role="alert"` (save failure, logout failure, insert-image errors — existing-test); **theme/accent: new polite region (D2)** — post-fix probe shows `"Dark theme applied"` and `"Clay accent applied"` firing; covered by the new unit + e2e tests |
| 7 | Screen-reader compatibility (landmarks, list semantics, dialogs, labels) | **Pass** | source-review, probe, existing-test | Landmarks: `header.shell-topbar`, two labelled `nav`s ("Primary navigation", "Secondary navigation"), labelled `aside`s (sidebar, rail), `main tabIndex={-1}`; article list: `ul`/`li` row semantics + row menu `role="menu"` labelled `Actions for …`; dialogs: inspector (`aria-modal`, trap/restore), shell drawer (trap/restore), Insert Image (automated focus-trap test — real Tab/Shift+Tab containment and boundary wraps, Escape, focus restore; Task 7.1 operation evidence), onboarding (`role="dialog"` + `aria-label`); no icon-only affordance without a label (probe inventory) |
| 8 | Reduced motion (skeletons, transitions, auto-scroll) | **Pass** | probe, source-review | Zero `@keyframes`/`animation:` declarations in `src/web` — skeletons are static by design (`article-list.css:414`); the only transition in the app (rail tooltip, `shell.css:467`) is guarded by the `prefers-reduced-motion` block (`shell.css:478-480`); probe: all drawer layers measure `0s` transitions under reduce; skeletons identical in both contexts (16 elements, `animatedCount: 0`); no auto-scroll anywhere (`scrollIntoView`/`scrollTo`/`scrollTop` grep empty). The tooltip's guard is now measured at runtime: at an 800 px viewport (the 640–1023 px band where the rail renders) real keyboard focus reveals the tooltip with a 0.12 s transition under normal motion, and under emulated `prefers-reduced-motion: reduce` the reveal is instant (`transition-duration: 0s`, opacity 1 immediately) — e2e test 5. (The tooltip does not exist at 1280 px, so the test runs inside the rail's band.) |
| 9 | Touch targets ≥24 px (primary ≥44 px mobile); no hover-dependent functionality | **Pass** | task-7.1-evidence, existing-test | `responsive-pass.spec.ts` (10 tests): ≥24 px general targets; ≥44 px primary mobile targets (`.article-row-action`, `.insert-image-insert` — mobile-scoped `min-height: 44px`); hover audit: zero `:hover` rules changing `display`/`visibility`/`opacity`/`pointer-events` on actionable elements; keyboard + touch operation verified on Articles, editor + inspector, Insert Image, Settings, and onboarding |
| 10 | 200% zoom preserves layout and function; no horizontal scroll | **Pass** | task-7.1-evidence, existing-test | Task 7.1 evidence separates into three classes: (a) **native 200% zoom** — headed Chromium driven by XTEST key events; measured `devicePixelRatio` 2.0 and Chromium's own zoom menu reads Zoom 200% (probe, outside the repo): every screen reachable and operable by keyboard and pointer, no clipping, save verified end-to-end at 200%; (b) **emulated CSS zoom** — `responsive-pass.spec.ts` sets CSS `zoom: 2` on the root (half-width viewport at `deviceScaleFactor` 2, plus a 1280 px starting-width flow) and operates the essential actions by keyboard (existing-test); (c) **ordinary viewport reflow** — no-overflow and operation checks at 320/768/1024/1280 px (existing-test). Only class (a) is browser-native zoom; (b) and (c) are emulations. |
| 11 | No information conveyed by color alone | **Pass** | probe, source-review, existing-test | Status carries text ("Saved ✓", read-only reason "Read-only — …"); selection state: `Current` text marker + `aria-pressed` + border/tint (swatches and theme cards); unavailable controls carry textual "Unavailable — …" notes (Tasks 6.1/6.2); warnings are text lists |

### Verification gates (2026-12-24, full battery after the v2 corrections)

| Gate | Result |
|------|--------|
| `npm run lint` | rc 0 |
| `npm run typecheck` (web + server + integration) | rc 0 |
| Vitest (full) | **1617/1617** (42 files) — promoted baseline 1616 + 1 new |
| Playwright e2e (full, `--workers=2`) | **161/161** (32.9 s) — promoted baseline 156 + 5 new |
| Offline integration | **54/54** |
| `npm run build` (vite, web) | rc 0 |
| `npm run build:server` | rc 0 |
| `openspec validate design-gitdatnote-ui --strict` | valid — "Change 'design-gitdatnote-ui' is valid" |
| `git diff --check` | clean |

The Playwright config pins `workers: 1` for determinism (tests share one dev server); the full suite was additionally run with the CLI override `--workers=2` as the review instructed and passed with no flakiness (32.9 s vs 52.2 s at one worker).

### Changed files

- `src/web/index.css` — D1 focus-ring token (+6/−1, comment included).
- `src/web/components/settings/AppearanceTab.tsx` — D2 polite status region (+21/−2, comments included).
- `tests/web/settings.test.tsx` — one new unit test.
- `tests/e2e/accessibility.spec.ts` — new, 5 tests; hardened fixtures (single awaited catch-all `/api/` handler with exact pathname + method dispatch; unexpected requests and content mutations recorded, blocked, and asserted empty per test).
- `openspec/changes/design-gitdatnote-ui/audit.md` — this file.

Protected files verified: `docs/Design/GitDatNote 2.0 UI Showcase.png` (SHA-256 `43850a84…`) and `docs/Design/GitDatNote 2.0 Vision Analysis.txt` (SHA-256 `156da364…`) tracked and unmodified (`git status` clean for `docs/Design/`).

### Limitations and unverified items

- **No full WCAG 2.2 AA conformance claim.** Scope is design.md §9's eleven acceptance criteria with the methods listed above.
- No axe-core or equivalent automated tooling pass (not installed; no dependency added). Coverage relies on measured assertions and the existing contrast suites.
- Rendered text contrast is verified at token level and through the contrast suites; no per-pixel rendered measurement was performed.
- **Structural verification only — no assistive-technology interoperability testing.** Everything verified here is semantic structure and DOM behavior (ARIA roles/attributes, live-region text content, focus containment, measured computed style). No screen reader (NVDA/JAWS/VoiceOver/Orca) was run, so actual assistive-technology behavior — announcement delivery, reading order, name/role computation inside a real screen reader — remains unverified.
- The native 200% zoom evidence (criterion 10, class a) comes from a headed XTEST-driven session outside the repo; the in-repo zoom coverage is emulated CSS zoom (class b) plus ordinary viewport reflow (class c), which are not browser-native zoom.
- Probe scripts and JSON outputs live outside the repo (Hermes profile cache); permanent regression coverage is the new unit + e2e tests.
- Task 7.3 (acceptance-suite expansion) remains out of scope.

Independent review **passed** on `gitdatnote-task-7.2-review-v2.diff`: the artifact was drift-checked (regenerated byte-identically) and proven applicable at baseline `03717fa0d87ef3a19153a6338ec683ba4474ae7f` in a detached worktree, with all five files byte-identical to the reviewed tree before staging. Task 7.2 is finalized locally — the `tasks.md` checkbox is marked complete with a Done evidence annotation, and the six task files (`tasks.md`, this `audit.md`, `src/web/index.css`, `src/web/components/settings/AppearanceTab.tsx`, `tests/web/settings.test.tsx`, `tests/e2e/accessibility.spec.ts`) form a single local commit on `review/task-7.2`. No push, promotion, deployment, or archive was performed and no remote ref was moved. Unrelated working-tree changes (5 modified `.hermes/skills/openspec-*` files, 3 untracked skill paths, and the 21 review-export artifacts including this task's v1 and v2) are preserved untouched.

---

## Task 8.1 — documentation pass (2026-12-24)

Documentation-only pass (`README.md`, `docs/ROADMAP.md`, this file, and the task 7.3 evidence record in `tasks.md`) reconciling the user-facing documentation with implemented behavior. No production code, tests, dependencies, CI configuration, or normative specifications were modified; neither `docs/Design` artifact was touched, regenerated, or moved.

### Design-document / earlier-record vs implemented-behavior divergences

| Topic | Earlier record | Implemented behavior (source-verified) | Documentation treatment |
|---|---|---|---|
| Onboarding site-configuration persistence | design.md described step 3/4 site-configuration persistence as a placeholder state with no endpoint (a future backend/API dependency) | The **content root is persisted** per repository via `PUT /api/repos/{owner}/{repo}/settings/content-root` (`OnboardingWizard.tsx`, `src/server/index.ts`), with unsaved / saved / server-default states in the step-4 summary; the **image directory remains proposed-only and is not persisted** ("image-directory persistence is a later task") | README documents the content root as a persisted setting and the image directory as proposed-only, per the implementation |
| Task 7.3 hosted CI | `tasks.md` task 7.3 Done note recorded hosted-CI verification as **pending** at completion | GitHub Actions run **51649050878** at `349909259361a8e324cf78fb9e7a6ad4f5576375` completed **success, first attempt** (Node 24 + 26; Playwright 166/166; Vitest 1,616 passed + 1 pre-existing conditional skip) | `tasks.md` addendum reconciles the pending record (the historical statement is preserved); the README's "Validation and development status" section records it user-facing |
| Disconnected-state affordance | README quick start described a "Preview the connected layout (sample data)" affordance | The disconnected view offers **Connect GitHub** and the entry point into the four-step site setup (`DisconnectedView.tsx`, task 5.1); fixture sample data remains an internal preview/test mechanism (preview denies writes — fixtures are sample data, never live) | README quick start rewritten to the actual disconnected state; no claim about a user-facing sample preview |
| "Foundation only" scope claims | README intro/status/limitations and `docs/ROADMAP.md` described the repository as foundation-only with the editor "not yet implemented" | The `design-gitdatnote-ui` change implemented the order-2 slice (dashboard, editor, onboarding, appearance, URL-based image insertion, responsive/accessibility hardening); the foundation change is archived (`openspec/changes/archive/2026-11-23-modernize-gitdatnote-foundation`) | README rewritten; ROADMAP carries a dated status note preserving the historical planning table |

### Preserved records

- `docs/ROADMAP.md`'s planning table and iteration contract are preserved verbatim; the status note is additive.
- `docs/SESSION-HANDOFF.md`, `docs/PRODUCT-BRIEF.md`, and `docs/DECISIONS.md` were reviewed and left unchanged: the handoff is a historical foundation-era record, the product brief states product intent rather than implementation status, and DECISIONS D-21 (file-deletion deferral) remains accurate — deletion is still not implemented.
- The task 7.2 accessibility limitations above are unchanged and remain the authoritative scope statement for accessibility claims (structural/DOM-level only; no assistive-technology interoperability testing; no full WCAG 2.2 AA conformance claim). The README's accessibility documentation mirrors that scope exactly.

### v2 correction pass (2026-12-24, independent review of v1)

Five documentation corrections from the v1 review, each re-verified against source before editing; no production code, tests, dependencies, CI configuration, or normative specifications changed.

1. **Onboarding no-access repositories** — v1 said repositories without read access "are disabled". Source: the radio stays enabled; `accessBadge()` labels them *no access*; the access-revoked panel (`role="alert"`) blocks progression (Next disabled) and offers **Refresh repository list** (one more authorized `GET /api/repositories`). README rewritten accordingly, consistent with the task 7.3 authorization-recovery regression.
2. **Editor workflow** — `handleRename` rejects a dirty article ("Save the article before renaming it…"; no auto-save, the slug proposal is kept); `FILE_EXISTS` is a destination collision resolved by choosing a different slug (reloading the source does not resolve it; the destination is never overwritten); Details fields are slug/status/description/tags/article-date with the title edited in the editor header; `Ctrl/Cmd+S` is intercepted only in the editable editor (`handleEditorKeyDown` returns early on `!canEdit`, before the save branch); the failure banner's retry is offered only when the server envelope marks the failure retryable, and reload responses are sequenced via `reloadSeqRef` so a stale response is discarded while the current one applies. README corrected in all five places.
3. **Image-validation wording** — `validateInsertImageUrl` (`src/web/image-insertion.ts`) shares the preview's `isHttpUrl` acceptance set and layers stricter checks (explicit nonempty authority checked before the platform parser, `new URL` hostname/port validation, balanced parentheses, no backslashes or control characters); repository-relative preview references require a supported extension (`png`/`jpg`/`jpeg`/`gif`/`webp`), while external http(s) URLs keep their authored value with no extension requirement. README no longer claims the two acceptance sets are identical.
4. **Accessibility wording** — theme/accent changes "update" the polite `role="status"` region (delivery inside a real screen reader remains unverified); keyboard/focus/touch/zoom claims are framed as observed acceptance-verification results, not universal guarantees. The explicit limitations (structural/DOM-level verification, no screen-reader interoperability testing, no full WCAG 2.2 AA conformance claim) are preserved verbatim.
5. **Preserved** — the v1 coverage, the hosted-CI reconciliation (run 51649050878), the historical task 7.3 record, and all prior exports are unchanged; `gitdatnote-task-8.1-review-v1.diff` preserved untouched.
