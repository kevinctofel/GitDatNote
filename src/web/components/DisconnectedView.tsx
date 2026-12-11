import type { ApiClient } from "../api";

interface DisconnectedViewProps {
  client: ApiClient;
  onOpenSetup?: () => void;
}

/**
 * GitHub-not-connected state. Offers the clearly-labeled "Connect GitHub"
 * action.
 *
 * A click performs exactly ONE top-level navigation to
 * `/api/auth/github/start` — no fetch probe. Every failure mode is owned by
 * the server, which answers with a safe, labeled error page or redirects
 * the browser to `/error?reason=<safe-code>`; the app renders that path
 * with fixed, safe copy (see `ErrorView`), never raw query values.
 */
export function DisconnectedView({ client, onOpenSetup }: DisconnectedViewProps) {
  function handleConnect(): void {
    client.connectGithub();
  }

  return (
    <section aria-labelledby="disconnected-heading" className="view">
      <h1 id="disconnected-heading">Not connected to GitHub</h1>
      <p>
        GitDatNote reads and writes your notes through GitHub. You are not
        signed in yet.
      </p>
      <p>
        Connecting lets you approve GitDatNote&apos;s access to the
        repositories you permit — no personal access tokens to create or
        paste. You can disconnect at any time.
      </p>
      <button type="button" onClick={handleConnect}>
        Connect GitHub
      </button>
      {/* Task 5.1: reach the four-step site setup from the disconnected state
          (Connect GitHub above remains the primary action). */}
      {onOpenSetup && (
        <p className="connect-setup-hint">
          <button type="button" onClick={onOpenSetup}>
            Set up your site
          </button>
        </p>
      )}
    </section>
  );
}
