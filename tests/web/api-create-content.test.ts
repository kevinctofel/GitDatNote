import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../../src/web/api";
import type { ContentResult, ErrorDetail } from "../../src/shared/types";

/**
 * API tests for `ApiClient.createContent` (task 3.3).
 *
 * Verifies the exact HTTP contract against the local content API: the
 * exact POST path, the request body shape, and the session-specific
 * X-CSRF-Token header — and that the token is never placed in the URL or
 * the body. Every failure maps to the shared ErrorDetail contract (e.g.
 * 409 FILE_EXISTS). These tests use an injected fetch fake only: no
 * credentialed GitHub calls.
 */

/** Server-issued CSRF token shape: 32 random bytes, hex-encoded (64 chars). */
const CSRF_TOKEN = "ab".repeat(32);

interface CapturedRequest {
  url: string;
  init?: RequestInit;
}

function fakeFetch(respond: (captured: CapturedRequest) => Response | Promise<Response>): {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  captured: CapturedRequest[];
} {
  const captured: CapturedRequest[] = [];
  const fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = async (
    input,
    init,
  ) => {
    const entry: CapturedRequest = { url: input, init };
    captured.push(entry);
    return respond(entry);
  };
  return { fetchImpl, captured };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const FILE_EXISTS: ErrorDetail = {
  code: "FILE_EXISTS",
  message: "A file already exists at this path.",
  retryable: false,
  status: 409,
};

describe("ApiClient.createContent (task 3.3)", () => {
  it("POSTs the exact payload to the exact path with the X-CSRF-Token header only", async () => {
    const { fetchImpl, captured } = fakeFetch(() =>
      jsonResponse(201, { path: "2026/hello-world.md", sha: "sha-abc" }),
    );
    const client = new ApiClient(fetchImpl);

    const content = "---\ntitle: Hello World\n---\n\n# Hello World\n";
    const result = await client.createContent(
      "octo",
      "blog",
      "2026/hello-world.md",
      content,
      CSRF_TOKEN,
      'Create draft "Hello World"',
    );

    expect(result).toEqual({ path: "2026/hello-world.md", sha: "sha-abc" });
    expect(captured.length).toBe(1);
    const { url, init } = captured[0];

    // Exact path; the token never appears in the URL.
    expect(url).toBe("/api/repos/octo/blog/content");
    expect(url).not.toContain(CSRF_TOKEN);

    // Exact method and headers.
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-CSRF-Token"]).toBe(CSRF_TOKEN);
    expect(headers["Content-Type"]).toBe("application/json");

    // Exact body shape: path, content, message, and the stale-write guard
    // token (the content-root revision the client observed; 0 for the
    // built-in default) — and the token never in the body.
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      path: "2026/hello-world.md",
      content,
      message: 'Create draft "Hello World"',
      contentRootRevision: 0,
    });
    expect(JSON.stringify(body)).not.toContain(CSRF_TOKEN);
  });

  it("omits the message from the body when no message is provided", async () => {
    const { fetchImpl, captured } = fakeFetch(() =>
      jsonResponse(201, { path: "a.md", sha: "s1" }),
    );
    const client = new ApiClient(fetchImpl);

    await client.createContent("octo", "blog", "a.md", "x", CSRF_TOKEN);

    const body = JSON.parse(String(captured[0].init?.body));
    expect(body).toEqual({ path: "a.md", content: "x", contentRootRevision: 0 });
    expect(body).not.toHaveProperty("message");
  });

  it("forwards an observed content-root revision in the write body", async () => {
    const { fetchImpl, captured } = fakeFetch(() =>
      jsonResponse(201, { path: "a.md", sha: "s1" }),
    );
    const client = new ApiClient(fetchImpl);

    await client.createContent("octo", "blog", "a.md", "x", CSRF_TOKEN, undefined, 2);

    const body = JSON.parse(String(captured[0].init?.body));
    expect(body).toEqual({ path: "a.md", content: "x", contentRootRevision: 2 });
    expect(body).not.toHaveProperty("message");
  });

  it("rejects before any network request when the token is missing or malformed", async () => {
    const { fetchImpl, captured } = fakeFetch(() =>
      jsonResponse(201, { path: "a.md", sha: "s1" }),
    );
    const client = new ApiClient(fetchImpl);

    await expect(
      client.createContent("octo", "blog", "a.md", "x", ""),
    ).rejects.toMatchObject({
      name: "ApiError",
      detail: expect.objectContaining({ code: "CSRF_INVALID" }),
    });
    await expect(
      client.createContent("octo", "blog", "a.md", "x", "not-a-token"),
    ).rejects.toMatchObject({
      name: "ApiError",
      detail: expect.objectContaining({ code: "CSRF_INVALID" }),
    });
    // No request was ever issued.
    expect(captured.length).toBe(0);
  });

  it("maps a 409 FILE_EXISTS response onto the shared error contract", async () => {
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(409, FILE_EXISTS),
    );
    const client = new ApiClient(fetchImpl);

    const err = await client
      .createContent("octo", "blog", "a.md", "x", CSRF_TOKEN)
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).detail).toEqual(FILE_EXISTS);
  });

  it("maps other failure statuses onto safe ErrorDetail envelopes", async () => {
    const detail: ErrorDetail = {
      code: "REPO_NOT_ALLOWED",
      message: "You do not have permission to write to this repository.",
      retryable: false,
      status: 403,
    };
    const { fetchImpl } = fakeFetch(() => jsonResponse(403, detail));
    const client = new ApiClient(fetchImpl);

    const err = await client
      .createContent("octo", "blog", "a.md", "x", CSRF_TOKEN)
      .catch((error: unknown) => error);
    expect((err as ApiError).detail).toEqual(detail);
  });
});

describe("ApiClient.readContent blob SHA (task 3.3 edit flow)", () => {
  it("returns the server blob SHA for file content", async () => {
    const result: ContentResult = {
      type: "file",
      path: "alpha.md",
      content: "---\ntitle: Alpha\n---\n\n# Alpha\n",
      sha: "sha-alpha-blob",
      size: 32,
    };
    const { fetchImpl } = fakeFetch(() => jsonResponse(200, result));
    const client = new ApiClient(fetchImpl);

    const got = await client.readContent("octo", "blog", "alpha.md");
    expect(got).toEqual(result);
    expect(got.type).toBe("file");
    if (got.type === "file") {
      expect(got.sha).toBe("sha-alpha-blob");
    }
  });
});
