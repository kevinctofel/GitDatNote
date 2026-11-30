import type { NavScreen } from "../types";
import { SelectedRepositoryLabel } from "./RepositoryArea";

export type PlaceholderScreenId = Exclude<NavScreen, "help">;

const PLACEHOLDER_COPY: Record<PlaceholderScreenId, { title: string; body: string }> = {
  articles: {
    title: "Articles",
    body: "Article browsing arrives in a later phase of GitDatNote 2.0. No articles are listed here yet, and nothing on this screen is editable or publishable.",
  },
  drafts: {
    title: "Drafts",
    body: "Draft review arrives in a later phase of GitDatNote 2.0. No drafts are listed here yet.",
  },
  published: {
    title: "Published",
    body: "Published article browsing arrives in a later phase of GitDatNote 2.0. No published articles are listed here yet.",
  },
  sites: {
    title: "Sites",
    body: "Site management arrives in a later phase of GitDatNote 2.0. No site details are shown here yet.",
  },
};

/**
 * Honest placeholder for a shell screen whose content has not been
 * implemented yet (design task 2.1). It shows no fabricated counts and
 * never implies that editing or publishing is available.
 */
export function PlaceholderScreen({
  screen,
  connected,
  onConnect,
}: {
  screen: PlaceholderScreenId;
  connected: boolean;
  onConnect?: () => void;
}) {
  const copy = PLACEHOLDER_COPY[screen];
  return (
    <section className="screen" aria-labelledby={`screen-${screen}-heading`}>
      <div className="screen-header">
        <h1 id={`screen-${screen}-heading`}>{copy.title}</h1>
        <SelectedRepositoryLabel />
      </div>
      <p className="screen-body">{copy.body}</p>
      {connected ? null : (
        <p className="screen-connect">
          You are not signed in yet.
          {onConnect ? <button type="button" onClick={onConnect}>Connect GitHub</button> : null}
        </p>
      )}
    </section>
  );
}

/** Help screen: links to the existing README/setup documentation. */
export function HelpScreen() {
  return (
    <section className="screen" aria-labelledby="screen-help-heading">
      <div className="screen-header">
        <h1 id="screen-help-heading">Help</h1>
        <SelectedRepositoryLabel />
      </div>
      <p className="screen-body">Setup and usage documentation for GitDatNote.</p>
      <ul className="help-links">
        <li>
          <a
            href="https://github.com/kevinctofel/GitDatNote"
            target="_blank"
            rel="noreferrer"
          >
            GitDatNote README (GitHub)
          </a>
        </li>
        <li>
          <a
            href="https://github.com/kevinctofel/GitDatNote/blob/main/README-START-HERE.md"
            target="_blank"
            rel="noreferrer"
          >
            Getting started (README-START-HERE)
          </a>
        </li>
      </ul>
    </section>
  );
}
