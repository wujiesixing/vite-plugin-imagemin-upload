import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build, normalizePath } from "vite";
import { describe, expect, it, vi } from "vitest";
import { imageminUpload, type CustomUploadTarget, type Options } from "../src";

const entry = normalizePath(resolve("outputs-test.html"));
const image = "/tests/fixtures/assets/5.jpg";

async function render(queries: string[], options: Options = {}, jsQuery?: string) {
  const html = queries.map((q) => `<img src="${image}${q}">`).join("\n");
  const script =
    jsQuery === undefined
      ? ""
      : `<script type="module">import img from "${image}${jsQuery}"; console.log(img)</script>`;
  const result = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: "silent",
    plugins: [
      {
        name: "test-html",
        enforce: "pre",
        resolveId: (id) => (id === entry ? id : null),
        load: (id) =>
          id === entry ? `<!doctype html><html><body>${html}${script}</body></html>` : null,
      },
      imageminUpload({ cache: false, logLevel: "silent", uploadRetries: 0, ...options }),
    ],
    build: {
      write: false,
      assetsInlineLimit: 0,
      modulePreload: false,
      rollupOptions: { input: entry },
    },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a single bundle");
  const files = new Map(
    result.output.map((file) => [
      `/${file.fileName}`,
      file.type === "chunk" ? file.code : file.source,
    ]),
  );
  const markup = String(files.get("/outputs-test.html"));
  const urls = Array.from(
    markup.matchAll(/<img src="([^"]+)"/g),
    (match) => new URL(match[1], "https://local.invalid"),
  );
  const code = result.output.find((file) => file.type === "chunk")?.code ?? "";
  expect(urls).toHaveLength(queries.length);
  expect(markup + code).not.toContain("__VIU_");
  return { files, urls, code };
}

function target(overrides: Partial<CustomUploadTarget> = {}): CustomUploadTarget {
  return {
    type: "custom",
    name: "main",
    dir: "project/img",
    baseURL: "https://cdn.invalid",
    exists: async () => false,
    upload: async () => {},
    ...overrides,
  };
}

describe("published URL integrity", () => {
  it("does not let a raw reference suppress another HTML or JS variant", async () => {
    const { urls, files, code } = await render(["?no-compress", "", "?no-webp&v=2#cover"], {}, "");
    expect(urls[0].pathname).toMatch(/\.jpg$/);
    const raw = files.get(urls[0].pathname);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect((await readFile(image.slice(1))).equals(raw as Uint8Array)).toBe(true);
    expect(urls[1].pathname).toMatch(/\.webp$/);
    expect(code).toContain(urls[1].pathname);
    expect(urls[2].pathname).toBe(urls[1].pathname.replace(/\.webp$/, ".jpg"));
    expect(urls[2].search + urls[2].hash).toBe("?v=2#cover");
    for (const url of urls) expect(files.has(url.pathname)).toBe(true);
  });

  it("does not suppress the WebP in JS when only HTML opts out", async () => {
    const { files, code } = await render(["?no-compress"], {}, "");
    const webp = [...files.keys()].find((name) => name.endsWith(".webp"));
    expect(webp).toBeDefined();
    expect(code).toContain(webp!);
  });

  it("keeps independent quality variants and the legacy default key in either order", async () => {
    const queries = ["?quality=62", "?quality=95", ""];
    const { urls, files } = await render(queries);
    expect(new Set(urls.map((url) => url.pathname)).size).toBe(3);
    expect(urls[2].pathname).not.toMatch(/-q\d+\./);
    for (const url of urls) {
      expect(files.has(url.pathname)).toBe(true);
      expect(files.has(url.pathname.replace(/\.webp$/, ".jpg"))).toBe(true);
    }
    expect(files.get(urls[0].pathname)).not.toEqual(files.get(urls[1].pathname));
    const reverse = await render([...queries].reverse());
    expect(reverse.urls.map(String)).toEqual(urls.map(String).reverse());
  });

  it("matches an original path once, before choosing URLs and encoders", async () => {
    const filter = vi.fn(
      (_file: string, _type: string, original?: string) => !!original?.includes("fixtures/assets/"),
    );
    const { urls, code, files } = await render(
      ["", "?v=1"],
      {
        compress: { rules: [{ filter, options: false }] },
      },
      "",
    );
    expect(filter).toHaveBeenCalledTimes(1);
    expect(urls[0].pathname).toMatch(/\.jpg$/);
    expect(files.has(urls[0].pathname)).toBe(true);
    expect(code).toContain(urls[0].pathname);
    expect(code).not.toContain(".webp");
  });

  it("fails on a missing or incorrect modern output even without an uploader", async () => {
    for (const avif of [
      async () => {
        throw new Error("codec unavailable");
      },
      async (bytes: Uint8Array) => bytes,
    ]) {
      await expect(
        render([""], {
          compress: [{ filter: /\.jpg$/, options: { avif } }],
        }),
      ).rejects.toThrow(/codec unavailable|instead of image\/avif/);
    }
  });

  it("cannot succeed when only the CDN WebP failed; all started requests settle", async () => {
    const finished: string[] = [];
    const upload = target({
      upload: async (key) => {
        if (key.endsWith(".webp")) throw new Error("WebP upload failed");
        await new Promise<void>((r) => setImmediate(r));
        finished.push(key);
      },
    });
    await expect(render([""], { upload, failOnUploadError: false })).rejects.toThrow(
      /WebP upload failed/,
    );
    expect(finished).toHaveLength(1);
  });

  it("supports best-effort mirrors and independently required mirrors", async () => {
    const primary = target({ exists: async () => true });
    const mirror = target({
      name: "secondary",
      baseURL: undefined,
      upload: async () => {
        throw new Error("offline");
      },
    });
    const { urls } = await render([""], { upload: [primary, mirror] });
    expect(urls[0].hostname).toBe("cdn.invalid");
    await expect(
      render([""], { upload: [primary, { ...mirror, failOnError: true }] }),
    ).rejects.toThrow(/secondary.*offline/);
  });

  it("reuses both positive and negative HEADs on a partial legacy hit", async () => {
    const exists = vi.fn(async (key: string) => key.endsWith(".jpg"));
    const upload = vi.fn(async (_key: string) => {});
    const { urls } = await render(["", "?no-webp"], {
      cache: { enabled: false, skipCompressIfRemoteExists: true },
      upload: target({ exists, upload }),
    });
    expect(exists).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe(urls[0].pathname.slice(1));
    expect(urls[1].pathname).toMatch(/^\/project\/img\/5-[^/]+\.jpg$/);
  });
});
