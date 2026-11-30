// @vitest-environment happy-dom
/**
 * Shared repository-context unit tests (design-gitdatnote-ui task 2.2):
 * loading / ready / error states, selection, the server-derived write
 * permission (canWrite) and its denial reasons, switching, retry,
 * permission/selection reconciliation, session loss, preview mode, and
 * deactivation clearing.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../../src/web/api";
import type { ApiClient, SessionOutcome } from "../../src/web/api";
import type { ErrorDetail, Repository } from "../../src/shared/types";
import { FIXTURE_REPOSITORIES } from "../../src/web/fixtures";
import { RepositoryArea } from "../../src/web/components/RepositoryArea";
import { RepositoryProvider, useRepository } from "../../src/web/repo-context";
import { flush, mount, rerender } from "./test-utils";

const CONNECTED: SessionOutcome = {
  connected: true,
  user: { login: "octo-tester", name: "Octo Tester" },
};

const WRITABLE: Repository = {
  owner: "octo",
  name: "notes",
  contentRoot: "src/posts",
  canRead: true,
  canWrite: true,
  private: false,
};

const READONLY: Repository = {
  owner: "octo",
  name: "docs",
  contentRoot: "docs",
  canRead: true,
  canWrite: false,
  private: true,
};

function errorDetail(
  code: string,
  message: string,
  retryable: boolean,
  status: number,
): ErrorDetail {
  return { code, message, retryable, status };
}

function makeRepoClient(
  listRepositories: () => Promise<Repository[]>,
  calls?: { count: number },
): ApiClient {
  return {
    getSession: () => Promise.resolve(CONNECTED),
    listRepositories: () => {
      if (calls) calls.count += 1;
      return listRepositories();
    },
    connectGithub: () => undefined,
    disconnectGithub: () => Promise.resolve(undefined),
  } as unknown as ApiClient;
}

function text(host: HTMLElement, testId: string): string {
  const node = host.querySelector(`[data-testid="${testId}"]`);
  return node ? node.textContent ?? "" : "";
}

function click(host: HTMLElement, testId: string): void {
  const node = host.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  if (node === null) throw new Error(`testid ${testId} not found`);
  act(() => {
    node.click();
  });
}

function Probe() {
  const value = useRepository();
  return (
    <div>
      <span data-testid="status">{value.status}</span>
      <span data-testid="canwrite">{String(value.canWrite)}</span>
      <span data-testid="denied">{value.writeDeniedReason ?? ""}</span>
      <span data-testid="selected">
        {value.selected !== null
          ? `${value.selected.owner}/${value.selected.name}`
          : ""}
      </span>
      <span data-testid="count">{String(value.repositories.length)}</span>
      <button
        type="button"
        data-testid="select-0"
        onClick={() => {
          if (value.repositories[0] !== undefined) {
            value.selectRepository(value.repositories[0]);
          }
        }}
      >
        select 0
      </button>
      <button
        type="button"
        data-testid="select-1"
        onClick={() => {
          if (value.repositories[1] !== undefined) {
            value.selectRepository(value.repositories[1]);
          }
        }}
      >
        select 1
      </button>
      <button
        type="button"
        data-testid="select-forged"
        onClick={() => {
          // A caller-supplied copy of the read-only octo/docs repository
          // with a forged canWrite: true.
          value.selectRepository({ ...READONLY, canWrite: true });
        }}
      >
        select forged
      </button>
      <button
        type="button"
        data-testid="select-unknown"
        onClick={() => {
          // A repository not present in the loaded list.
          value.selectRepository({
            owner: "ghost",
            name: "nope",
            contentRoot: "",
            canRead: true,
            canWrite: true,
            private: false,
          });
        }}
      >
        select unknown
      </button>
      <button type="button" data-testid="retry" onClick={() => value.retry()}>
        retry
      </button>
    </div>
  );
}

/**
 * Test probe that records the context value on every render, so a test can
 * inspect renders that happen before effects run (e.g. the first render
 * after the provider becomes inactive, before the reset effect clears the
 * retained state).
 */
interface RenderRecord {
  status: string;
  selected: string;
  canWrite: string;
  denied: string;
}

function RecordingProbe({ records }: { records: RenderRecord[] }) {
  const value = useRepository();
  records.push({
    status: value.status,
    selected:
      value.selected !== null
        ? `${value.selected.owner}/${value.selected.name}`
        : "",
    canWrite: String(value.canWrite),
    denied: value.writeDeniedReason ?? "",
  });
  return <Probe />;
}

function provider(
  client: ApiClient,
  active: boolean,
  preview: boolean,
  onDisconnected?: () => void,
) {
  return (
    <RepositoryProvider
      client={client}
      active={active}
      preview={preview}
      onDisconnected={onDisconnected}
    >
      <Probe />
    </RepositoryProvider>
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("repository context (task 2.2)", () => {
  it("loading state: denies writes with a reason until the list settles", async () => {
    let resolve: (repos: Repository[]) => void = () => undefined;
    const pending = new Promise<Repository[]>((r) => {
      resolve = r;
    });
    const { host, unmount } = await mount(
      provider(makeRepoClient(() => pending), true, false),
    );
    expect(text(host, "status")).toBe("loading");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe("Repositories are still loading.");

    // Settle: list ready, nothing selected.
    await act(async () => {
      resolve([WRITABLE, READONLY]);
    });
    await flush();
    expect(text(host, "status")).toBe("ready");
    expect(text(host, "count")).toBe("2");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe("No repository is selected yet.");
    unmount();
  });

  it("selecting a writable repository grants writes; read-only does not", async () => {
    const { host, unmount } = await mount(
      provider(makeRepoClient(() => Promise.resolve([WRITABLE, READONLY])), true, false),
    );
    await flush();

    click(host, "select-0");
    expect(text(host, "selected")).toBe("octo/notes");
    expect(text(host, "canwrite")).toBe("true");
    expect(text(host, "denied")).toBe("");

    // Switching to the read-only repository revokes writes with a reason.
    click(host, "select-1");
    expect(text(host, "selected")).toBe("octo/docs");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe(
      "This repository is read-only (canWrite is false).",
    );
    unmount();
  });

  it("error state: shows the error, denies writes, and retry recovers", async () => {
    let failing = true;
    const client = makeRepoClient(() =>
      failing
        ? Promise.reject(
            new ApiError(
              errorDetail(
                "GITHUB_UNAVAILABLE",
                "GitHub is temporarily unavailable.",
                true,
                502,
              ),
            ),
          )
        : Promise.resolve([WRITABLE]),
    );
    const { host, unmount } = await mount(provider(client, true, false));
    await flush();

    expect(text(host, "status")).toBe("error");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe(
      "Repositories are unavailable right now.",
    );

    failing = false;
    click(host, "retry");
    await flush();
    expect(text(host, "status")).toBe("ready");
    expect(text(host, "denied")).toBe("No repository is selected yet.");
    unmount();
  });

  it("reconciles the selection when a refresh changes permissions or removes it", async () => {
    // First list: both repos writable.
    const firstClient = makeRepoClient(() => Promise.resolve([WRITABLE, READONLY]));
    const mounted = await mount(provider(firstClient, true, false));
    await flush();
    click(mounted.host, "select-1");
    expect(text(mounted.host, "selected")).toBe("octo/docs");
    expect(text(mounted.host, "canwrite")).toBe("false"); // read-only from the start

    // Refresh: the same repository is now writable (permission changed) —
    // the selection is kept and the new permission adopted.
    await rerender(
      mounted,
      provider(
        makeRepoClient(() =>
          Promise.resolve([
            WRITABLE,
            { ...READONLY, canWrite: true },
          ]),
        ),
        true,
        false,
      ),
    );
    await flush();
    expect(text(mounted.host, "selected")).toBe("octo/docs");
    expect(text(mounted.host, "canwrite")).toBe("true");

    // Refresh: the selected repository is gone from the list — cleared.
    await rerender(
      mounted,
      provider(makeRepoClient(() => Promise.resolve([WRITABLE])), true, false),
    );
    await flush();
    expect(text(mounted.host, "selected")).toBe("");
    expect(text(mounted.host, "canwrite")).toBe("false");
    mounted.unmount();
  });

  it("a session-invalid repository response reconciles to disconnected exactly once", async () => {
    let disconnected = 0;
    const client = makeRepoClient(() =>
      Promise.reject(
        new ApiError(
          errorDetail(
            "UNAUTHORIZED",
            "Your GitHub session is no longer valid. Please sign in again.",
            false,
            401,
          ),
        ),
      ),
    );
    const { host, unmount } = await mount(
      provider(client, true, false, () => {
        disconnected += 1;
      }),
    );
    await flush();

    expect(disconnected).toBe(1);
    expect(text(host, "status")).toBe("idle");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe("You are not connected to GitHub.");
    unmount();
  });

  it("preview mode serves the labeled fixtures without any network request", async () => {
    const calls = { count: 0 };
    const client = makeRepoClient(
      () => Promise.resolve([]),
      calls,
    );
    const { host, unmount } = await mount(provider(client, true, true));
    await flush();

    expect(calls.count).toBe(0);
    expect(text(host, "status")).toBe("ready");
    expect(text(host, "count")).toBe(String(FIXTURE_REPOSITORIES.length));
    unmount();
  });

  it("preview mode denies writes even for a selected fixture with canWrite: true", async () => {
    const calls = { count: 0 };
    const client = makeRepoClient(() => Promise.resolve([]), calls);
    const { host, unmount } = await mount(provider(client, true, true));
    await flush();

    // Before selection: preview-specific denial, no live request.
    expect(calls.count).toBe(0);
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe(
      "Preview mode shows sample data; writing is not available.",
    );

    // Select the writable fixture (sample-org/sample-blog, canWrite: true):
    // the fixture selector and labeled sample display keep working, but
    // preview still denies writes.
    click(host, "select-1");
    expect(text(host, "selected")).toBe("sample-org/sample-blog");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe(
      "Preview mode shows sample data; writing is not available.",
    );
    expect(calls.count).toBe(0);
    unmount();
  });

  it("selection resolves against the loaded list: forged copies and unknown repositories are rejected", async () => {
    const { host, unmount } = await mount(
      provider(makeRepoClient(() => Promise.resolve([WRITABLE, READONLY])), true, false),
    );
    await flush();

    // A caller-supplied copy of octo/docs with a forged canWrite: true
    // must not grant permission — the loaded read-only object wins.
    click(host, "select-forged");
    expect(text(host, "selected")).toBe("octo/docs");
    expect(text(host, "canwrite")).toBe("false");
    expect(text(host, "denied")).toBe(
      "This repository is read-only (canWrite is false).",
    );

    // A repository not present in the loaded list must not become
    // selected; the previous selection stands.
    click(host, "select-unknown");
    expect(text(host, "selected")).toBe("octo/docs");
    expect(text(host, "canwrite")).toBe("false");

    // Normal selection from the loaded list still works.
    click(host, "select-0");
    expect(text(host, "selected")).toBe("octo/notes");
    expect(text(host, "canwrite")).toBe("true");
    unmount();
  });

  it("selection attempts from the retained list during loading are a no-op", async () => {
    const mounted = await mount(
      provider(makeRepoClient(() => Promise.resolve([WRITABLE, READONLY])), true, false),
    );
    await flush();
    click(mounted.host, "select-0");
    expect(text(mounted.host, "selected")).toBe("octo/notes");
    expect(text(mounted.host, "canwrite")).toBe("true");

    // Start a refresh: the list is retained while status is loading.
    const pending = new Promise<Repository[]>(() => undefined);
    await rerender(
      mounted,
      provider(makeRepoClient(() => pending), true, false),
    );
    await flush();
    expect(text(mounted.host, "status")).toBe("loading");
    expect(text(mounted.host, "count")).toBe("2"); // retained list

    // A retained entry is not selectable while loading.
    click(mounted.host, "select-1");
    expect(text(mounted.host, "selected")).toBe("octo/notes");
    expect(text(mounted.host, "canwrite")).toBe("false");
    expect(text(mounted.host, "denied")).toBe("Repositories are still loading.");
    mounted.unmount();
  });

  it("selection attempts from the retained list during error are a no-op", async () => {
    const mounted = await mount(
      provider(makeRepoClient(() => Promise.resolve([WRITABLE, READONLY])), true, false),
    );
    await flush();
    click(mounted.host, "select-0");
    expect(text(mounted.host, "canwrite")).toBe("true");

    // A refresh that fails: the error state retains the loaded list.
    const failingClient = makeRepoClient(() =>
      Promise.reject(
        new ApiError(
          errorDetail(
            "GITHUB_UNAVAILABLE",
            "GitHub is temporarily unavailable.",
            true,
            502,
          ),
        ),
      ),
    );
    await rerender(mounted, provider(failingClient, true, false));
    await flush();
    expect(text(mounted.host, "status")).toBe("error");
    expect(text(mounted.host, "count")).toBe("2"); // retained list

    // A retained entry is not selectable during the error.
    click(mounted.host, "select-1");
    expect(text(mounted.host, "selected")).toBe("octo/notes");
    expect(text(mounted.host, "canwrite")).toBe("false");
    expect(text(mounted.host, "denied")).toBe(
      "Repositories are unavailable right now.",
    );
    mounted.unmount();
  });

  it("permission is false as soon as the provider renders inactive, before the reset effect clears prior state", async () => {
    const records: RenderRecord[] = [];
    const client = makeRepoClient(() => Promise.resolve([WRITABLE]));
    const mounted = await mount(
      <RepositoryProvider client={client} active preview={false}>
        <RecordingProbe records={records} />
      </RepositoryProvider>,
    );
    await flush();
    click(mounted.host, "select-0");
    expect(text(mounted.host, "canwrite")).toBe("true");
    const mark = records.length;

    // Render the provider inactive. The first render after this happens
    // before the reset effect clears the retained state.
    await rerender(
      mounted,
      <RepositoryProvider client={client} active={false} preview={false}>
        <RecordingProbe records={records} />
      </RepositoryProvider>,
    );
    await flush();

    const afterInactive = records.slice(mark);
    expect(afterInactive.length).toBeGreaterThan(0);
    // No post-inactive render grants write permission.
    for (const record of afterInactive) {
      expect(record.canWrite).toBe("false");
    }
    // The pre-reset render — retained ready state with the writable
    // selection still in place — already carries a textual denial reason.
    const preReset = afterInactive.find(
      (record) =>
        record.status === "ready" && record.selected === "octo/notes",
    );
    expect(preReset).toBeDefined();
    expect(preReset?.denied).toBe("You are not connected to GitHub.");
    mounted.unmount();
  });

  it("renders the sidebar and drawer selectors inside the .repo-area styling hook", async () => {
    const mounted = await mount(
      <RepositoryProvider
        client={makeRepoClient(() => Promise.resolve([WRITABLE]))}
        active
        preview={false}
      >
        <RepositoryArea variant="sidebar" />
        <RepositoryArea variant="drawer" />
      </RepositoryProvider>,
    );
    await flush();

    expect(
      mounted.host.querySelector(".repo-area select#repository-select-sidebar"),
    ).not.toBeNull();
    expect(
      mounted.host.querySelector(".repo-area select#repository-select-drawer"),
    ).not.toBeNull();
    expect(mounted.host.querySelector(".repo-area label")).not.toBeNull();
    mounted.unmount();
  });

  it("deactivating clears the list, selection, and permission state", async () => {
    const mounted = await mount(
      provider(makeRepoClient(() => Promise.resolve([WRITABLE])), true, false),
    );
    await flush();
    click(mounted.host, "select-0");
    expect(text(mounted.host, "canwrite")).toBe("true");

    await rerender(
      mounted,
      provider(makeRepoClient(() => Promise.resolve([WRITABLE])), false, false),
    );
    await flush();
    expect(text(mounted.host, "status")).toBe("idle");
    expect(text(mounted.host, "selected")).toBe("");
    expect(text(mounted.host, "canwrite")).toBe("false");
    mounted.unmount();
  });
});
