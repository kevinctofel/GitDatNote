import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionState, SessionUser } from "../types";
import { ApiError, type ApiClient } from "../api";
import { useRepository } from "../repo-context";
import type {
  ContentRootSetting,
  ErrorDetail,
  Repository,
} from "../../shared/types";
import { validateContentPath } from "../../shared/validate";
import { errorDetail } from "../../shared/errors";
import { setOnboardingIntent } from "../onboarding-intent";
import { ApiErrorRecovery } from "./ApiErrorRecovery";
import { CheckIcon, ExternalLinkIcon, GitHubIcon, LockIcon } from "./ShellIcons";
import "./OnboardingWizard.css";

/** Task 5.1 — the four-step GitHub onboarding flow from design §5.3.
 *
 * Split panel (`.onboarding-panel`): a left vertical stepper (`.onboarding-step`
 * rows, the current one identifiable via `.onboarding-step--current`) and a
 * right elevated content card (`.onboarding-card onboarding-step-N`) for the
 * current step. Below the 640px breakpoint the columns stack.
 *
 * The wizard owns only navigation state. Step 1 reuses the existing
 * authentication entry point and session state (advancing only when the server
 * confirms a connected session). Step 2 reuses the authoritative repository
 * list and selection model (RepositoryProvider). Step 3 edits the
 * per-repository content root: the input is prefilled from the server's
 * effective root, the help line distinguishes an unsaved change from a
 * server-saved override and the built-in default, and Save persists the root
 * through `PUT /api/repos/{owner}/{repo}/settings/content-root` — success is
 * shown only after the server confirms, and a failed save preserves the
 * input and offers a retry. The image directory stays a proposed,
 * non-persisted draft (image-directory persistence is a later task). Step 4
 * distinguishes the saved (or default) server configuration from unsaved
 * changes and offers a guarded completion (Task 5.3): it opens the real
 * Articles dashboard with the selected repository retained, and it is
 * blocked while the content root has an unsaved change.
 */

const OAUTH_START = "/api/auth/github/start";

type OnboardingStepId = "connect" | "repository" | "site" | "summary";

const STEP_TITLES: Record<OnboardingStepId, string> = {
  connect: "Connect GitHub",
  repository: "Choose a repository",
  site: "Configure the publishing site",
  summary: "You're ready",
};

const STEP_DESCRIPTIONS: Record<OnboardingStepId, string> = {
  connect: "Link your GitHub account to continue.",
  repository: "Choose the repository that hosts this site's content.",
  site: "Tell the app where this site's content and images live.",
  summary: "Review your selections.",
};

const STEP_ORDER: OnboardingStepId[] = ["connect", "repository", "site", "summary"];

function repoKey(repo: Repository): string {
  return repo.name === "" ? repo.owner : `${repo.owner}/${repo.name}`;
}

function sameRepo(a: Repository | null, b: Repository): boolean {
  return a !== null && a.owner === b.owner && a.name === b.name;
}

function accessBadge(repo: Repository): { className: string; label: string } {
  if (!repo.canRead) {
    return { className: "onboarding-badge onboarding-badge--none", label: "no access" };
  }
  return repo.canWrite
    ? { className: "onboarding-badge onboarding-badge--readwrite", label: "read & write" }
    : { className: "onboarding-badge onboarding-badge--readonly", label: "read-only" };
}

/** Task 5.2: read-only access — proceed with read-only expectations
 * (design §5.3). Shown whenever the selected repository is read-only, so
 * onboarding never implies a write capability the account does not have.
 * Rendered by both the Configure step and the summary step, and it updates
 * in place when a refreshed list revokes the selection's write permission. */
function ReadOnlyNote({ selected }: { selected: Repository | null }) {
  if (selected === null || !selected.canRead || selected.canWrite) {
    return null;
  }
  return (
    <p className="onboarding-readonly-note" role="note">
      This repository is read-only for your account: GitDatNote can browse
      its contents, but it cannot write or publish to it until GitHub
      grants write access.
    </p>
  );
}

function ConnectStep({
  user,
  connected,
  startConnect,
}: {
  user: SessionUser;
  connected: boolean;
  startConnect: () => void;
}) {
  return (
    <>
      <div className="onboarding-connect-logo" aria-hidden>
        <GitHubIcon size={40} />
      </div>
      <p className="onboarding-connect-copy">
        Connect your GitHub account to browse and edit the site it hosts.
      </p>
      {connected ? (
        <p className="onboarding-connect-copy" role="status">
          Connected as <strong>{user.login}</strong>.
        </p>
      ) : (
        <button type="button" className="onboarding-connect-button" onClick={startConnect}>
          <span>Connect GitHub</span>
          <ExternalLinkIcon size={16} />
        </button>
      )}
      <p className="onboarding-trust">
        <LockIcon size={16} />
        <span>Your content stays in your GitHub account.</span>
      </p>
      <p className="onboarding-perms">
        GitDatNote asks only for Contents read/write and Metadata read, for
        the repositories you select — it never requests permission to create
        repositories.
      </p>
    </>
  );
}

function RepositoryStep({
  selected,
  selectRepository,
  returning,
  onSkipToDashboard,
}: {
  selected: Repository | null;
  selectRepository: (repo: Repository) => void;
  /**
   * Task 5.2 (returning user): the current selection is readable and already
   * carries a server-confirmed content root, so the wizard offers a skip to
   * the dashboard. Explicit setup stays reachable (Next and the fields are
   * unchanged).
   */
  returning: boolean;
  /**
   * Task 5.2 (returning user): opens the real Articles dashboard through
   * the app's dedicated guarded continuation — separate from the cancel
   * (onClose).
   */
  onSkipToDashboard?: () => void;
}) {
  const { repositories, status, detail, retry } = useRepository();

  return (
    <div>
      <p>{STEP_DESCRIPTIONS.repository}</p>
      {(status === "loading" || status === "idle") && (
        <p className="onboarding-muted">Loading repositories…</p>
      )}
      {status === "error" && (
        <p className="onboarding-repo-error" role="alert">
          Could not load repositories{detail ? `: ${detail.message}` : ""}.{" "}
          <button type="button" className="onboarding-back" onClick={retry}>
            Retry
          </button>
        </p>
      )}
      {status === "ready" &&
        (repositories.length === 0 ? (
          <p className="onboarding-repo-hint">
            No repositories are available for your account. The GitDatNote
            GitHub App may not be installed on your account or organization,
            or no repository grants it read access — the list is empty in
            either case. Confirm the app is installed, then try again.{" "}
            <button
              type="button"
              className="onboarding-back"
              onClick={retry}
            >
              Retry
            </button>
          </p>
        ) : (
          <>
            <fieldset className="onboarding-repo-fieldset">
              <legend className="onboarding-muted">Repositories</legend>
              <ul className="onboarding-repo-list" role="radiogroup" aria-label="Repositories">
                {repositories.map((repo) => {
                  const badge = accessBadge(repo);
                  return (
                    <li key={repoKey(repo)} className="onboarding-repo-option">
                      <input
                        type="radio"
                        name="onboarding-repository"
                        value={repoKey(repo)}
                        aria-label={repoKey(repo)}
                        checked={sameRepo(selected, repo)}
                        onChange={() => selectRepository(repo)}
                      />
                      <span className="onboarding-repo-name">{repoKey(repo)}</span>
                      <span className={badge.className}>{badge.label}</span>
                    </li>
                  );
                })}
              </ul>
            </fieldset>

            {/* Task 5.3 (v3): the selection's read access was revoked by an
             * authoritative refresh. Explain the revocation truthfully,
             * give reconnect guidance, and offer an actionable recovery
             * control — the provider's existing supported refresh flow
             * (the same `retry` the load-failure and empty-list banners
             * use, which issues exactly one more authorized
             * `GET /api/repositories`; no authorization bypass, no new
             * backend endpoint). Progression stays blocked while read
             * access is not confirmed (see `selectedRepoConfirmed`); a
             * readable read-only repository is unaffected (canRead). */}
            {selected !== null && !selected.canRead && (
              <div className="onboarding-access-revoked" role="alert">
                <p>
                  GitDatNote no longer has read access to{" "}
                  <strong>{repoKey(selected)}</strong> — the latest
                  repository list does not grant read permission for it, so
                  onboarding cannot continue with this selection.
                </p>
                <p>
                  To restore access, confirm the GitDatNote GitHub App is
                  installed on that repository with Contents read (or ask a
                  repository owner to grant it), then refresh the list.
                </p>
                <button
                  type="button"
                  className="onboarding-back"
                  onClick={retry}
                >
                  Refresh repository list
                </button>
              </div>
            )}

            {/* Task 5.2 (returning user): the current selection is readable
             * and already carries a server-confirmed content root, so the
             * wizard offers a skip to the real Articles dashboard through
             * the app's dedicated guarded continuation (separate from the
             * cancel). Navigation only: nothing is persisted or claimed to
             * be saved, and explicit setup stays reachable (Next and the
             * fields below are unchanged). */}
            {returning && selected !== null && onSkipToDashboard !== undefined && (
              <div className="onboarding-returning">
                <p>
                  The server&apos;s active content root for this repository is{" "}
                  <code>{selected.contentRoot}</code> — its saved override or
                  the built-in default.
                  Continue to the dashboard now, or reconfigure the site below.
                </p>
                <button
                  type="button"
                  className="onboarding-next"
                  onClick={onSkipToDashboard}
                >
                  Continue to the dashboard
                </button>
              </div>
            )}
            {selected === null && (
              <p className="onboarding-repo-hint">Select a repository to continue.</p>
            )}
          </>
        ))}
    </div>
  );
}

function ConfigureSiteStep({
  selected,
  contentRoot,
  imageDir,
  contentRootHelp,
  settingLoadError,
  saveError,
  canSave,
  saving,
  imageDirError,
  setContentRoot,
  setImageDir,
  onSave,
}: {
  selected: Repository | null;
  contentRoot: string;
  imageDir: string;
  /**
   * The content root's state line: validation error, unsaved change,
   * server-saved value, built-in default, or the neutral server value when
   * the setting's provenance is unknown.
   */
  contentRootHelp: string;
  /** Set when the setting read failed — provenance unknown, input still usable. */
  settingLoadError: string | null;
  /** The last failed save for the selected repository, or null. */
  saveError: ErrorDetail | null;
  /** Save is offered: a write-authorized, connected, dirty, valid draft. */
  canSave: boolean;
  /** A save request is in flight. */
  saving: boolean;
  imageDirError: string | null;
  setContentRoot: (value: string) => void;
  setImageDir: (value: string) => void;
  /** Persist the current content root draft to the server. */
  onSave: () => void;
}) {
  return (
    <div>
      <p>{STEP_DESCRIPTIONS.site}</p>
      <ReadOnlyNote selected={selected} />
      <div className="onboarding-field">
        <label htmlFor="onboarding-content-root">Content root</label>
        <input
          id="onboarding-content-root"
          className="onboarding-input"
          type="text"
          value={contentRoot}
          onChange={(event) => setContentRoot(event.target.value)}
        />
        <p id="onboarding-content-root-help" className="onboarding-field-help">
          {contentRootHelp}
        </p>
        {settingLoadError !== null ? (
          <p className="onboarding-field-help">
            We could not confirm whether this value was saved by you:{" "}
            {settingLoadError}
          </p>
        ) : null}
        {saveError !== null ? (
          <ApiErrorRecovery
            detail={saveError}
            onRetry={onSave}
            pending={saving}
          />
        ) : null}
        {canSave ? (
          <button
            type="button"
            className="onboarding-save-root"
            onClick={onSave}
            disabled={saving}
          >
            {saving ? "Saving…" : "Save content root"}
          </button>
        ) : null}
      </div>
      <div className="onboarding-field">
        <label htmlFor="onboarding-image-dir">Image directory</label>
        <input
          id="onboarding-image-dir"
          className="onboarding-input"
          type="text"
          value={imageDir}
          onChange={(event) => setImageDir(event.target.value)}
        />
        {imageDirError ? (
          <p
            className="onboarding-field-error"
            id="onboarding-image-dir-error"
            role="alert"
          >
            {imageDirError}
          </p>
        ) : null}
      </div>
      <p className="onboarding-ownership">
        You keep ownership of all content in your GitHub repository.
        GitDatNote only writes files you ask it to.
      </p>
      <p className="onboarding-proposed-note">
        Saving the content root updates the server&apos;s active root for this
        repository. The image directory is <strong>proposed</strong> only — it
        is not persisted in this version.
      </p>
    </div>
  );
}

function SummaryStep({
  user,
  selected,
  contentRoot,
  imageDir,
  serverRoot,
  contentRootState,
  saveError,
  canSave,
  saving,
  onSave,
}: {
  user: SessionUser;
  selected: Repository | null;
  contentRoot: string;
  imageDir: string;
  /** The server's effective content root for the selected repository. */
  serverRoot: string;
  /** The draft's state relative to the server: dirty / saved / default / unknown / invalid. */
  contentRootState: "dirty" | "saved" | "default" | "unknown" | "invalid";
  /** The last failed save for the selected repository, or null. */
  saveError: ErrorDetail | null;
  /** Save is offered: a write-authorized, connected, dirty, valid draft. */
  canSave: boolean;
  /** A save request is in flight. */
  saving: boolean;
  /** Persist the current content root draft to the server. */
  onSave: () => void;
}) {
  const account = user.name ? `${user.name} (@${user.login})` : `@${user.login}`;
  return (
    <>
      <p className="onboarding-summary-account">
        <strong>Connected as</strong> {account}
      </p>
      <h3 className="onboarding-summary-heading">Site configuration</h3>
      <dl className="onboarding-summary">
        <dt>Repository</dt>
        <dd>{selected ? repoKey(selected) : "—"}</dd>
        <dt>Content root</dt>
        <dd>
          {contentRoot || "—"}
          {contentRootState === "dirty" ? " (unsaved)" : null}
          {contentRootState === "saved" ? " (saved on the server)" : null}
          {contentRootState === "default" ? " (server default)" : null}
        </dd>
        <dt>Image directory (proposed)</dt>
        <dd>{imageDir || "—"}</dd>
      </dl>
      {selected ? (
        serverRoot !== "" ? (
          <p className="onboarding-active-root">
            {contentRootState === "dirty" ? (
              <>
                The repository&apos;s active content root on the server is still{" "}
                <code>{serverRoot}</code> — the change above has not been saved
                yet.
              </>
            ) : (
              <>
                The repository&apos;s active content root on the server is{" "}
                <code>{serverRoot}</code>.
              </>
            )}
          </p>
        ) : (
          <p className="onboarding-active-root">
            The server has not confirmed a content root for this repository
            yet. The value above is a draft only — nothing has been applied or
            persisted.
          </p>
        )
      ) : null}
      {saveError !== null ? (
        <ApiErrorRecovery
          detail={saveError}
          onRetry={onSave}
          pending={saving}
        />
      ) : null}
      {canSave ? (
        <button
          type="button"
          className="onboarding-save-root"
          onClick={onSave}
          disabled={saving}
        >
          {saving ? "Saving…" : "Save content root"}
        </button>
      ) : null}
      {contentRootState === "dirty" ? (
        <p className="onboarding-field-error" role="alert">
          {selected?.canWrite
            ? "Save the content root above before opening the dashboard, so the site uses the root you chose."
            : "You don't have write access to this repository, so the content root change cannot be saved. Go back and restore the saved value to continue."}
        </p>
      ) : null}
      <ReadOnlyNote selected={selected} />
      <p className="onboarding-proposed-note">
        The image directory is <strong>proposed</strong> and is not persisted
        in this version. Opening the dashboard keeps this repository selected.
      </p>
    </>
  );
}

export function OnboardingWizard({
  client,
  connection,
  onClose,
  onSkipToDashboard,
  onComplete,
}: {
  client: ApiClient;
  connection: ConnectionState;
  /** Cancel: return to the app shell (ConnectedView/DisconnectedView). */
  onClose?: () => void;
  /**
   * Task 5.2 (returning user): opens the real Articles dashboard — a
   * dedicated continuation, separate from the cancel (onClose). The app
   * revalidates the connected session on the guarded navigation path,
   * closes onboarding, and activates Articles while the shared repository
   * context retains the selected repository.
   */
  onSkipToDashboard?: () => void;
  /**
   * Task 5.3 (onboarding completion): opens the real Articles dashboard
   * from the summary step — a dedicated guarded continuation, separate from
   * the cancel (onClose) and the returning-user skip (onSkipToDashboard).
   * The app revalidates the connected session, closes onboarding, and
   * activates Articles while the shared repository context retains the
   * selected repository. It is offered only while the content root has no
   * unsaved change, so the dashboard opens with the server's active root
   * matching the configuration the user confirmed.
   */
  onComplete?: () => void;
}) {
  // The wizard reads repository state from the surrounding
  // RepositoryProvider and uses `client` for the per-repository content
  // root setting (GET/PUT /api/repos/{owner}/{repo}/settings/content-root).
  const session = connection.status === "connected" ? connection.session : null;
  const user: SessionUser =
    session && session.connected ? session.user : { login: "unauthenticated" };
  const {
    selected,
    selectRepository,
    repositories,
    status: repositoryStatus,
    retry,
  } = useRepository();
  const [step, setStep] = useState<OnboardingStepId>("connect");
  // Task 5.2 (returning users / previously configured sites): the content
  // root draft is keyed by repository identity (owner/name). The user's
  // edit of one repository's root is never presented as another
  // repository's configuration: choosing a different repository proposes
  // that repository's authoritative (server-confirmed) root, and returning
  // restores the earlier draft.
  const [draftRoots, setDraftRoots] = useState<Record<string, string>>({});
  const [imageDir, setImageDir] = useState("Images/");
  // Per-repository content root setting as the server has it:
  // `{ contentRoot, source }` — fetched on demand for the selected
  // repository (no upstream GitHub request; pure server state).
  // `source: "saved"` marks a user-saved override, `"default"` the
  // built-in fallback.
  const [contentRootSettings, setContentRootSettings] = useState<
    Record<string, ContentRootSetting>
  >({});
  // Setting-read failures per repository: provenance is unknown, but the
  // input stays usable (the repository list's server-stamped root covers
  // the gap).
  const [settingLoadErrors, setSettingLoadErrors] = useState<
    Record<string, string | null>
  >({});
  // The last save failure per repository: the draft input is preserved
  // exactly as typed and the shared error contract is offered with a
  // retry.
  const [saveErrors, setSaveErrors] = useState<
    Record<string, ErrorDetail | null>
  >({});
  const [saving, setSaving] = useState(false);
  const saveInFlightRef = useRef(false);
  // Task 5.2 (held save): per-repository generation counters, each bumped
  // on a content-root keystroke for that repository. A held save response
  // may adopt its server-confirmed value as the draft only if no newer
  // text was typed for THAT repository after the save was issued —
  // otherwise the user's newer text is preserved and only the server state
  // (provenance) is updated. One repository's edits never affect another's
  // held save.
  const contentRootDraftGenRef = useRef<Record<string, number>>({});
  // After a successful save, the list refresh (retry()) briefly
  // unconfirms the selection (status "loading"). The reconcile effect must
  // not pull the user out of Configure/summary during that self-inflicted
  // window — they are in the act of confirming the saved root.
  const postSaveRefreshRef = useRef(false);
  // One in-flight setting read per repository; stale responses (repository
  // switched mid-request) are ignored.
  const settingRequestRef = useRef<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);

  const isConnected = connection.status === "connected";
  // Task 5.3 (corrected onboarding prerequisite). A valid onboarding
  // prerequisite is a server-confirmed connected session (checked by each
  // consumer), a READY authoritative repository list, and a selected
  // repository with confirmed read permission. Identity alone is not
  // confirmation: the provider retains the last loaded list and selection
  // while a refresh is in flight (status "loading") and after a failed
  // refresh (status "error"), and it adopts changed permissions when the
  // same owner/name remains in a refreshed list — so a held refresh, a
  // refresh error, or a selection whose read permission was revoked leaves
  // access unconfirmed. A readable read-only repository (canRead, no
  // canWrite) remains eligible; a repository with no read access does not.
  const selectedRepoConfirmed =
    selected !== null &&
    repositoryStatus === "ready" &&
    selected.canRead &&
    repositories.some((repo) => repoKey(repo) === repoKey(selected));

  // The server's effective content root for the current selection: the
  // fetched setting when known (freshest, carries provenance), otherwise
  // the repository list's server-stamped root.
  const contentRootSetting =
    selected === null ? undefined : contentRootSettings[repoKey(selected)];
  const serverRoot =
    selected === null
      ? ""
      : contentRootSetting?.contentRoot ?? selected.contentRoot;

  // Task 5.2: the content root draft for the current selection — the
  // user's draft for this repository when one exists, otherwise the
  // server's effective root (the returning-user /
  // previously-configured-site pre-fill). A draft stored under one
  // repository's key can never surface under another's.
  const contentRoot =
    selected === null ? "" : draftRoots[repoKey(selected)] ?? serverRoot;

  // The draft differs from the server's effective root: an unsaved change
  // that must be saved (or reverted) before the wizard completes.
  const contentRootDirty = selected !== null && contentRoot !== serverRoot;

  // Task 5.2 (returning user): the session is server-confirmed (the wizard
  // is on a connected step), the current selection is still in the
  // authoritative server list, it is readable, and it already carries a
  // server-confirmed content root. Such a user can go straight to the
  // dashboard through the app's dedicated guarded continuation
  // (onSkipToDashboard: the app revalidates the connected session, closes
  // onboarding, and activates the real Articles screen — the shared
  // repository context keeps the selection). This is navigation only: no
  // configuration is persisted here and no persistence is claimed.
  const returningToDashboard =
    selectedRepoConfirmed &&
    selected !== null &&
    selected.contentRoot !== "";

  // Task 5.3 (onboarding completion): the summary step's guarded
  // continuation. It is offered only with a server-confirmed connected
  // session, a READY authoritative repository list, and a selected
  // repository with confirmed read permission (`selectedRepoConfirmed`) —
  // the same prerequisite the repository step's progression, the
  // returning-user skip, and the reconciliation effect below use — so a
  // lost session, a held or failed repository refresh, a removed
  // repository, or a revoked read permission prevents an incorrect
  // completion. It is additionally blocked while the content root has an
  // unsaved change, so the dashboard never opens while the server's
  // active root differs from the root the user chose. The started ref
  // guards against a duplicate activation (e.g. a double-click before the
  // app closes the wizard) firing the continuation twice.
  const canComplete =
    step === "summary" &&
    isConnected &&
    selectedRepoConfirmed &&
    !contentRootDirty;
  const completionStartedRef = useRef(false);

  const completeSetup = useCallback(() => {
    if (!canComplete) return;
    if (completionStartedRef.current) return;
    completionStartedRef.current = true;
    onComplete?.();
  }, [canComplete, onComplete]);

  // Shared path validation for the proposed site configuration (design §A-02
  // rules: no absolute paths, no traversal escapes, no null bytes).
  const contentRootCheck = validateContentPath("", contentRoot, "directory");
  const imageDirCheck = validateContentPath("", imageDir, "directory");
  // The draft's state relative to the server: invalid (fails the shared
  // path rules), dirty (differs from the server's effective root), saved
  // (server-confirmed user override), default (built-in fallback), or
  // unknown (empty, or the setting's provenance is not yet known).
  const contentRootState:
    | "dirty"
    | "saved"
    | "default"
    | "unknown"
    | "invalid" =
    contentRoot === ""
      ? "unknown"
      : !contentRootCheck.ok
        ? "invalid"
        : contentRootDirty
          ? "dirty"
          : contentRootSetting !== undefined
            ? contentRootSetting.source
            : "unknown";
  const contentRootHelp =
    contentRoot === ""
      ? "Enter the folder that holds your Markdown files."
      : !contentRootCheck.ok
        ? contentRootCheck.error.message
        : contentRootState === "dirty"
          ? `Unsaved change — the server is still using ${serverRoot}. Save to make ${contentRoot} active for this repository.`
          : contentRootState === "saved"
            ? `Saved on the server: ${serverRoot}.`
            : contentRootState === "default"
              ? `The server is using the built-in default (${serverRoot}) for this repository.`
              : `The server is using ${serverRoot} for this repository.`;
  const imageDirError = imageDirCheck.ok ? null : imageDirCheck.error.message;

  // Step 1 advances only when the server confirms a connected session. A
  // returning authenticated user lands on the repository step.
  useEffect(() => {
    if (isConnected && step === "connect") {
      setStep("repository");
    }
  }, [isConnected, step]);

  // Reconcile when a prerequisite disappears (task 5.1 follow-up). A lost
  // session returns the wizard to the Connect step — it never fabricates a
  // connected state. An unavailable/cleared repository prevents
  // Configure/summary progression by returning to the repository step.
  useEffect(() => {
    if (!isConnected && step !== "connect") setStep("connect");
  }, [isConnected, step]);


  // Reconcile when a prerequisite disappears (task 5.1 follow-up;
  // corrected in task 5.3). A lost session returns the wizard to the
  // Connect step — it never fabricates a connected state. An unconfirmed
  // repository prerequisite (the selection cleared, a refresh held in
  // flight, a failed refresh, or a selection whose read permission was
  // revoked) prevents Configure/summary progression by returning to the
  // repository step, which truthfully reports the loading, error, or
  // access state.
  useEffect(() => {
    if (
      isConnected &&
      !selectedRepoConfirmed &&
      (step === "site" || step === "summary")
    ) {
      // The post-save list refresh briefly unconfirms the selection
      // (status "loading"): only a PERSISTENT unconfirmed state (a failed
      // refresh, a cleared selection) reconciles. Consume the guard in
      // that case so it can never mask a later reconciliation.
      if (postSaveRefreshRef.current && repositoryStatus === "loading") {
        return;
      }
      postSaveRefreshRef.current = false;
      setStep("repository");
    }
  }, [isConnected, selectedRepoConfirmed, step, repositoryStatus]);

  // Re-confirmation ends the post-save refresh window.
  useEffect(() => {
    if (selectedRepoConfirmed) postSaveRefreshRef.current = false;
  }, [selectedRepoConfirmed]);

  // Move focus into the current step's card whenever the step changes.
  useEffect(() => {
    sectionRef.current?.focus();
  }, [step]);

  const startConnect = useCallback(() => {
    // Preserve a short-lived onboarding intent across the OAuth navigation so
    // the wizard can resume at "Choose a repository" on return (using the
    // server-confirmed session). Stores no credentials or proposed config.
    setOnboardingIntent();
    window.location.assign(OAUTH_START);
  }, []);

  const stepIndex = STEP_ORDER.indexOf(step) + 1;
  const headingId = `onboarding-heading-${step}`;
  const sectionId = `onboarding-step-${stepIndex}`;

  const canNext = (() => {
    if (step === "connect") return isConnected;
    if (step === "repository") return selectedRepoConfirmed;
    if (step === "site") {
      return (
        selectedRepoConfirmed &&
        contentRoot !== "" &&
        contentRootCheck.ok &&
        imageDirCheck.ok
      );
    }
    return false;
  })();

  const next = useCallback(() => {
    if (step === "connect" && isConnected) setStep("repository");
    else if (step === "repository") {
      if (!selectedRepoConfirmed) return;
      setStep("site");
    } else if (step === "site") {
      // An unconfirmed repository (cleared selection, held or failed
      // refresh, or no confirmed read access) cannot advance to the
      // summary.
      if (!selectedRepoConfirmed) {
        setStep("repository");
        return;
      }
      setStep("summary");
    }
  }, [step, isConnected, selectedRepoConfirmed]);

  const back = useCallback(() => {
    if (step === "repository") setStep("connect");
    else if (step === "site") setStep("repository");
    else if (step === "summary") {
      // Never return to a Configure step whose repository selection is
      // unconfirmed.
      if (!selectedRepoConfirmed) {
        setStep("repository");
        return;
      }
      setStep("site");
    }
  }, [step, selectedRepoConfirmed]);

  const nextLabel = "Next";

  // Task 5.2: typed values are stored under the selected repository's key
  // only, so one repository's draft can neither replace nor be replaced
  // by another repository's server-confirmed pre-fill.
  const handleContentRootChange = useCallback(
    (value: string) => {
      if (selected === null) return;
      const key = repoKey(selected);
      contentRootDraftGenRef.current[key] =
        (contentRootDraftGenRef.current[key] ?? 0) + 1;
      setDraftRoots((current) => ({ ...current, [key]: value }));
    },
    [selected],
  );

  // Fetch the selected repository's saved content root setting once it is
  // needed (site or summary step), so the wizard can distinguish a
  // server-saved override from the built-in default. Guarded: connected
  // sessions only (preview mode shows the server-stamped list root as-is),
  // one in-flight read per repository, and stale responses (repository
  // switched mid-request) are ignored. A failed read only loses the
  // provenance distinction — the list's server-stamped root still drives
  // the draft and the dirty comparison. A read canceled by step or
  // repository changes is retryable: the in-flight marker is cleared on
  // teardown, so returning to the step or repository re-issues the read
  // instead of skipping it forever.
  useEffect(() => {
    if (
      selected === null ||
      (step !== "site" && step !== "summary") ||
      connection.status !== "connected"
    ) {
      return;
    }
    const key = repoKey(selected);
    if (contentRootSettings[key] !== undefined) return;
    if (settingRequestRef.current === key) return;
    settingRequestRef.current = key;
    let cancelled = false;
    void client.getContentRoot(selected.owner, selected.name).then(
      (setting) => {
        if (cancelled || settingRequestRef.current !== key) return;
        settingRequestRef.current = null;
        setContentRootSettings((current) => ({ ...current, [key]: setting }));
        setSettingLoadErrors((current) => ({ ...current, [key]: null }));
      },
      (err: unknown) => {
        if (cancelled || settingRequestRef.current !== key) return;
        settingRequestRef.current = null;
        setSettingLoadErrors((current) => ({
          ...current,
          [key]:
            err instanceof ApiError
              ? err.detail.message
              : "The server could not be reached.",
        }));
      },
    );
    return () => {
      cancelled = true;
      // The effect went away while the read was still in flight. Both
      // promise callbacks are now inert (they see `cancelled`), so the
      // marker they would have cleared stays set — and the next visit to
      // this step or repository would see it and skip the read forever.
      // Clear it here (only if this run still owns it) so returning
      // re-issues the read.
      if (settingRequestRef.current === key) {
        settingRequestRef.current = null;
      }
    };
  }, [step, selected, connection.status, client, contentRootSettings]);

  // Persist the content root draft for the selected repository. Success is
  // shown only after the server confirms (200 with the persisted value),
  // which is then adopted as both the server state and the draft — the
  // input shows exactly what the server stored — and the repository list
  // is refreshed so the picker and every screen share the new
  // server-resolved root. A failed or rejected save never writes server-
  // side, so the saved setting stays intact; the draft input is preserved
  // exactly as typed and the shared error contract is offered with a
  // retry.
  const handleSaveContentRoot = useCallback(() => {
    if (selected === null) return;
    if (connection.status !== "connected") return;
    if (!connection.session.connected) return;
    const token = connection.session.csrfToken;
    if (token === undefined) return;
    const key = repoKey(selected);
    if (saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveErrors((current) => ({ ...current, [key]: null }));
    // Capture the draft generation at the moment the save is issued. A
    // held response may adopt its server-confirmed value as the draft only
    // if the user has not typed newer text for this repository since —
    // otherwise the newer text is preserved and only the server state
    // (provenance) is updated.
    const genAtSave = contentRootDraftGenRef.current[key] ?? 0;
    void client
      .saveContentRoot(selected.owner, selected.name, contentRoot, token)
      .then(
        (setting) => {
          setContentRootSettings((current) => ({ ...current, [key]: setting }));
          // Preserve any newer text the user typed while the save was in
          // flight; adopt the server's confirmed value as the draft only
          // when the draft is unchanged since the save was issued.
          setDraftRoots((current) =>
            (contentRootDraftGenRef.current[key] ?? 0) === genAtSave
              ? { ...current, [key]: setting.contentRoot }
              : current,
          );
          setSaveErrors((current) => ({ ...current, [key]: null }));
          // Hold the reconcile effect through the list refresh below:
          // retry() sets the list status back to "loading", which would
          // otherwise briefly unconfirm the selection and pull the wizard
          // out of the step the user just saved on.
          postSaveRefreshRef.current = true;
          retry();
        },
        (err: unknown) => {
          setSaveErrors((current) => ({
            ...current,
            [key]:
              err instanceof ApiError
                ? err.detail
                : errorDetail("INTERNAL_ERROR"),
          }));
        },
      )
      .finally(() => {
        saveInFlightRef.current = false;
        setSaving(false);
      });
  }, [selected, connection, client, contentRoot, retry]);

  // Save is offered only when there is something to save: a
  // write-authorized selection on a connected session (with a usable CSRF
  // token) whose valid draft differs from the server's effective root.
  const canSaveContentRoot =
    selected !== null &&
    selected.canWrite &&
    connection.status === "connected" &&
    connection.session.connected &&
    connection.session.csrfToken !== undefined &&
    contentRootDirty &&
    contentRootCheck.ok;

  const body = (() => {
    switch (step) {
      case "connect":
        return <ConnectStep user={user} connected={isConnected} startConnect={startConnect} />;
      case "repository":
        return (
          <RepositoryStep
            selected={selected}
            selectRepository={selectRepository}
            returning={returningToDashboard}
            onSkipToDashboard={onSkipToDashboard}
          />
        );
      case "site":
        return (
          <ConfigureSiteStep
            selected={selected}
            contentRoot={contentRoot}
            imageDir={imageDir}
            contentRootHelp={contentRootHelp}
            settingLoadError={
              selected !== null
                ? settingLoadErrors[repoKey(selected)] ?? null
                : null
            }
            saveError={
              selected !== null
                ? saveErrors[repoKey(selected)] ?? null
                : null
            }
            canSave={canSaveContentRoot}
            saving={saving}
            imageDirError={imageDirError}
            setContentRoot={handleContentRootChange}
            setImageDir={setImageDir}
            onSave={handleSaveContentRoot}
          />
        );
      case "summary":
        return (
          <SummaryStep
            user={user}
            selected={selected}
            contentRoot={contentRoot}
            imageDir={imageDir}
            serverRoot={serverRoot}
            contentRootState={contentRootState}
            saveError={
              selected !== null
                ? saveErrors[repoKey(selected)] ?? null
                : null
            }
            canSave={canSaveContentRoot}
            saving={saving}
            onSave={handleSaveContentRoot}
          />
        );
    }
  })();

  return (
    <div className="onboarding" role="dialog" aria-label="Site setup">
      {onClose ? (
        <button type="button" className="onboarding-muted" onClick={onClose}>
          Cancel setup
        </button>
      ) : null}
      <div className="onboarding-panel">
        <div className="onboarding-stepper">
          <ol aria-label="Setup steps">
            {STEP_ORDER.map((id, i) => {
              const active = step === id;
              const complete = STEP_ORDER.indexOf(step) > i;
              return (
                <li
                  key={id}
                  className={`onboarding-step ${active ? "onboarding-step--current" : ""} ${
                    complete ? "onboarding-step--complete" : ""
                  }`}
                  aria-current={active ? "step" : undefined}
                >
                  <span className="onboarding-step-marker" aria-hidden>
                    {complete && !active ? <CheckIcon size={13} /> : i + 1}
                  </span>
                  <span className="onboarding-step-text">
                    <span className="onboarding-step-title">{STEP_TITLES[id]}</span>
                    <span className="onboarding-step-caption">
                      {STEP_DESCRIPTIONS[id]}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
        <section
          ref={sectionRef}
          id={sectionId}
          className={`onboarding-card onboarding-step-${stepIndex}`}
          role="region"
          aria-labelledby={headingId}
          tabIndex={-1}
        >
          <h2 id={headingId} className="onboarding-card-heading">
            {STEP_TITLES[step]}
          </h2>
          <div className="onboarding-step-body">{body}</div>
          <div className="onboarding-controls">
            <button
              type="button"
              className="onboarding-back"
              onClick={back}
              disabled={step === "connect"}
            >
              Back
            </button>
            {step === "summary" ? (
              // Task 5.3: the summary step's completion control — a guarded
              // handoff to the real Articles dashboard (no persistence is
              // claimed; see `completeSetup`).
              <button
                type="button"
                className="onboarding-next"
                onClick={completeSetup}
                disabled={!canComplete}
              >
                Open the dashboard
              </button>
            ) : (
              <button
                type="button"
                className="onboarding-next"
                onClick={next}
                disabled={!canNext}
              >
                {nextLabel}
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
