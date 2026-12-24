# GitDatNote 2.0

A self-hostable, GitHub-backed blogging tool. GitDatNote's goal is to make
GitHub-based blogging accessible to nontechnical creators: write, preview, and
publish articles directly in a GitHub repository — no local Git workflow
required.

This repository contains a working GitDatNote 2.0 app surface: GitHub
onboarding, the article dashboard, a Markdown editor with draft/publish,
appearance settings, and URL-based image insertion. It is not yet a finished
blogging product — turnkey blog creation, the GitHub Pages publishing
workflow, and image management remain **deferred** (see
[Current limitations and next steps](#current-limitations-and-next-steps)).

## Current implementation status

Implemented today:

- **React frontend** — app shell with sidebar navigation (Articles / Drafts /
  Published / Sites / Settings / Help), connection-state UI (loading /
  connected / disconnected / error), the GitHub Connect action, the four-step
  onboarding wizard, the article dashboard, the Markdown editor, and the
  Settings hub with appearance preferences.
- **Node.js backend** — built-in `http` server (no framework), structured
  request logging, and a standard JSON error envelope.
- **GitHub App user authorization** — OAuth code flow with PKCE and the
  `offline_access` scope, so user tokens expire and can be refreshed.
- **Encrypted session storage** — server-side SQLite session database with
  AES-256-GCM encryption at rest; GitHub credentials never reach the browser.
- **Token refresh and rotation** — transparent refresh with full rotation
  (GitHub rotates both tokens), single-flight per session, fail-closed
  invalidation on rejection.
- **Repository discovery** — lists the repositories the connected user and the
  GitHub App installation may access, with read/write capability per repo.
- **GitHub-backed content API** — read, create, update, and safely rename
  Markdown files in a repository's content root, with repository-authorization,
  path-validation, size-limit, and SHA conflict protection, plus persisted
  per-repository content-root settings.
- **Markdown preview** — client-side rendering with sanitized output (see
  [Security architecture](#security-architecture)).
- **Security boundaries** — CSRF protection, session cookies, repository
  authorization, and sanitized logging (below).
- **Article dashboard** — lists the Markdown articles in the repository's
  content root with All / Drafts / Published filter tabs (with counts),
  client-side search, newest/oldest sorting, text status badges, and
  front-matter article dates.
- **Markdown editor** — write/preview canvas, tabbed inspector (Details is
  functional; SEO and Options are structural), draft creation, save and
  publish with SHA-conflict protection, safe slug rename, an unsaved-exit
  guard, and keyboard shortcuts (see [Using the app](#using-the-app)).
- **Appearance settings** — Light / Dark / System themes and six accent
  palettes, persisted per browser (Settings → Appearance).
- **Image insertion (URL only)** — insert Markdown images from validated
  http(s) URLs with informative alt text or an explicit Decorative mode;
  upload and repository browsing are deferred until the image API exists
  (see [Images](#images)).
- **Automated testing** — Vitest unit/component tests (1,617), Playwright
  browser E2E tests (166), and an offline integration safety suite (54); a
  credentialed live-GitHub suite exists behind an explicit opt-in gate (see
  [Testing](#testing)). These are point-in-time counts; see
  [Validation and development status](#validation-and-development-status).

## Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js 24 LTS** | Recommended development runtime. `package.json` `engines` requires `>=24`; Node.js 26 remains a tested CI runtime. |
| **npm** | Ships with Node. Dependencies install from the committed lockfile. |
| **Git** | For cloning the repository. |
| **A GitHub account** | Required for authenticated functionality (sign-in, repositories, content). |
| **A GitHub App** | Required to connect a real account (see [GitHub App registration](#github-app-registration)). |

Install dependencies using the committed lockfile:

```bash
npm ci
```

> A local preview works **without** a configured GitHub App, but no
> authenticated functionality (sign-in, repositories, content) is available
> until the App and environment are configured (below). The application is not
> fully operational in its unconfigured state.

## Quick start — local preview (no GitHub App needed)

Terminal 1 — backend API server (port 3000):

```bash
npm run dev:server
```

Terminal 2 — Vite frontend (port 5173):

```bash
npm run dev
```

Then open <http://localhost:5173>. Without GitHub App configuration you will
see the **disconnected state**, which offers the **Connect GitHub** action and
the entry point into the four-step site setup (the onboarding wizard). With a
configured GitHub App, follow the wizard to connect, choose a repository, and
set the content root — see [Using the app](#using-the-app).

- Backend: `http://127.0.0.1:3000` (default `HOST`/`PORT`)
- Frontend: `http://localhost:5173`
- The Vite dev server proxies `/api/*` to `http://localhost:3000`, so the
  frontend needs no separate API configuration in development.

## GitHub App registration

GitDatNote 2.0 authorizes through a **GitHub App** (not a traditional OAuth
app). The current flow uses the App's *user authorization* endpoint (the web
OAuth flow): a browser-based code exchange with PKCE, requested with the
`offline_access` scope so GitHub issues **expiring** access tokens plus a
**refresh token** (~180-day lifetime) that the server refreshes with full
rotation.

1. **Create the App.** In GitHub: *Settings → Developer settings → GitHub
   Apps → New GitHub App* (or <https://github.com/settings/apps/new>).
2. **Note the Client ID.** The App page shows two identifiers:
   - **App ID** — a plain number (e.g. `123456`). This is the App-level
     identity used for App installation webhooks/installation APIs.
   - **Client ID** — begins with `Iv1.`. This is what the authorization URL
     uses. Configure `GITHUB_APP_CLIENT_ID` with the **Client ID**, not the
     numeric App ID.
3. **Generate a Client Secret.** On the App page, *Generate a client secret*.
   It is shown **once** — store it as `GITHUB_APP_CLIENT_SECRET`.
4. **Set the Authorization callback URL.** It must **exactly match**
   `GITHUB_OAUTH_CALLBACK_URL` (including scheme and port), e.g.
   `http://127.0.0.1:3000/api/auth/github/callback` for local development. A
   mismatch makes GitHub reject the redirect.
5. **Set repository permissions.** Grant **Contents: Read and write** and
   **Metadata: Read**. Do **not** grant repository-creation permission —
   the project intentionally does not create repositories. No other
   permissions are needed for the current flow.
6. **Install the App.** Install the App on your own (personal) account and
   select the specific repositories GitDatNote may access — not necessarily
   all repositories. Repository access comes from this installation and the
   permissions declared above, not from traditional OAuth repository scopes.
7. **Authorize in the browser.** Clicking **Connect GitHub** in the UI (or
   `GET /api/auth/github/start`) redirects you to GitHub's consent page. The
   server holds a short-lived (10-minute) pending authorization bound to your
   browser. After you approve, GitHub redirects to the callback URL, the
   server exchanges the code for tokens, creates an encrypted session, and
   returns you to the app connected as your user.

**Disconnecting.** Use the **Disconnect** action (or
`POST /api/auth/logout`, which is CSRF-protected like every state-changing
route): the server session is deleted and the session cookie is cleared.

> `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are App-level values (identity
> and installation signing credential). The current user-authorization flow
> does **not** consume them — see the environment table below.

## Environment variables

The backend reads configuration from the **process environment**. Note: the
server does **not** automatically load a `.env` file — copy `.env.example` to
`.env`, fill in real values, then load it into your shell before starting the
backend, for example:

```bash
set -a
source .env
set +a
```

or export individual variables inline for a single command.

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | No (default `3000`) | Backend HTTP port. Must be an integer 1–65535; invalid values fail fast at startup. |
| `HOST` | No (default `127.0.0.1`) | Backend bind address. |
| `LOG_LEVEL` | No (default `info`) | Server logging level: `debug`, `info`, `warn`, or `error`. |
| `SESSION_ENCRYPTION_KEY` | Yes for sessions/auth | 64-character hex string (256-bit key) for AES-256-GCM session encryption. Must be unique per deployment; env-only — never logged, never in the repo. The server **starts** without it, but no session can be created (you stay permanently disconnected). |
| `SESSION_DB_PATH` | No (default `./data/sessions.db`) | SQLite session database location. The parent directory is created on startup. The database is gitignored — never commit it. |
| `SESSION_MAX_AGE_DAYS` | No (default `7`) | Session lifetime in whole days (1–3650). |
| `SESSION_COOKIE_SECURE` | No | Set to `true` or `1` to force the `Secure` cookie attribute outside production. `NODE_ENV=production` always sets it. |
| `GITHUB_APP_CLIENT_ID` | Yes for auth | The GitHub App **Client ID** (`Iv1.…`). Drives the authorization URL. |
| `GITHUB_APP_CLIENT_SECRET` | Yes for auth | Server-side secret for the authorization-code exchange. Never exposed to the browser. |
| `GITHUB_OAUTH_CALLBACK_URL` | Yes for auth | Must exactly match the App's Authorization callback URL, e.g. `http://127.0.0.1:3000/api/auth/github/callback`. |
| `GITHUB_APP_ID` | No | App-level identity (the numeric App ID). **Not consumed by the current user-authorization flow.** |
| `GITHUB_APP_PRIVATE_KEY` | No | App-level signing credential. **Not consumed by the current user-authorization flow.** |

### Generating a session encryption key

Generate a fresh 256-bit key per deployment (never reuse one across
deployments, and never commit one):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

This task's documentation deliberately does not include any real secrets; put
generated values in your local `.env` or environment only.

## Starting frontend and backend

**Development (two terminals):**

```bash
# Terminal 1 — API server on http://127.0.0.1:3000
npm run dev:server

# Terminal 2 — Vite frontend on http://localhost:5173 (proxies /api to :3000)
npm run dev
```

**Production:**

```bash
npm run build        # frontend bundle → dist/
npm run build:server # backend build → dist-server/
NODE_ENV=production npm start   # node dist-server/server/index.js
```

With `NODE_ENV=production`, the session cookie is always sent with the
`Secure` attribute (serve over HTTPS).

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server (frontend) with the `/api` proxy. |
| `npm run dev:server` | Backend dev server via `tsx` (no build step). |
| `npm run build` | Production frontend build (Vite). |
| `npm run build:server` | Production backend build (TypeScript → `dist-server/`). |
| `npm start` | Run the compiled backend (`node dist-server/server/index.js`). |
| `npm run lint` | ESLint over the project. |
| `npm run typecheck` | `tsc --noEmit` over all three TypeScript projects (web, server, integration). |
| `npm test` | Vitest unit/mock suite (no network access). |
| `npm run test:e2e` | Playwright browser E2E suite (Chromium). |
| `npm run typecheck:integration` | Typecheck the integration test modules. |
| `npm run test:integration:offline` | Offline integration **safety** suite (no credentials, no network). |
| `npm run test:integration` | **Real-GitHub integration suite — opt-in only** (see below). |

## Testing

- **Unit/mock tests** (`npm test`) — fast, hermetic, mock GitHub; no network.
- **Browser E2E tests** (`npm run test:e2e`) — Playwright driving Chromium
  against the local stack; includes assertions that no credentials appear in
  the DOM/console. If it fails with "Executable doesn't exist", the Playwright
  browser binaries are missing — run `npx playwright install chromium` and
  re-run.
- **Offline integration safety tests** (`npm run test:integration:offline`) —
  verify the live-suite safety gates (opt-in handling, token handling,
  cleanup) without any credentials or network.
- **Real-GitHub integration tests** (`npm run test:integration`) — run against
  an **actual GitHub API** with a real token. This suite is **explicitly
  opt-in** and requires a **disposable, dedicated test repository** with a
  **restricted token**. Never point it at a production repository (e.g.
  SecondBrain or the GitDatNote source repository). Full instructions and the
  opt-in environment variables are in [`integration/README.md`](integration/README.md).

## Using the app

The sections below describe what the running app actually offers, at the
commit recorded in [Validation and development
status](#validation-and-development-status). Capabilities that are not
implemented are called out as deferred rather than described as if they
worked.

### Appearance settings

Open **Settings** (gear) in the sidebar navigation. The Settings hub has five
tabs — General, Appearance, Publishing, GitHub, and About — and **Appearance**
is the functional one; the others are structural placeholders with deferred
content.

- **Theme mode:** Light, Dark, or **System** (the default). System follows the
  operating system's `prefers-color-scheme` setting and updates live while the
  app is open.
- **Accent palette:** six palettes — **Lavender** (default), Sage, Ocean,
  Slate, Clay, and Teal. Every mode card and swatch is a real button with
  keyboard navigation, and each change updates a polite status live region
  (`role="status"`) with the selection you made (for example, "Dark theme
  applied", "Clay accent applied"). Delivery of those announcements inside a
  real screen reader is unverified — see the accessibility limitations below.
- **Persistence:** mode and palette are stored per browser in `localStorage`
  under the key `gitdatnote.appearance.v1` (a `{ mode, palette }` record).
  There is no server-side profile: another browser (or a cleared profile)
  starts from the defaults — System theme, Lavender palette.

### Article dashboard

The article list reads the Markdown files under the repository's content root
(see [Repository and content safety](#repository-and-content-safety)):

- Each row shows the article title, an excerpt, a text **Draft/Published**
  badge, and the front-matter article date when present. The app does not
  invent timestamps — the GitHub content API does not expose per-file commit
  dates.
- The list's **All / Drafts / Published** filter tabs carry counts; **search**
  filters the loaded rows client-side (a "Clear search" action appears when
  nothing matches); **sort** orders by newest or oldest article date, default
  newest. The sidebar's **Articles**, **Drafts**, and **Published** items
  provide the corresponding navigation.
- **New Article** creates a Markdown draft (write access and a valid session
  are required); the editor opens only after the server confirms creation, and
  duplicate in-flight creates are suppressed.
- Honest empty states cover: no articles yet, no search matches, no repository
  selected, read-only repository, revoked access, and GitHub unavailable.

### Editor

- **Write / Preview** — the header toggle switches between the Markdown source
  canvas and a sanitized rendered preview (see
  [Markdown sanitization](#markdown-sanitization)).
- **Inspector** — a tabbed side panel (a full-height overlay below 1024 px):
  **Details** is functional (slug, status, description, tags, article date);
  the article **title** is edited in the editor header, not in Details.
  **SEO** and **Options** are structural placeholders with deferred content. The
  **Featured image** control is a clearly disabled placeholder ("Available
  when image upload is available") — image management is deferred (see
  [Images](#images)).
- **Save** writes through the content API with SHA-conflict protection;
  unrelated front matter is preserved byte-for-byte and the draft/published
  status is always explicit. **Publish** is a labeled split control and
  deliberately has no keyboard shortcut.
- **Rename** — when the repository is writable, the slug field is editable
  with a clearly labeled **Rename** control. Renaming is rejected while the
  article has unsaved edits: **save the outstanding edits first** — the app
  does not auto-save (your slug proposal is kept and applied after the save).
  The rename itself is an atomic server-side move guarded by the current SHA,
  and the editor adopts the server's returned path. A `409` SHA conflict
  surfaces the same conflict dialog as a save — never an automatic merge or
  overwrite; a destination collision is a different outcome (see below).
- **Conflict recovery** — two distinct `409` outcomes. A **SHA conflict** (the
  remote file changed under you) opens a dialog offering **Keep editing** (your
  local draft is preserved and a visible warning remains) or **Reload** (loads
  the server's current copy). A **destination collision** (`FILE_EXISTS` —
  another article already occupies the new filename) cannot be resolved by
  reloading: the rename is not applied, the attempted slug is kept, and you
  must choose a different slug — the destination is never overwritten. Reload
  responses are sequenced: a stale response superseded by a later Reload is
  discarded, while the current reload response is applied to the draft.
- **Permissions and errors** — `canWrite` is authoritative: a read-only
  repository opens the editor read-only ("This repository is read-only for
  you."), and access revoked mid-edit flips the editor to read-only with an
  explicit message. Failed saves and publishes report the server's error
  honestly — the draft and your edits are kept. A retry control appears only
  when the server's error envelope marks the failure retryable (a local
  front-matter parse failure is not retryable — retrying cannot fix content);
  retrying repeats the failed operation — a failed save retries its write, a
  failed reload retries its read. An unsaved-changes guard confirms before
  leaving with unsaved work.

#### Keyboard shortcuts

Editor shortcuts apply while focus is inside the editor and are suppressed
while the Insert Image dialog is open (the dialog owns the keyboard). The
save, formatting, and focus-free shortcuts additionally require an editable
editor — `handleEditorKeyDown` returns early in read-only mode (`Escape`
still exits focus-free mode):

| Keys | Action |
|---|---|
| `Ctrl/Cmd+S` | Save — intercepted in the editable editor; an intentional no-op when there is nothing to save or a save is blocked. In read-only mode the handler returns before the save branch, so the key is not intercepted |
| `Ctrl/Cmd+B` | Bold the selection (write mode, body canvas) |
| `Ctrl/Cmd+I` | Italicize the selection (write mode, body canvas) |
| `Ctrl/Cmd+K` | Insert or edit a link (write mode, body canvas) |
| `Ctrl/Cmd+Shift+D` | Toggle focus-free mode (body canvas) |
| `Escape` | Leave focus-free mode |

There is no Publish shortcut (the labeled split Publish control only), and
`Ctrl/Cmd+P` is deliberately left unbound so the browser's Print behavior is
preserved. Insert Image has no reserved shortcut.

### GitHub onboarding and repository configuration

The four-step onboarding wizard, entered from the disconnected state, walks
through:

1. **Connect GitHub** — starts the existing OAuth authorization flow; the
   wizard advances only after the server confirms the connection.
2. **Choose a repository** — the authoritative repository list with honest
   capabilities: each repository is badged *read & write*, *read-only*, or
   *no access* from its actual permissions. Repositories without read access
   remain selectable, but the wizard blocks progression (Next stays
   disabled), explains the missing access, and offers **Refresh repository
   list** as the recovery control; progress stays blocked until a refreshed
   list confirms read access for the same repository. If read access is
   revoked mid-flow, the same access-revoked panel and recovery apply.
3. **Configure the publishing site** — content root and image directory
   inputs, validated client-side (no absolute paths, traversal, or NUL
   bytes).
   - The **content root** is a **persisted setting**: saving stores a
     per-repository override via
     `PUT /api/repos/{owner}/{repo}/settings/content-root`, and the summary
     states whether the root is unsaved, saved on the server, or the server
     default. Without a saved override, a repository resolves to the built-in
     default **`src/posts`**; any existing repository-relative directory (for
     example `Articles`) can be saved as the root. The server re-validates
     every save, and article writes carry a per-repository
     `contentRootRevision` token so a stale root cannot silently write
     elsewhere (see [Repository and content
     safety](#repository-and-content-safety)).
   - The **image directory** is a **proposed-only draft** in this version: it
     is not persisted ("The image directory is proposed only — it is not
     persisted in this version."), and persistence awaits the image API.
4. **You're ready** — a summary of the connected account, repository, and
   configuration that distinguishes proposed from server-confirmed values,
   then opens the real Articles dashboard. No step reports success for
   persistence that did not happen.

### Images

- **Insert Image** (editor toolbar; no reserved shortcut) opens on the
  **From URL** tab: paste an http(s) URL and insert Markdown with
  **informative alt text** (required; whitespace-only counts as blank), or
  check **Decorative image** to insert an explicitly empty alt. Toggling
  Decorative off restores informative text typed earlier. Insertion URLs are
  validated more strictly than the preview's own acceptance set: the
  validator shares the preview pipeline's absolute http(s) checks and layers
  on an explicit nonempty authority, platform URL parsing (a hostname is
  required; host-less forms and malformed ports are rejected), balanced
  parentheses, and Markdown-destination safety (no backslashes or control
  characters). Anything the dialog inserts is therefore also preview-safe,
  but not every preview-safe URL is insertable.
- **Upload** and **From repository** are **disabled**: shown with an
  "Unavailable" note and inert (not clickable), so the limitation is visible
  rather than hidden.
- The **caption, filename, dimensions, size, and preview** controls in the
  dialog are likewise disabled placeholders in this version.
- **Existing Markdown images preview safely:** external http(s) URLs are
  rendered as authored — without requiring a recognized filename extension —
  while repository-relative references are served through the app's
  authenticated image route (resolved against the article's directory) only
  when the final path has a supported image extension (`png`, `jpg`, `jpeg`,
  `gif`, `webp`). Every other reference — data URLs, `javascript:`,
  protocol-relative URLs, repository-relative files with an unsupported or
  missing extension, and traversal or absolute paths — is dropped before the
  preview is inserted.
- **Image-management functionality is deferred until the image API exists:**
  there is no upload, no repository image browsing, no featured-image
  editing, and no caption or metadata support yet.

### Responsive and accessibility behavior

- **Layouts** — mobile (< 640 px), tablet (640–1023 px), and desktop
  (≥ 1024 px). The inspector becomes a full-height overlay below 1024 px; the
  onboarding wizard stacks below 640 px. No horizontal overflow was observed
  at 320, 768, 1024, or 1280 px in real Chromium.
- **Keyboard and focus** — acceptance verification observed every action
  reachable and operable by keyboard; a 2 px focus ring (≥ 3:1 contrast in
  both themes) marked the focused control; dialogs and the inspector overlay
  contained and restored focus; `Escape` closed drawers and dialogs; list
  rows, filter tabs, and row menus are semantic, keyboard-navigable controls.
  These are observed acceptance-verification results, not universal
  accessibility guarantees.
- **Touch and zoom** — acceptance verification measured touch targets at
  ≥ 24 px (primary targets ≥ 44 px on mobile), found no hover-only
  functionality, observed 200 % zoom preserving layout and function with no
  horizontal scroll, and confirmed `prefers-reduced-motion` disables
  transitions and animated decoration.
- **Scope and limitations** — accessibility verification in this change is
  **structural and DOM-level only** (ARIA roles and attributes, live-region
  text, focus containment, measured computed style, and contrast assertions
  per palette × mode). **No assistive-technology interoperability testing was
  performed** — no screen reader was run and axe-core is not installed by
  design — so actual AT behavior (announcement delivery, reading order,
  name/role computation inside a real screen reader) remains unverified.
  **GitDatNote does not claim full WCAG 2.2 AA conformance.** The recorded
  criterion results and limitations live in the change's
  [audit.md](openspec/changes/design-gitdatnote-ui/audit.md).

## Validation and development status

Point-in-time record of the verification state for the app surface described
above (recorded 2026-12-24 at commit
`349909259361a8e324cf78fb9e7a6ad4f5576375` on `feat/gitdatnote-2`):

- **Hosted CI (GitHub Actions, workflow "CI"):** run
  [51649050878](https://github.com/kevinctofel/GitDatNote/actions/runs/51649050878)
  completed **success on the first attempt** at that commit. Both matrix jobs
  (Node.js 24 and Node.js 26) ran lint → typecheck (web + server) → Vitest →
  web build → server build → Playwright browser install → browser E2E, all
  green: **Playwright 166/166** in both jobs and **Vitest 1,616 passed + 1
  pre-existing conditional skip** in both jobs. This is the hosted-CI evidence
  whose verification the OpenSpec task 7.3 note recorded as pending; the run
  above closes that record (the pending statement is preserved there as the
  historical state at task completion).
- **Local results (distinct from hosted CI):** Vitest **1617/1617** (42 test
  files), Playwright **166/166** with `CI=1` and `--workers=2` (the review
  mandate passes the flag; `playwright.config.ts` pins `workers: 1` and was
  not modified), and the offline integration safety suite **54/54**.
- The offline integration suite is a **local-only gate** — hosted CI has no
  step for it. The single conditional Vitest skip
  (`tests/unit/server/session.test.ts`) is environment-conditional and
  pre-existing (the baseline run reports identical counts).

## Security architecture

The following describes the **implemented** behavior, verified against source
and tests. Claims are limited to what the current code actually does.

### CSRF protection

- Every state-changing `POST`, `PUT`, and `DELETE` request under `/api/*`
  — **including logout** — must present a session-bound CSRF token in the
  **`X-CSRF-Token` header** (header-only; no cookie or query-string tokens).
- The token is generated securely (32 random bytes, hex) when the session is
  created, stored in the session database's `csrf_token` column, and returned
  to the authenticated browser through `GET /api/session` (which also reports
  connection status). It is a session-bound bearer credential for header-based
  protection and must be treated as sensitive — it is not public data. (In
  contrast, the GitHub access and refresh tokens are encrypted at rest with
  AES-256-GCM.)
- Checks are constant-time and reject duplicate/malformed headers; a missing
  session yields `401 UNAUTHORIZED`, a missing/malformed/mismatched token
  yields `403 CSRF_INVALID`, and an unreadable token store fails closed with
  `500`.
- CSRF is a separate boundary from repository authorization: passing one never
  substitutes for the other.

### Session cookies

- Cookie name `gitdatnote_session`, carrying a 64-hex random session
  identifier.
- `HttpOnly` (never readable by page scripts), `SameSite=Lax`, `Path=/`.
- `Secure` when `NODE_ENV=production` or when `SESSION_COOKIE_SECURE` is set
  to `true`/`1`.
- `Max-Age`/`Expires` track the session lifetime (`SESSION_MAX_AGE_DAYS`,
  default 7 days); sessions expire and are purged, and logout clears the
  cookie immediately.
- Any missing, malformed, unknown, or expired cookie is treated as
  unauthenticated — no error is surfaced.

### Credential storage, refresh, and rotation

- Sessions (user, GitHub access token, refresh token, expiry) persist in
  server-side **SQLite** (`better-sqlite3`) at `SESSION_DB_PATH`
  (default `./data/sessions.db`, gitignored; parent directory created with
  restrictive permissions on POSIX).
- The GitHub access and refresh tokens are stored **AES-256-GCM encrypted**
  with a random 12-byte IV per write, keyed by `SESSION_ENCRYPTION_KEY`. The
  CSRF token is stored separately in the `csrf_token` column and is not
  encrypted by the session credential encryption routine. The key must be a
  64-hex
  (256-bit) value, unique per deployment, supplied only via the environment,
  and is never logged.
- GitHub **access tokens expire** (the flow requests `offline_access`). When a
  request needs an expired (or within-60-second) token, the server refreshes
  it via GitHub's documented refresh endpoint.
- GitHub **rotates both tokens** on refresh: the new access token and new
  refresh token replace the old ones, and the **old refresh token is consumed
  — it is never retried**.
- Refresh outcomes: HTTP `401` and a genuine credential-rejection `403`
  (including the documented `bad_refresh_token`) **invalidate the session**
  (the user must reconnect); a recognized GitHub rate-limit `403` (indicated
  by `X-RateLimit-Remaining: 0`), HTTP `429`, and transient `5xx`/transport
  failures **preserve the session** for a later retry.
- Refreshes are single-flight per session (one in-flight refresh in this
  single-process server), and refresh-token lifetime is ~180 days.
- The GitHub Client Secret, access tokens, and refresh tokens are never sent
  to browser JavaScript. The browser receives the session identifier in the
  `gitdatnote_session` cookie, which is `HttpOnly`, preventing page
  JavaScript from reading its value. The authenticated session endpoint
  returns the user's non-secret identity, connection status, and the
  session-bound CSRF token — not GitHub credentials.

### Repository and content safety

- Every content request to `/api/repos/{owner}/{repo}/content` passes a
  **fail-closed authorization boundary**: the server re-authorizes the exact
  repository per request (user permission **and** the App installation's
  permission). `GET`/`HEAD` require read access; `POST`/`PUT`/`DELETE` require
  write access. Unauthorized repositories receive a safe `403`
  (`REPO_NOT_ALLOWED`); a rejected GitHub token (`401`) invalidates the
  session.
- **Content root:** each repository resolves to a single content root,
  decided server-side. `src/posts` is the **fallback** used when no override
  has been saved. A user with write access can save a different root via
  `PUT /api/repos/{owner}/{repo}/settings/content-root`; the value is
  validated as a repository-relative directory (no absolute paths, `..`,
  backslashes, or control characters) and must already exist as a directory
  before it is persisted. `GET /api/repos/{owner}/{repo}/settings/content-root`
  returns the resolved root (the saved override, else `src/posts`) plus the
  current configuration `revision`, and `GET /api/repositories` reports the
  root and `contentRootRevision` per repository.
- **Stale-write rejection:** article writes (create/update/rename) carry the
  `contentRootRevision` the client observed. If the saved root changed in the
  meantime, the server rejects the write with `409`
  (`CONTENT_ROOT_CHANGED`, carrying the current revision) before touching the
  repository. The write destination is always the server-resolved root — the
  revision is only a staleness token; the browser never chooses the
  destination.
- **Path validation:** requested paths are relative to the
  server-resolved content root — the browser never supplies the root — and
  must stay beneath it. Every article operation (list/read/create/update/
  rename) resolves the root server-side, so the dashboard and editor always
  operate on the saved root. Absolute paths, `..` traversal, backslashes,
  and control characters are rejected (`PATH_INVALID`).
- **Size limits:** a single Markdown file may not exceed **1 MiB
  (1,048,576 UTF-8 bytes)**; oversized content is rejected as
  `CONTENT_TOO_LARGE` before any upstream write.
- **Update conflict handling:** updates supply the file's current `sha`; a
  mismatch (concurrent modification) is rejected as `SHA_CONFLICT` and returns
  the current `sha` so clients can reconcile. Creates reject an existing
  path as `FILE_EXISTS`.
- Repository discovery (`GET /api/repositories`) reports per-repository
  `canRead`/`canWrite` capability from the same live authorization.

### Logging

- Structured single-line JSON request logs gated by `LOG_LEVEL`.
- Log lines carry only the method, a **sanitized route label**, status, and
  duration — dynamic paths are reduced to fixed templates (e.g.
  `/api/repos/{owner}/{repo}/content`); unparseable request targets log a
  fixed `(unparseable)` marker.
- Query strings, request/response bodies, headers, tokens, session cookies,
  authorization headers, article content, and raw sensitive paths are never
  logged (the OAuth callback query string, which contains the code, is never
  logged).
- Unexpected errors are logged server-side as the error **name only** and
  returned to clients as a safe `500` envelope without messages, stacks, or
  paths.

### Markdown sanitization

- Markdown preview is **client-side only** (`src/web/markdown.ts`); the
  server returns raw content and never renders Markdown.
- Parsing uses `marked` (GFM) and output is sanitized with **DOMPurify's
  default profile** plus an explicit deny list: `script`, `style`, `iframe`,
  `object`, `embed`, `form`, `meta`, `base`, `noscript` tags; `style` and
  `formaction` attributes.
- This removes script execution, inline event handlers, dangerous URL
  schemes (`javascript:`, `data:`), and embedded active content from
  previewed articles.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "Not connected" and Connect GitHub fails with a config error | GitHub App env vars are missing. The unconfigured server logs `auth_not_configured`; set `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, and `GITHUB_OAUTH_CALLBACK_URL`. |
| GitHub redirect error ("callback URL mismatch") | The App's Authorization callback URL and `GITHUB_OAUTH_CALLBACK_URL` differ (scheme, host, port, or path). Make them identical. |
| Session/storage errors at sign-in | `SESSION_ENCRYPTION_KEY` is missing or malformed (must be 64 hex chars). The server starts without it and logs `session_storage_unavailable`, but no session can be created. Generate a fresh key with the command above. |
| Backend won't start: invalid port | `PORT` must be a base-10 integer 1–65535; invalid values log `invalid_port` and the server exits. |
| Port already in use | Stop the other process or change `PORT`; verify with your OS tooling (e.g. `ss -ltn`). |
| Frontend loads but API calls fail | The Vite proxy targets `http://localhost:3000` — make sure the backend is running on that port (or adjust `vite.config.ts` and `HOST`/`PORT` consistently). |
| `401 UNAUTHORIZED` on a state-changing request | No valid session — sign in again (the session may have expired or been invalidated, e.g. after a refresh-token rejection). |
| `403 CSRF_INVALID` on save/logout | The `X-CSRF-Token` header is missing, stale, or doesn't match the session. Re-fetch `GET /api/session` and use the current `csrfToken`. |
| `403 REPO_NOT_ALLOWED` on repository/content access | The App is not installed on (or lacks the Contents/Metadata permission for) that repository — check the App installation and repository selection. |
| `npm run test:e2e` fails with "Executable doesn't exist" | Playwright browser binaries are missing: run `npx playwright install chromium`, then re-run. |

## Current limitations and next steps

GitDatNote 2.0 now includes a working app surface — onboarding, the article
dashboard, the Markdown editor with draft/publish, appearance settings, and
URL-based image insertion — but it is **not yet a finished blogging product**:

- **No turnkey blog creation** — the App intentionally cannot create
  repositories; users work with repositories they already have access to.
  Starter-template provisioning is a later change.
- **No full publishing workflow** — articles publish by updating their
  front-matter status and committing to the repository, but there is no
  GitHub Pages deployment status, job log, or retry flow in the app yet.
- **Image management is deferred until the image API exists** — no device
  upload, no repository image browsing, no featured-image editing, and no
  caption, filename, dimension, size, or metadata support. The Insert Image
  dialog's Upload and From repository options are visibly disabled, and the
  editor's Featured image control states "Available when image upload is
  available."
- **The image directory setting is proposed-only** — it is not persisted in
  this version (the content root is persisted).
- **Placeholder tabs** — the inspector's SEO and Options tabs and the
  Settings hub's General, Publishing, GitHub, and About tabs are structural
  placeholders with deferred content.
- The current authorization flow does not yet use `GITHUB_APP_ID` or
  `GITHUB_APP_PRIVATE_KEY` (reserved for App-level operations such as
  repository creation, out of scope for this change).
- **Accessibility verification is structural and DOM-level only** — no
  assistive-technology interoperability testing was performed and no full
  WCAG 2.2 AA conformance is claimed (see
  [Using the app](#using-the-app) and the change's `audit.md`).

The tracked plan for this work lives in the OpenSpec change
`design-gitdatnote-ui`; the earlier `modernize-gitdatnote-foundation` change
is complete and archived under `openspec/changes/archive/`.
