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
 *   absolute paths, unsupported formats) are NOT rewritten to the image
 *   route: their src stays as authored and no image-route request is made
 *   for them, so they cannot load an image from the wrong location.
 */

const OWNER = "octo";
const BLOG = "blog";
const JOURNAL = "journal";

/** Deterministic 1×1 PNG pixels (magic 89 50 4E 47 0D 0A 1A 0A). */
const RED_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC";
const BLUE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC";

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

  test("unsafe image references are not rewritten to the image route", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const requests = trackImageRequests(page);
    await routeFixtures(page, [
      {
        name: BLOG,
        contentRoot: "content",
        files: { "photo.md": UNSAFE_MD },
        images: { "content/Images/photo.png": RED_PNG_B64 },
      },
    ]);

    const editor = await openEditorFor(page, BLOG, "Unsafe Images");
    const preview = await switchToPreview(editor);
    const imgs = preview.locator("img");
    await expect(imgs).toHaveCount(4);

    // The safe reference is rewritten and loads real pixels.
    const safe = preview.locator('img[alt="safe"]');
    await expect(safe).toHaveAttribute("src",
      `/api/repos/${OWNER}/${BLOG}/content/image?path=${encodeURIComponent("content/Images/photo.png")}`,
    );
    await waitForLoaded(safe);
    expect(await readPixel(safe)).toEqual([255, 0, 0]);

    // Traversal that escapes the repository root, an absolute path, and an
    // unsupported format all keep their authored src — never the route.
    const traverse = preview.locator('img[alt="traverse"]');
    await expect(traverse).toHaveAttribute("src", "../../secret.png");
    const abs = preview.locator('img[alt="abs"]');
    await expect(abs).toHaveAttribute("src", "/abs.png");
    const unsup = preview.locator('img[alt="unsup"]');
    await expect(unsup).toHaveAttribute("src", "notes.txt");
    for (const bad of [traverse, abs, unsup]) {
      const src = (await bad.getAttribute("src")) ?? "";
      expect(src).not.toContain("/content/image");
    }

    // Exactly one image-route request: the safe image only. No request may
    // carry a traversal, absolute, or unsupported reference — so an unsafe
    // reference can never load an image from the wrong location.
    expect(requests).toHaveLength(1);
    expect(imageRoutePath(requests[0])).toBe("content/Images/photo.png");
  });
});
