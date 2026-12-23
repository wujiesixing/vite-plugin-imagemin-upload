import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { build } from "vite";
import { expect, it } from "vitest";
import { imageminUpload } from "../src";
import { mapWithConcurrency } from "../src/concurrency";

// Uses the real Vite HTML pipeline and SVGO. Only the object store is simulated.
it("bounds uploads and reuses all assets across cold, warm and fresh CI builds", async () => {
  const fullRun = process.env.npm_lifecycle_event === "test:stress";
  const count = Number(process.env.VIU_STRESS_COUNT ?? (fullRun ? 1000 : 64));
  const root = await mkdtemp(join(tmpdir(), "viu-load-"));
  const remote = new Set<string>();
  const files = Array.from({ length: count }, (_, n) => `image-${n}.svg`);
  let active = 0;
  let peak = 0;
  let heads = 0;
  let puts = 0;
  async function network() {
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
  }
  async function run(dir: string) {
    heads = puts = 0;
    const start = performance.now();
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: "silent",
      build: { write: false, assetsInlineLimit: 0 },
      plugins: [
        imageminUpload({
          logLevel: "silent",
          cache: { dir },
          compress: { concurrency: 3, rules: [{ filter: /\.svg$/, options: { svgo: true } }] },
          uploadConcurrency: 4,
          upload: {
            type: "custom",
            dir: "images",
            baseURL: "https://cdn.invalid",
            async exists(key) {
              heads++;
              await network();
              return remote.has(key);
            },
            async upload(key) {
              puts++;
              await network();
              remote.add(key);
            },
          },
        }),
      ],
    });
    if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a single bundle");
    const html = result.output.find(
      (file) => file.type === "asset" && file.fileName === "index.html",
    );
    if (html?.type !== "asset") throw new Error("Missing HTML entry");
    const urls = [...String(html.source).matchAll(/src="(https:\/\/cdn\.invalid\/[^"]+)"/g)].map(
      (m) => new URL(m[1]),
    );
    expect(urls).toHaveLength(count * 2);
    expect(urls.filter((url) => url.search === "?v=2")).toHaveLength(count);
    expect(urls.every((url) => remote.has(url.pathname.slice(1)))).toBe(true);
    expect(active).toBe(0);
    return { ms: Math.round(performance.now() - start), heads, puts };
  }

  try {
    await mapWithConcurrency(files, 8, (file, n) =>
      writeFile(
        join(root, file),
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5000 10">
        <rect x="${n}" width="1" height="10" fill="red" />
      </svg>`,
      ),
    );
    const tags = files.map((file) => `<img src="./${file}"><img src="./${file}?v=2">`).join("\n");
    await writeFile(join(root, "index.html"), `<!doctype html><html><body>${tags}</body></html>`);

    const cold = await run(".local");
    const warm = await run(".local");
    const ci = await run(".fresh");
    expect(remote.size).toBe(count);
    expect(peak).toBeLessThanOrEqual(4);
    expect(cold).toMatchObject({ heads: count, puts: count });
    expect(warm).toMatchObject({ heads: 0, puts: 0 });
    expect(ci).toMatchObject({ heads: count, puts: 0 });
    if (fullRun || process.env.VIU_STRESS_COUNT) console.log({ count, peak, cold, warm, ci });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
