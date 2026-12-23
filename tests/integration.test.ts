import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";

import { build } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { imageminUpload } from "../src/index";

const EXAMPLE_ASSETS = resolve(process.cwd(), "tests/fixtures/assets");
const EXAMPLE_PUBLIC = resolve(process.cwd(), "tests/fixtures/public");

async function createFixtureProject(root: string): Promise<void> {
  await mkdir(join(root, "src/assets"), { recursive: true });
  await mkdir(join(root, "public"), { recursive: true });

  await Promise.all([
    cp(join(EXAMPLE_ASSETS, "5.jpg"), join(root, "src/assets/5.jpg")),
    cp(join(EXAMPLE_ASSETS, "6.png"), join(root, "src/assets/6.png")),
    cp(join(EXAMPLE_ASSETS, "7.svg"), join(root, "src/assets/7.svg")),
    cp(join(EXAMPLE_PUBLIC, "8.jpg"), join(root, "public/8.jpg")),
  ]);

  await writeFile(
    join(root, "index.html"),
    `<!doctype html>
<html>
  <head><title>test</title></head>
  <body>
    <img src="/8.jpg" />
    <img src="/src/assets/6.png?no-webp" />
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
    "utf-8",
  );

  await writeFile(
    join(root, "src/style.css"),
    `.bg-jpg { background-image: url("./assets/5.jpg"); }
.bg-png { background-image: url("./assets/6.png?no-webp"); }
`,
    "utf-8",
  );

  await writeFile(
    join(root, "src/main.js"),
    `import "./style.css";
import jpgUrl from "./assets/5.jpg?a=2";
import pngUrl from "./assets/6.png?no-webp";
import svgUrl from "./assets/7.svg?no-inline";
console.log(jpgUrl, pngUrl, svgUrl);
`,
    "utf-8",
  );
}

describe("Vite build integration", () => {
  let root: string;
  let cacheDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(os.tmpdir(), "imagemin-upload-vite-"));
    cacheDir = join(root, ".plugin-cache");
    await createFixtureProject(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("compresses assets & public images, rewrites CSS/JS WebP URLs, respects ?no-webp, and accelerates 2nd build via cache", async () => {
    const outDir = join(root, "dist");

    await build({
      root,
      logLevel: "silent",
      build: {
        outDir,
        assetsInlineLimit: 0,
      },
      plugins: [
        imageminUpload({
          cache: { dir: cacheDir },
          logLevel: "silent",
        }),
      ],
    });
    const distAssets = await readdir(join(outDir, "assets"));
    const jpgFile = distAssets.find((f) => /^5-.*\.jpg$/.test(f));
    const webpFile = distAssets.find((f) => /^5-.*\.webp$/.test(f));
    const pngFile = distAssets.find((f) => /^6-.*\.png$/.test(f));
    const pngWebpFile = distAssets.find((f) => /^6-.*\.webp$/.test(f));
    const svgFile = distAssets.find((f) => /^7-.*\.svg$/.test(f));
    const cssFile = distAssets.find((f) => /\.css$/.test(f));
    const jsFile = distAssets.find((f) => /\.js$/.test(f));

    expect(jpgFile).toBeDefined();
    expect(webpFile).toBeDefined();
    expect(pngFile).toBeDefined();
    expect(pngWebpFile).toBeUndefined(); // Disabled by ?no-webp!
    expect(svgFile).toBeDefined();

    // Verify CSS transformed with body.webp and no leftover to-format
    const cssContent = await readFile(join(outDir, "assets", cssFile!), "utf-8");
    expect(cssContent).not.toContain("to-format=");
    expect(cssContent).toContain("body.webp");
    expect(cssContent).toContain(webpFile!);
    expect(cssContent).toContain(pngFile!);

    // Verify HTML <img src="...?no-webp" /> compatibility (v2.5 style)
    const htmlContent = await readFile(join(outDir, "index.html"), "utf-8");
    expect(htmlContent).toContain(`/assets/${pngFile!}`);
    expect(htmlContent).not.toContain("no-webp");
    expect(htmlContent).not.toContain("from-format=png");

    // Verify JS URL rewrite keeps user param `?a=2` and strips `?no-webp`
    const jsContent = await readFile(join(outDir, "assets", jsFile!), "utf-8");
    expect(jsContent).toContain(`${webpFile!}?a=2&from-format=jpg`);
    expect(jsContent).not.toContain("no-webp");

    // Verify public/8.jpg was compressed in outDir (and not overwritten by copyPublicDir)
    const origPublicSize = (await readFile(join(root, "public/8.jpg"))).byteLength;
    const builtPublicSize = (await readFile(join(outDir, "8.jpg"))).byteLength;
    expect(builtPublicSize).toBeLessThanOrEqual(origPublicSize);

    // Verify persisted cache hits, not a noisy wall-clock comparison.
    const summary = vi.spyOn(console, "log").mockImplementation(() => {});
    await build({
      root,
      logLevel: "silent",
      build: {
        outDir,
        assetsInlineLimit: 0,
      },
      plugins: [
        imageminUpload({
          cache: { dir: cacheDir },
          logLevel: "info",
        }),
      ],
    });
    const logs = summary.mock.calls.flat().join("\n");
    summary.mockRestore();
    expect(logs).toContain("compressed: 0 | cache hit: 3");
  });

  it("uploads to multiple targets, rewrites CDN baseURL, removes local assets, and supports CI cold-cache remote-skip", async () => {
    const outDir = join(root, "dist-cdn");
    const storePrimary = new Map<string, Uint8Array>();
    const storeMirror = new Map<string, Uint8Array>();

    const uploadPrimary = vi.fn(async (key: string, buf: Uint8Array) => {
      storePrimary.set(key, buf);
    });
    const uploadMirror = vi.fn(async (key: string, buf: Uint8Array) => {
      storeMirror.set(key, buf);
    });

    await build({
      root,
      logLevel: "silent",
      build: {
        outDir,
        assetsInlineLimit: 0,
      },
      plugins: [
        imageminUpload({
          cache: { dir: cacheDir },
          logLevel: "silent",
          upload: [
            {
              type: "custom",
              name: "primary",
              baseURL: "https://cdn.example.com",
              dir: "proj/images",
              exists: async (key) => storePrimary.has(key),
              upload: uploadPrimary,
            },
            {
              type: "custom",
              name: "mirror",
              dir: "proj/images",
              exists: async (key) => storeMirror.has(key),
              upload: uploadMirror,
            },
          ],
        }),
      ],
    });

    // v2.5 only offloads 5.jpg, 5.webp and 6.png. SVG stays local.
    // and keys strictly match v2.5 flat layout (`dir/basename`, no `assets/` segment)
    expect(storePrimary.size).toBe(3);
    expect(storeMirror.size).toBe(3);
    for (const key of storePrimary.keys()) {
      expect(key).toMatch(/^proj\/images\/[^/]+$/);
      expect(key).not.toContain("/assets/");
    }

    // Local dist/assets should NOT contain the uploaded images.
    const distAssets = await readdir(join(outDir, "assets"));
    expect(distAssets.some((f) => /\.(jpg|png|webp)$/i.test(f))).toBe(false);
    expect(distAssets.some((f) => /^7-.*\.svg$/i.test(f))).toBe(true);

    const jsFile = distAssets.find((f) => /\.js$/.test(f))!;
    const jsContent = await readFile(join(outDir, "assets", jsFile), "utf-8");
    expect(jsContent).toContain("https://cdn.example.com/proj/images/5-");
    expect(jsContent).toContain("from-format=jpg");

    // Simulate a BRAND NEW CI runner with empty local cache dir!
    // All remote files already exist -> CI remote-skip must avoid ALL uploads & compression!
    const coldCacheDir = join(root, ".cold-ci-cache");
    uploadPrimary.mockClear();
    uploadMirror.mockClear();

    await build({
      root,
      logLevel: "silent",
      build: {
        outDir: join(root, "dist-ci"),
        assetsInlineLimit: 0,
      },
      plugins: [
        imageminUpload({
          cache: { dir: coldCacheDir, skipCompressIfRemoteExists: true },
          logLevel: "silent",
          upload: [
            {
              type: "custom",
              name: "primary",
              baseURL: "https://cdn.example.com",
              dir: "proj/images",
              exists: async (key) => storePrimary.has(key),
              upload: uploadPrimary,
            },
            {
              type: "custom",
              name: "mirror",
              dir: "proj/images",
              exists: async (key) => storeMirror.has(key),
              upload: uploadMirror,
            },
          ],
        }),
      ],
    });

    expect(uploadPrimary).not.toHaveBeenCalled();
    expect(uploadMirror).not.toHaveBeenCalled();
    const ciAssets = await readdir(join(root, "dist-ci/assets"));
    expect(ciAssets.some((f) => /\.(jpg|png|webp)$/i.test(f))).toBe(false);
  });

  it("is SSR-safe when importing dist/polyfill.js in Node environment", async () => {
    const polyfillMod = await import("../dist/polyfill.js");
    expect(typeof polyfillMod.rewriteImageUrl).toBe("function");
    expect(typeof polyfillMod.rewriteSrcset).toBe("function");
  });

  it("respects custom Vite base paths and mode filtering", async () => {
    const outDirSub = join(root, "dist-sub");
    await build({
      root,
      base: "/app/",
      logLevel: "silent",
      build: { outDir: outDirSub, assetsInlineLimit: 0 },
      plugins: [
        imageminUpload({
          mode: ["production", "staging"],
          cache: { dir: cacheDir },
          logLevel: "silent",
        }),
      ],
    });

    const subAssets = await readdir(join(outDirSub, "assets"));
    const cssFile = subAssets.find((f) => /\.css$/.test(f))!;
    const cssContent = await readFile(join(outDirSub, "assets", cssFile), "utf-8");
    expect(cssContent).toContain("/app/assets/5-");
    expect(cssContent).toContain(".webp");

    // Non-matching mode skips plugin completely
    const outDirSkipped = join(root, "dist-skipped");
    await build({
      root,
      mode: "development",
      logLevel: "silent",
      build: { outDir: outDirSkipped, assetsInlineLimit: 0 },
      plugins: [
        imageminUpload({
          mode: "production",
          cache: { dir: cacheDir },
          logLevel: "silent",
        }),
      ],
    });
    const skippedAssets = await readdir(join(outDirSkipped, "assets"));
    expect(skippedAssets.some((f) => /\.webp$/.test(f))).toBe(false);
  });

  it("strips HTML plugin query params even when global webp is false, and respects failOnUploadError", async () => {
    const outDirNoWebp = join(root, "dist-no-webp");
    await build({
      root,
      logLevel: "silent",
      build: { outDir: outDirNoWebp, assetsInlineLimit: 0 },
      plugins: [
        imageminUpload({
          compress: { webp: false },
          cache: { dir: cacheDir },
          logLevel: "silent",
        }),
      ],
    });

    const html = await readFile(join(outDirNoWebp, "index.html"), "utf-8");
    expect(html).not.toContain("no-webp");

    await expect(
      build({
        root,
        logLevel: "silent",
        build: { outDir: join(root, "dist-fail"), assetsInlineLimit: 0 },
        plugins: [
          imageminUpload({
            cache: { dir: cacheDir },
            logLevel: "silent",
            uploadRetries: 0,
            failOnUploadError: true,
            upload: {
              type: "custom",
              name: "failing-cdn",
              baseURL: "https://cdn.example.com",
              dir: "proj/images",
              exists: async () => false,
              upload: async () => {
                throw new Error("boom");
              },
            },
          }),
        ],
      }),
    ).rejects.toThrow(/image upload\(s\) failed/);
  });
});
