import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Article preview repository images E2E (design-gitdatnote-ui task 4.2,
 * repository-image scenario) against the real Vite dev server with the
 * backend routes answered by deterministic local fixtures — no GitHub
 * login, no live SecondBrain repository:
 *
 * - a relative Markdown image reference is resolved against the ACTUAL
 *   article directory (a non-empty content root) and rewrites to the
 *   authenticated image route; the real browser decodes the served pixels
 *   (verified by drawing the image onto a canvas and reading the pixel);
 * - switching repositories closes the open editor and the re-opened
 *   preview resolves the same relative reference against the NEW
 *   repository — the loaded pixels come from the new repository's route,
 *   and no image request is ever made against the old repository again;
 * - a repository whose image read is denied (REPO_NOT_ALLOWED) loads no
 *   pixels: the image element fails and nothing is rendered;
 * - unsafe references (traversal that escapes the repository root,
 *   absolute paths, unsupported formats) are REJECTED: their `<img>`
 *   elements are removed from the preview BEFORE insertion (no src, no
 *   element, no request), so they cannot load an image from the wrong
 *   location;
 * - a raw-HTML `srcset` attribute on an authored <img> is stripped by
 *   the sanitizer before insertion, so the browser never makes a
 *   secondary image request for it; the img's safe repository `src`
 *   still resolves through the image route;
 * - an allowed external `http(s)` image keeps its authored URL: the
 *   browser makes a request for it (intercepted by a local Playwright
 *   mock — no live external contact) and the served pixels load; it is
 *   never rewritten to the image route nor dropped;
 * - safe repository references make no preliminary request to their
 *   authored SPA-relative URL (recorded across every request the page
 *   makes), while rejected references make no request of any kind;
 * - task 6.3: an existing article renders a repository-relative and an
 *   absolute http(s) image together in the sanitized preview, while
 *   script-scheme (`javascript:`), local-file (`file:`), and `data:`
 *   sources are stripped before insertion and never requested.
 */

const OWNER = "octo";
const BLOG = "blog";
const JOURNAL = "journal";

/** Deterministic 1×1 PNG pixels (magic 89 50 4E 47 0D 0A 1A 0A). */
const RED_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC";
const BLUE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC";
const GREEN_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";

const PHOTO_MD = `---
title: "Photo Article"
date: 2026-04-01
---
# Photo

A post about photos.

![safe](Images/photo.png)
`;

const UNSAFE_MD = `---
title: "Unsafe Images"
date: 2026-04-02
---
# Unsafe

![safe](Images/photo.png)

![traverse](../../secret.png)

![abs](/abs.png)

![unsup](notes.txt)

<img src="Images/vec.png" srcset="https://img.example/l.png 1x" alt="vec">
`;

const EXT_MD = `---
title: "External Image"
date: 2026-04-04
---
# External

An external http(s) image reference.

![external](https://ext.example/external.png)
`;

/**
 * Task 6.3: an EXISTING article mixing every image source class the
 * preview must handle — a repository-relative reference and an absolute
 * http(s) reference (both must render in the same sanitized preview),
 * plus disallowed script-scheme, local-file, and data sources (which
 * must be stripped before insertion and never requested).
 */
const MIXED_MD = `---
title: "Mixed Image Sources"
date: 2026-06-01
---
# Mixed

Both supported sources render in the same sanitized preview.

![safe](Images/photo.png)

![external](https://ext.example/external.png)

Disallowed sources are stripped before insertion.

![script](javascript:alert(1))

![local](file:///etc/passwd)

![data](data:image/png;base64,iVBORw0KGgo=)
`;

/**
 * Excluded-media vector for the preview request boundary (task 4.2 review
 * fix). DOMPurify's default tag profile permits media elements, and the
 * image finalizer governs only <img> URLs — so raw-HTML media with
 * src-like attributes pointed at a canary host would make the browser
 * fetch them the moment the sanitized HTML is inserted into the live DOM.
 * The explicit tag allowlist must strip them before insertion, and the
 * request trace below proves the browser never contacts the canary host.
 */
const MEDIA_MD = `---
title: "Media Boundary"
date: 2026-04-05
---
# Media

An article with excluded media and approved images.

<video src="https://media.example/clip.mp4" controls></video>
<audio src="https://media.example/track.mp3" controls></audio>
<p><source src="https://media.example/alt.webm" type="video/webm"></source></p>

![safe](Images/photo.png)
![external](https://ext.example/external.png)
`;

/**
 * Input request vector for the preview request boundary (task 4.2 review).
 * `src` is allowlisted (for `<img>`), and DOMPurify does not validate
 * attributes per tag, so a raw-HTML `<input type="image" src="...">`
 * survives sanitization and becomes an ACTIVE IMAGE CONTROL in the live
 * DOM: the browser fetches its src on insertion, a request the image
 * finalizer never governs. The GFM task-list line renders marked's own
 * inert `<input type="checkbox" disabled>` — the checkbox form the
 * preview must keep.
 */
const INPUT_MD = `---
title: "Input Boundary"
date: 2026-04-06
---
# Input

An article with an image input vector and approved images.

<input type="image" src="https://inputcanary.example/pixel.png">

- [ ] task-list item

![safe](Images/photo.png)
![external](https://ext.example/external.png)
`;

/**
 * Raw-HTML image vectors for the finalizer bypasses (task 4.2 review fix),
 * run through the full marked -> DOMPurify -> finalizePreviewImages pipeline
 * into the live DOM:
 *
 * 1. a `data-src` sibling before the real `src` with an external value:
 *    the old first-`src`-regex finalizer matched the sibling and rewrote
 *    nothing, so the real SPA-relative src reached the live DOM;
 * 2. a `data-src` sibling with a rejected value: the old finalizer dropped
 *    the whole tag even though the real src was safe;
 * 3. a rejected real `src` with a `data-src` sibling: the tag must be
 *    dropped wholesale (no request for the rejected target);
 * 4. a `>` inside a quoted attribute value: the tag must not be cut at the
 *    in-value `>` and the safe src after it must still be rewritten.
 */
const VECTOR_MD = `---
title: "Sanitizer Vectors"
date: 2026-04-03
---
# Vectors

<p><img data-src="https://probe.example/track.png" src="Images/photo.png" alt="probe"></p>
<p><img data-src="data:text/html,evil" src="Images/keep.png" alt="keep"></p>
<p><img data-src="https://probe.example/track2.png" src="../../secret.png" alt="leak"></p>
<p><img data-note="x > y" src="Images/quoted.png" alt="quoted"></p>
`;

type ImageRepoFixture = {
  name: string;
  contentRoot: string;
  /** Content-root-relative article paths -> markdown bodies. */
  files: Record<string, string>;
  /** Repository-root-relative image paths -> base64 bytes. */
  images: Record<string, string>;
  /** When true, the image route answers 403 REPO_NOT_ALLOWED. */
  denyImages?: boolean;
};

function imageRoutePath(url: string): string {
  return new URL(url, "http://localhost").searchParams.get("path") ?? "";
}

/** Record every image-route request this page makes (URLs, in order). */
function trackImageRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/content/image")) seen.push(req.url());
  });
  return seen;
}

/** Record EVERY request the page makes (all resource types, in order). */
function trackAllRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (req) => {
    seen.push(req.url());
  });
  return seen;
}

/** Record the HTTP statuses of image-route responses. */
function trackImageResponseStatuses(page: Page): number[] {
  const seen: number[] = [];
  page.on("response", (res) => {
    if (res.url().includes("/content/image")) seen.push(res.status());
  });
  return seen;
}

/**
 * Answer the backend routes with deterministic fixtures for a connected
 * session. Paths in the content route are content-root-relative (the
 * server joins the content root); the image route takes repository-root-
 * relative paths — exactly the two different roots the task distinguishes.
 */
async function routeFixtures(page: Page, repos: ImageRepoFixture[]): Promise<void> {
  await page.route(/\/api\/session$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        connected: true,
        user: { login: OWNER, name: "Octo Tester" },
        csrfToken: "fixture-token",
      }),
    }),
  );
  await page.route(/\/api\/repositories$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        repos.map((r) => ({
          owner: OWNER,
          name: r.name,
          contentRoot: r.contentRoot,
          canRead: true,
          canWrite: true,
          private: false,
        })),
      ),
    }),
  );
  for (const repo of repos) {
    await page.route(
      new RegExp(`/api/repos/${OWNER}/${repo.name}/content\\?path=`),
      (route) => {
        const path =
          new URL(route.request().url()).searchParams.get("path") ?? "";
        if (path === "") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              type: "directory",
              path: "",
              children: Object.keys(repo.files).map((name) => ({
                name,
                type: "file",
                sha: "sha-x",
                size: repo.files[name].length,
              })),
            }),
          });
        }
        const content = repo.files[path];
        if (content === undefined) {
          return route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({
              code: "FILE_NOT_FOUND",
              message: "File not found.",
              retryable: false,
              status: 404,
            }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            type: "file",
            path,
            content,
            sha: "sha-x",
            size: content.length,
          }),
        });
      },
    );
    await page.route(
      new RegExp(`/api/repos/${OWNER}/${repo.name}/content/image`),
      (route) => {
        const path = imageRoutePath(route.request().url());
        if (repo.denyImages) {
          return route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({
              code: "REPO_NOT_ALLOWED",
              message: "Read access to this repository is not allowed.",
              retryable: false,
              status: 403,
            }),
          });
        }
        const b64 = repo.images[path];
        if (b64 === undefined) {
          return route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({
              code: "FILE_NOT_FOUND",
              message: "File not found.",
              retryable: false,
              status: 404,
            }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: Buffer.from(b64, "base64"),
        });
      },
    );
  }
}

async function openEditorFor(
  page: Page,
  repoName: string,
  title: string,
): Promise<Locator> {
  await page.goto("/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await page.locator(".shell-sidebar button", { hasText: "Articles" }).click();
  await expect(page.locator("main h1")).toHaveText("Articles");
  await page
    .locator("select#repository-select-sidebar")
    .selectOption(`${OWNER}/${repoName}`);
  // Real rows commit together; a title only exists once the list settled.
  await expect(page.locator(".article-title").first()).toBeVisible();
  const row = page.locator(".article-row", { hasText: title });
  await expect(row).toBeVisible();
  await row.locator(".article-menu-toggle").click();
  const menu = page.locator(".article-menu");
  await expect(menu).toBeVisible();
  await menu.locator(".article-menu-item").first().click();
  const editor = page.locator(".article-editor");
  await expect(editor).toBeVisible();
  return editor;
}

async function switchToPreview(editor: Locator): Promise<Locator> {
  await editor.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = editor.locator(".article-editor-preview");
  await expect(preview).toBeVisible();
  return preview;
}

type ImgState = {
  src: string | null;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
};

function readImgState(img: Locator): Promise<ImgState> {
  return img.evaluate((el) => ({
    src: el instanceof HTMLImageElement ? el.currentSrc || el.src : el.getAttribute("src"),
    complete: el instanceof HTMLImageElement ? el.complete : false,
    naturalWidth: el instanceof HTMLImageElement ? el.naturalWidth : 0,
    naturalHeight: el instanceof HTMLImageElement ? el.naturalHeight : 0,
  }));
}

async function waitForLoaded(img: Locator): Promise<void> {
  await expect
    .poll(async () => (await readImgState(img)).complete)
    .toBe(true);
}

/**
 * Poll until the image has decoded real pixels (`naturalWidth > 0`).
 * Used for cross-origin images, where a canvas readback would hit canvas
 * tainting (the mock serves a different origin than the page).
 */
async function waitForDecoded(img: Locator): Promise<void> {
  await expect
    .poll(async () => (await readImgState(img)).naturalWidth)
    .toBeGreaterThan(0);
}

/** Draw the element onto a 1×1 canvas and read back the decoded pixel. */
async function readPixel(img: Locator): Promise<[number, number, number]> {
  const pixel = await img.evaluate((el) => {
    const img = el as HTMLImageElement;
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]] as [number, number, number];
  });
  expect(pixel, "image must be drawable (decoded pixels)").not.toBeNull();
  return pixel as [number, number, number];
}

test.describe("article preview repository images (task 4.2)", () => {
  test("a relative image resolves against the article directory and loads pixels from the image route", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "photo.md": PHOTO_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Photo Article");
    const preview = await switchToPreview(editor);
    const img = preview.locator("img").first();
    await expect(img).toBeVisible();

    // Rewritten to the authenticated image route, resolved against the
    // ACTUAL article directory (content root `content`, not the page origin):
    // `Images/photo.png` relative to `content/photo.md` -> `content/Images/photo.png`.
    await expect(img).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );

    // The real browser fetched and decoded the bytes the route served.
    await waitForLoaded(img);
    const state = await readImgState(img);
    expect(state.naturalWidth).toBe(1);
    expect(state.naturalHeight).toBe(1);
    expect(await readPixel(img)).toEqual([255, 0, 0]);

    // Exactly one image-route request, and it asked for the canonical
    // repository-relative path.
    expect(requests).toHaveLength(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");

    // The live DOM only ever held the route URL: no preliminary request was
    // made to the AUTHORED SPA-relative URL. A regression that assigned
    // raw/unsanitized HTML (or mutated src after insertion) would have
    // resolved `Images/photo.png` against the page origin and shown up here.
    const authored = allRequests.filter((url) => url.includes("Images/photo.png"));
    expect(authored, "no request may carry the authored SPA-relative URL").toEqual([]);
  });

  test("switching repositories re-resolves the image against the new repository; the old repository's image is never loaded", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "photo.md": PHOTO_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
      {
        name: JOURNAL,
        contentRoot: "content",
        files: { "photo.md": PHOTO_MD },
        images: { "content/Images/photo.png": BLUE_PNG_B64 },
      },
    ]);

    // Open the editor in blog and load the image from the blog route.
    const blogEditor = await openEditorFor(page, BLOG, "Photo Article");
    const blogPreview = await switchToPreview(blogEditor);
    const blogImg = blogPreview.locator("img").first();
    await waitForLoaded(blogImg);
    expect(await readPixel(blogImg)).toEqual([255, 0, 0]);
    const blogRequests = requests.length;
    expect(blogRequests).toBe(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");

    // Switch repositories: the open editor is discarded and the new
    // repository's list loads.
    await page
      .locator("select#repository-select-sidebar")
      .selectOption(`${OWNER}/${JOURNAL}`);
    await expect(page.locator(".article-editor")).toHaveCount(0);
    await expect(page.locator(".article-title").first()).toBeVisible();
    // Leaving the repository made no further image request against blog.
    expect(requests.length).toBe(blogRequests);

    // Re-open the editor in the NEW repository: the same relative reference
    // now resolves against the journal's directory and loads from the
    // journal's route — proven by different decoded pixels (blue, not red).
    const journalEditor = await openEditorFor(page, JOURNAL, "Photo Article");
    const journalPreview = await switchToPreview(journalEditor);
    const journalImg = journalPreview.locator("img").first();
    await expect(journalImg).toHaveAttribute("src",
      `/api/repos/${OWNER}/${JOURNAL}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(journalImg);
    expect(await readPixel(journalImg)).toEqual([0, 0, 255]);

    // Total image requests: one per repository, each against its own route.
    expect(requests.length).toBe(2);
    expect(imageRoutePath(requests[1])).toBe("content/Images/photo.png");
    expect(requests[1]).toContain(`/api/repos/${OWNER}/${JOURNAL}/`);
    expect(requests[1]).not.toContain(`/api/repos/${OWNER}/${BLOG}/`);
  });

  test("a denied image route (REPO_NOT_ALLOWED) loads no pixels", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const responseStatuses = trackImageResponseStatuses(page);
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "photo.md": PHOTO_MD },
        images: {},
        denyImages: true,
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Photo Article");
    const preview = await switchToPreview(editor);
    const img = preview.locator("img").first();
    await expect(img).toBeVisible();
    // The client rewrites the syntactically safe reference; the server
    // (the authoritative gate) refuses it.
    await expect(img).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );

    // The image element must FAIL: no pixels are ever rendered.
    const failed = await img.evaluate((el) =>
      new Promise<boolean>((resolve) => {
        const image = el as HTMLImageElement;
        if (image.complete && image.naturalWidth === 0) {
          resolve(true);
          return;
        }
        const onError = () => resolve(true);
        const onLoad = () => resolve(false);
        image.addEventListener("error", onError, { once: true });
        image.addEventListener("load", onLoad, { once: true });
      }),
    );
    expect(failed, "denied image must fail to load").toBe(true);
    const state = await readImgState(img);
    expect(state.naturalWidth).toBe(0);
    expect(requests).toHaveLength(1);
    expect(responseStatuses).toEqual([403]);
  });

  test("rejected image references are removed before insertion and make no request at all", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "photo.md": UNSAFE_MD },
        images: {
          "content/Images/photo.png": RED_PNG_B64,
          "content/Images/vec.png": BLUE_PNG_B64,
        },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Unsafe Images");
    const preview = await switchToPreview(editor);

    // The two SAFE repository references are the only images that ever
    // enter the live DOM: both rewritten to the route before insertion,
    // and both load real pixels.
    const safe = preview.locator('img[alt="safe"]');
    await expect(safe).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(safe);
    expect(await readPixel(safe)).toEqual([255, 0, 0]);

    // The srcset vector: a real-browser request trace showed that a
    // sanitized <img srcset=...> inserted into the live DOM makes a
    // request for the srcset URL, so the attribute must not reach the
    // DOM. Here the img's safe repository `src` survives (rewritten to
    // the route) and loads, but the `srcset` attribute is stripped by
    // the sanitizer before insertion and no request is ever made for
    // the srcset URL.
    const vec = preview.locator('img[alt="vec"]');
    await expect(vec).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/vec.png")}`,
    );
    await expect(vec).not.toHaveAttribute("srcset");
    await waitForLoaded(vec);
    expect(await readPixel(vec)).toEqual([0, 0, 255]);

    // Every rejected reference (traversal escaping the repository root, an
    // absolute path, an unsupported format) was removed from the preview
    // BEFORE insertion: no src, no element, no request.
    await expect(preview.locator("img")).toHaveCount(2);
    await expect(preview.locator('img[alt="traverse"]')).toHaveCount(0);
    await expect(preview.locator('img[alt="abs"]')).toHaveCount(0);
    await expect(preview.locator('img[alt="unsup"]')).toHaveCount(0);

    // Exactly two image-route requests: the two safe images only, and each
    // request maps to one of the two authored safe images (no other
    // repository path was ever requested through the image route).
    expect(requests).toHaveLength(2);
    const requestedPaths = new Set(requests.map(imageRoutePath));
    expect(requestedPaths).toEqual(
      new Set(["content/Images/photo.png", "content/Images/vec.png"]),
    );

    // No request of ANY kind was made for a rejected reference — none of
    // the authored URLs (including the srcset URL) was ever resolved by
    // the browser.
    for (const marker of ["secret.png", "/abs.png", "notes.txt", "img.example"]) {
      expect(allRequests.filter((url) => url.includes(marker)), marker).toEqual([]);
    }
    // No preliminary request to the authored SPA-relative URL either.
    expect(allRequests.filter((url) => url.includes("Images/photo.png"))).toEqual([]);
  });

  test("an allowed external image keeps its authored URL and its locally mocked request is observed", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    const EXT_IMAGE = "https://ext.example/external.png";
    // Local mock for the external host: the request is observed and
    // answered by Playwright — no live external contact.
    await page.route("https://ext.example/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(GREEN_PNG_B64, "base64"),
      }),
    );
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "ext.md": EXT_MD },
        images: {},
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "External Image");
    const preview = await switchToPreview(editor);

    // The allowed external http(s) reference remains in the preview with
    // its URL unchanged: not rewritten to the image route, not dropped.
    const ext = preview.locator('img[alt="external"]');
    await expect(ext).toHaveCount(1);
    await expect(ext).toHaveAttribute("src", EXT_IMAGE);

    // The browser makes the request for the authored external URL; the
    // bytes served by the local mock decode (cross-origin, so verified via
    // naturalWidth — a canvas readback would hit canvas tainting).
    await waitForLoaded(ext);
    await waitForDecoded(ext);
    const externalRequests = allRequests.filter((url) => url.includes("ext.example"));
    expect(externalRequests).toEqual([EXT_IMAGE]);

    // It is external, not repository-relative: no image-route request.
    expect(requests).toEqual([]);
  });

  test("excluded media makes no request; approved images still load (full pipeline)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    const EXT_IMAGE = "https://ext.example/external.png";
    // Canary for the media bypass: if any excluded media element ever
    // reached the live DOM, the browser would fetch its src, and that
    // request lands on this mock host and is observed below.
    await page.route("https://media.example/**", (route) =>
      route.fulfill({ status: 404, body: "" }),
    );
    // Local mock for the allowed external image (no live external contact).
    await page.route("https://ext.example/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(GREEN_PNG_B64, "base64"),
      }),
    );
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "media.md": MEDIA_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Media Boundary");
    const preview = await switchToPreview(editor);

    // The excluded media elements are stripped by the sanitizer before
    // insertion: no video, audio, or source in the live preview DOM.
    await expect(preview.locator("video")).toHaveCount(0);
    await expect(preview.locator("audio")).toHaveCount(0);
    await expect(preview.locator("source")).toHaveCount(0);

    // The safe repository image still resolves through the image route
    // and decodes real pixels (proven behavior preserved).
    const safe = preview.locator('img[alt="safe"]');
    await expect(safe).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(safe);
    expect(await readPixel(safe)).toEqual([255, 0, 0]);

    // The allowed external http(s) image keeps its authored URL and loads
    // from the local mock (existing behavior preserved).
    const ext = preview.locator('img[alt="external"]');
    await expect(ext).toHaveCount(1);
    await expect(ext).toHaveAttribute("src", EXT_IMAGE);
    await waitForLoaded(ext);
    await waitForDecoded(ext);

    // Request trace: the canary media host was never contacted — excluded
    // media caused no request of any kind — while the allowed external
    // image made exactly its one authored request.
    expect(allRequests.filter((url) => url.includes("media.example"))).toEqual([]);
    expect(allRequests.filter((url) => url.includes("ext.example"))).toEqual([EXT_IMAGE]);
    expect(requests).toHaveLength(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");
  });

  test("an excluded image input makes no request; the inert GFM checkbox and approved images survive (full pipeline)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    const EXT_IMAGE = "https://ext.example/external.png";
    // Canary for the input bypass: if a sanitized <input type="image">
    // ever reaches the live DOM, the browser fetches its src on insertion;
    // that request lands on this mock host and is observed below.
    await page.route("https://inputcanary.example/**", (route) =>
      route.fulfill({ status: 404, body: "" }),
    );
    // Local mock for the allowed external image (no live external contact).
    await page.route("https://ext.example/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(GREEN_PNG_B64, "base64"),
      }),
    );
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "input.md": INPUT_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Input Boundary");
    const preview = await switchToPreview(editor);

    // Exactly two inputs reach the live DOM: the authored one and the GFM
    // task-list checkbox. The authored input must not be an image control
    // and must not carry a resource-loading src.
    const inputs = preview.locator("input");
    await expect(inputs).toHaveCount(2);
    const inputAttrs = await inputs.evaluateAll((els) =>
      els.map((el) =>
        Object.fromEntries(
          Array.from(el.attributes, (a) => [a.name, a.value]),
        ),
      ),
    );
    for (const attrs of inputAttrs) {
      expect(attrs, "no input may retain a src").not.toHaveProperty("src");
      const type = attrs["type"];
      expect(
        type === undefined || type === "checkbox",
        "no input may be an active image control",
      ).toBe(true);
    }

    // The inert GFM task-list checkbox (marked's own output) is preserved.
    const checkbox = preview.locator('input[type="checkbox"]');
    await expect(checkbox).toHaveCount(1);
    await expect(checkbox).toHaveAttribute("disabled", "");

    // The safe repository image still resolves through the image route
    // and decodes real pixels (proven behavior preserved).
    const safe = preview.locator('img[alt="safe"]');
    await expect(safe).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(safe);
    expect(await readPixel(safe)).toEqual([255, 0, 0]);

    // The allowed external http(s) image keeps its authored URL and loads
    // from the local mock (existing behavior preserved).
    const ext = preview.locator('img[alt="external"]');
    await expect(ext).toHaveCount(1);
    await expect(ext).toHaveAttribute("src", EXT_IMAGE);
    await waitForLoaded(ext);
    await waitForDecoded(ext);

    // Request trace: the canary input host was never contacted — the
    // excluded image input caused no request of any kind — while the
    // allowed external image made exactly its one authored request.
    expect(allRequests.filter((url) => url.includes("inputcanary.example"))).toEqual([]);
    expect(allRequests.filter((url) => url.includes("ext.example"))).toEqual([EXT_IMAGE]);
    expect(requests).toHaveLength(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");
  });

  test("raw-HTML vectors: neither bypass makes an unintended request (full pipeline)", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    // Canary for the data-src bypass: if a data-src value ever became an
    // image request (i.e. the finalizer mistook it for the real src), it
    // lands on this mock host and is observed below.
    await page.route("https://probe.example/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(GREEN_PNG_B64, "base64"),
      }),
    );
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "vectors.md": VECTOR_MD },
        images: {
          "content/Images/photo.png": RED_PNG_B64,
          "content/Images/keep.png": BLUE_PNG_B64,
          "content/Images/quoted.png": GREEN_PNG_B64,
        },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Sanitizer Vectors");
    const preview = await switchToPreview(editor);

    // Exactly the three survivable tags reach the live DOM; the tag whose
    // real src is rejected is dropped wholesale.
    await expect(preview.locator("img")).toHaveCount(3);
    await expect(preview.locator('img[alt="leak"]')).toHaveCount(0);

    // Vector 1: the real safe src is rewritten in place to the route before
    // insertion — the authored SPA-relative URL never reached the live DOM
    // and the data-src sibling stayed inert.
    const probe = preview.locator('img[alt="probe"]');
    await expect(probe).toHaveAttribute(
      "src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(probe);
    expect(await readPixel(probe)).toEqual([255, 0, 0]);

    // Vector 2: the safe image survived its rejected data-src sibling (the
    // old regex dropped the whole tag on the sibling's value).
    const keep = preview.locator('img[alt="keep"]');
    await expect(keep).toHaveAttribute(
      "src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/keep.png")}`,
    );
    await waitForLoaded(keep);
    expect(await readPixel(keep)).toEqual([0, 0, 255]);

    // Vector 3: the rejected real src is gone — no element, no request for
    // the traversal target.
    await expect(preview.locator('img[alt="leak"]')).toHaveCount(0);

    // Vector 4: the quoted `>` value is intact on the live element and the
    // safe src after it was still found and rewritten.
    const quoted = preview.locator('img[alt="quoted"]');
    await expect(quoted).toHaveAttribute("data-note", "x > y");
    await expect(quoted).toHaveAttribute(
      "src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/quoted.png")}`,
    );
    await waitForLoaded(quoted);
    expect(await readPixel(quoted)).toEqual([0, 255, 0]);

    // Request trace: neither bypass made an unintended request — nothing
    // requested the data-src canary host, nothing requested the rejected
    // traversal target, and no authored SPA-relative image URL was ever
    // resolved by the browser.
    expect(allRequests.filter((url) => url.includes("probe.example"))).toEqual([]);
    expect(allRequests.filter((url) => url.includes("secret.png"))).toEqual([]);
    expect(allRequests.filter((url) => url.includes("Images/"))).toEqual([]);

    // Exactly the three safe image-route loads, one per surviving image.
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map(imageRoutePath))).toEqual(
      new Set([
        "content/Images/photo.png",
        "content/Images/keep.png",
        "content/Images/quoted.png",
      ]),
    );
  });

  test("task 6.3: an existing article renders repository-relative and absolute images together; disallowed sources are stripped and never requested", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    const allRequests = trackAllRequests(page);
    const EXT_IMAGE = "https://ext.example/external.png";
    // Local mock for the allowed external image (no live external contact).
    await page.route("https://ext.example/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from(GREEN_PNG_B64, "base64"),
      }),
    );
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "mixed.md": MIXED_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Mixed Image Sources");
    const preview = await switchToPreview(editor);

    // The repository-relative image resolves against the article directory
    // to the authenticated image route and decodes real pixels.
    const safe = preview.locator('img[alt="safe"]');
    await expect(safe).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(safe);
    expect(await readPixel(safe)).toEqual([255, 0, 0]);

    // The absolute http(s) image keeps its authored URL and loads from the
    // local mock: both supported image kinds render in the SAME sanitized
    // preview of the existing article.
    const ext = preview.locator('img[alt="external"]');
    await expect(ext).toHaveCount(1);
    await expect(ext).toHaveAttribute("src", EXT_IMAGE);
    await waitForLoaded(ext);
    await waitForDecoded(ext);

    // Disallowed sources: no img in the live DOM retains a script-scheme,
    // local-file, or data src value — the src was stripped before
    // insertion (a browser cannot request what is not in the DOM).
    const blockedSrcs = await preview
      .locator("img")
      .evaluateAll((els) =>
        els
          .map((el) => el.getAttribute("src") ?? "")
          .filter((src) => /^(javascript|file|data):/i.test(src)),
      );
    expect(blockedSrcs).toEqual([]);

    // Request trace: the browser never requested a disallowed source — no
    // request of any kind carries a script-scheme, local-file, or data
    // URL — while exactly the two supported images were requested.
    for (const marker of [
      "javascript:",
      "file:",
      "/etc/passwd",
      "alert(1)",
      "data:image",
      "iVBORw0KGgo",
    ]) {
      expect(allRequests.filter((url) => url.includes(marker)), marker).toEqual([]);
    }
    expect(requests).toHaveLength(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");
    expect(allRequests.filter((url) => url.includes("ext.example"))).toEqual([EXT_IMAGE]);
  });
});
