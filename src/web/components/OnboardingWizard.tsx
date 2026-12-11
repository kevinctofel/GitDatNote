import { useCallback, useEffect, useRef, useState } from "react";
import type { ConnectionState, SessionUser } from "../types";
import type { ApiClient } from "../api";
import { useRepository } from "../repo-context";
import type { Repository } from "../../shared/types";
import { validateContentPath } from "../../shared/validate";
import { setOnboardingIntent } from "../onboarding-intent";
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
 * list and selection model (RepositoryProvider). Step 3 uses the shared path
 * validation rules and labels its settings as PROPOSED (no persistence
 * endpoint exists yet). Step 4 distinguishes proposed settings from the
 * repository's active server configuration and has no completion/save control
 * (that is Task 5.3).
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
                  This repository already has a content root of{" "}
                  <code>{selected.contentRoot}</code> confirmed on the server.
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
  imageDirError,
  setContentRoot,
  setImageDir,
}: {
  selected: Repository | null;
  contentRoot: string;
  imageDir: string;
  contentRootHelp: string;
  imageDirError: string | null;
  setContentRoot: (value: string) => void;
  setImageDir: (value: string) => void;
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
        These settings are <strong>proposed</strong> configuration. No
        persistence endpoint exists yet, so the server&apos;s active content root is
        unchanged until backend support lands.
      </p>
    </div>
  );
}

function SummaryStep({
  user,
  selected,
  contentRoot,
  imageDir,
}: {
  user: SessionUser;
  selected: Repository | null;
  contentRoot: string;
  imageDir: string;
}) {
  const account = user.name ? `${user.name} (@${user.login})` : `@${user.login}`;
  return (
    <>
      <p className="onboarding-summary-account">
        <strong>Connected as</strong> {account}
      </p>
      <h3 className="onboarding-summary-heading">Proposed configuration</h3>
      <dl className="onboarding-summary">
        <dt>Repository</dt>
        <dd>{selected ? repoKey(selected) : "—"}</dd>
        <dt>Content root (proposed)</dt>
        <dd>{contentRoot || "—"}</dd>
        <dt>Image directory (proposed)</dt>
        <dd>{imageDir || "—"}</dd>
      </dl>
      {selected ? (
        <p className="onboarding-active-root">
          The repository&apos;s active content root on the server is{" "}
          <code>{selected.contentRoot}</code> — the proposed settings have not
          been applied.
        </p>
      ) : null}
      <ReadOnlyNote selected={selected} />
      <p className="onboarding-proposed-note">
        These settings are <strong>proposed</strong> and have not been
        persisted. Handoff to the dashboard is deferred to Task 5.3; its
        placeholder mode works without a persistence endpoint.
      </p>
    </>
  );
}

export function OnboardingWizard({
  client,
  connection,
  onClose,
  onSkipToDashboard,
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
}) {
  // `client` is accepted for parity with the app shell; the wizard reads
  // repository state from the surrounding RepositoryProvider.
  void client;
  const session = connection.status === "connected" ? connection.session : null;
  const user: SessionUser =
    session && session.connected ? session.user : { login: "unauthenticated" };
  const { selected, selectRepository, repositories } = useRepository();
  const [step, setStep] = useState<OnboardingStepId>("connect");
  // Task 5.2 (returning users / previously configured sites): the proposed
  // content root is keyed by repository identity (owner/name). The user's
  // edit of one repository's root is never presented as another
  // repository's configuration: choosing a different repository proposes
  // that repository's authoritative (server-confirmed) root, and returning
  // restores the earlier draft.
  const [draftRoots, setDraftRoots] = useState<Record<string, string>>({});
  const [imageDir, setImageDir] = useState("Images/");
  const sectionRef = useRef<HTMLElement>(null);

  const isConnected = connection.status === "connected";
  // The selected repository must still be present in the authoritative list;
  // if the provider's reconciliation clears it (the list refreshed and the
  // selection is gone), the wizard must not allow Configure/summary
  // progression.
  const selectedRepoAvailable =
    selected !== null &&
    repositories.some((repo) => repoKey(repo) === repoKey(selected));

  // Task 5.2: the proposed content root for the current selection — the
  // user's draft for this repository when one exists, otherwise the
  // repository's server-confirmed root (the returning-user /
  // previously-configured-site pre-fill). A draft stored under one
  // repository's key can never surface under another's.
  const contentRoot =
    selected === null ? "" : draftRoots[repoKey(selected)] ?? selected.contentRoot;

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
    selected !== null &&
    selectedRepoAvailable &&
    selected.canRead &&
    selected.contentRoot !== "";

  // Shared path validation for the proposed site configuration (design §A-02
  // rules: no absolute paths, no traversal escapes, no null bytes).
  const contentRootCheck = validateContentPath("", contentRoot, "directory");
  const imageDirCheck = validateContentPath("", imageDir, "directory");
  const contentRootHelp =
    contentRoot === ""
      ? "Enter the folder that holds your Markdown files."
      : contentRootCheck.ok
        ? contentRoot === (selected?.contentRoot ?? "")
          ? "This is the repository's current content root on the server."
          : "A path relative to the repository root."
        : contentRootCheck.error.message;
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


  useEffect(() => {
    if (
      isConnected &&
      !selectedRepoAvailable &&
      (step === "site" || step === "summary")
    ) {
      setStep("repository");
    }
  }, [isConnected, selectedRepoAvailable, step]);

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
    if (step === "repository") return selectedRepoAvailable;
    if (step === "site") {
      return selectedRepoAvailable && contentRoot !== "" && contentRootCheck.ok && imageDirCheck.ok;
    }
    return false;
  })();

  const next = useCallback(() => {
    if (step === "connect" && isConnected) setStep("repository");
    else if (step === "repository") {
      if (!selectedRepoAvailable) return;
      setStep("site");
    } else if (step === "site") {
      // An unavailable/cleared repository cannot advance to the summary.
      if (!selectedRepoAvailable) {
        setStep("repository");
        return;
      }
      setStep("summary");
    }
  }, [step, isConnected, selectedRepoAvailable]);

  const back = useCallback(() => {
    if (step === "repository") setStep("connect");
    else if (step === "site") setStep("repository");
    else if (step === "summary") {
      // Never return to a Configure step whose repository selection is gone.
      if (!selectedRepoAvailable) {
        setStep("repository");
        return;
      }
      setStep("site");
    }
  }, [step, selectedRepoAvailable]);

  const nextLabel = "Next";

  // Task 5.2: typed values are stored under the selected repository's key
  // only, so one repository's draft can neither replace nor be replaced
  // by another repository's server-confirmed pre-fill.
  const handleContentRootChange = useCallback(
    (value: string) => {
      if (selected === null) return;
      const key = repoKey(selected);
      setDraftRoots((current) => ({ ...current, [key]: value }));
    },
    [selected],
  );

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
            imageDirError={imageDirError}
            setContentRoot={handleContentRootChange}
            setImageDir={setImageDir}
          />
        );
      case "summary":
        return (
          <SummaryStep
            user={user}
            selected={selected}
            contentRoot={contentRoot}
            imageDir={imageDir}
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
            <button
              type="button"
              className="onboarding-next"
              onClick={next}
              disabled={!canNext}
            >
              {nextLabel}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
