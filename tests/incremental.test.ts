import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OutputAsset } from "rollup";
import { build } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CacheManager from "../src/CacheManager";
import ImageInput, { trustedViteName } from "../src/cache/ImageInput";
import { clearImageCache, imageminUpload, type CacheOptions } from "../src/index";
import { createBuildStats } from "../src/reporter";

let dir: string;
const store = new Map<string, number>();
const day = 86_400_000;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "viu-incremental-"));
  store.clear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function run(query = "", cache: CacheOptions = {}, hashed = true) {
  const heads: string[] = [],
    puts: string[] = [];
  const entry = "virtual:incremental";
  const summary = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await build({
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: "silent",
      build: {
        write: false,
        assetsInlineLimit: 0,
        rollupOptions: {
          input: entry,
          output: hashed ? {} : { assetFileNames: "assets/[name]-abcdefgh[extname]" },
        },
      },
      plugins: [
        {
          name: "test-input",
          resolveId: (id) => (id === entry ? id : null),
          load: (id) =>
            id === entry
              ? `import img from "/tests/fixtures/assets/5.jpg${query}";console.log(img);`
              : null,
        },
        imageminUpload({
          cache: { dir, ...cache },
          upload: {
            type: "custom",
            dir: "app/images",
            baseURL: "https://mock.invalid",
            async exists(key) {
              heads.push(key);
              return store.has(key);
            },
            async upload(key, bytes) {
              puts.push(key);
              store.set(key, bytes.byteLength);
            },
          },
        }),
      ],
    });
    return { heads, puts, log: summary.mock.calls.flat().join("\n") };
  } finally {
    summary.mockRestore();
  }
}

it("keeps hashed assets warm for months and repairs just a deleted WebP when revalidated", async () => {
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  const cold = await run();
  expect(cold.puts).toHaveLength(2);
  time.mockReturnValue(now + 65 * day);
  const warm = await run();
  expect(warm).toMatchObject({ heads: [], puts: [] });
  expect(warm.log).toContain("source hashes 0");
  const key = cold.puts.find((name) => name.endsWith(".webp"))!;
  store.delete(key);
  const repair = await run("", { uploadStrategy: "always" });
  expect(repair.heads).toHaveLength(2);
  expect(repair.puts).toEqual([key]);
  expect(repair.log).toContain("Variants: encoded 0 | cache hit 1");
  await clearImageCache({ dir, scope: "compression" });
  store.delete(key);
  const recreate = await run("", { uploadTtlMs: 0 });
  expect(recreate.puts).toEqual([key]);
  expect(recreate.log).toContain("Variants: encoded 1 | cache hit 0");
});

it("adopts legacy HEADs without claiming to own them; changed updates only past PUTs", async () => {
  const first = await run();
  const jpg = first.puts.find((name) => name.endsWith(".jpg"))!;
  const webp = first.puts.find((name) => name.endsWith(".webp"))!;
  const reused = await run("?quality=92");
  expect(reused.puts).toEqual([]);
  const upgraded = await run("?quality=92", { uploadPolicy: "changed" });
  expect(upgraded.puts.sort()).toEqual([jpg, webp].sort());
  expect((await run("?quality=92", { uploadPolicy: "changed" })).puts).toEqual([]);
  await clearImageCache({ dir, scope: "uploads" });
  store.delete(webp);
  const adopted = await run("", { uploadPolicy: "changed" });
  expect(adopted.puts).toEqual([webp]);
  const different = await run("?quality=70", { uploadPolicy: "changed" });
  expect(different.puts).toEqual([webp]);
  const forced = await run("", { uploadPolicy: "overwrite" });
  expect(forced.heads).toEqual([]);
  expect(forced.puts).toHaveLength(2);
});

it("keeps independent upload receipts when disabling WebP or changing JPEG-only settings", async () => {
  const { puts } = await run();
  expect(await run("?no-webp")).toMatchObject({ heads: [], puts: [] });
  const result = await run("?progressive=false", { uploadPolicy: "changed" });
  expect(result.puts).toEqual(puts.filter((key) => key.endsWith(".jpg")));
  expect(result.log).toContain("Variants: encoded 1 | cache hit 0");
});

it("revalidates names without a trusted hash and respects an explicit TTL and strict hashing", async () => {
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  await run("", {}, false);
  await run("", { uploadStrategy: "ttl", uploadTtlMs: 2 * day });
  time.mockReturnValue(now + day + 100);
  expect((await run("", {}, false)).heads).toHaveLength(2);
  expect((await run("", { uploadTtlMs: 2 * day })).heads).toHaveLength(0);
  time.mockReturnValue(now + 3 * day);
  expect((await run("", { uploadTtlMs: 2 * day })).heads).toHaveLength(2);
  expect((await run("", { fingerprint: "content" })).log).toContain("source hashes 1");
  const asset = {
    fileName: "assets/5-abcdefgh.jpg",
    names: ["5.jpg"],
    originalFileNames: ["5.jpg"],
  } as OutputAsset;
  expect(trustedViteName(asset, "assets/[name]-[hash].[ext]")).toBe(true);
  expect(trustedViteName(asset, "assets/[name]-abcdefgh[extname]")).toBe(false);
  expect(trustedViteName(asset, () => asset.fileName)).toBe(false);
  expect(
    trustedViteName({ ...asset, names: ["5-abcdefgh.jpg"] }, "assets/[name]-[hash].[ext]"),
  ).toBe(false);
});

it("trusts Rollup's sanitized [name] for a real ampersand asset after the TTL", async () => {
  const source = "A&B@2x.jpg";
  await writeFile(join(dir, source), await readFile("tests/fixtures/assets/5.jpg"));
  await writeFile(join(dir, "main.js"), `import url from "./${source}"; console.log(url)`);
  const exists = vi.fn(async (_key: string) => true);
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  for (const age of [0, 35 * day]) {
    time.mockReturnValue(now + age);
    await build({
      root: dir,
      configFile: false,
      envFile: false,
      publicDir: false,
      logLevel: "silent",
      build: { write: false, rollupOptions: { input: join(dir, "main.js") } },
      plugins: [
        imageminUpload({
          cache: { dir },
          logLevel: "silent",
          upload: {
            type: "custom",
            dir: "img",
            baseURL: "https://mock.invalid",
            exists,
            upload: async () => {
              throw new Error("Unexpected upload");
            },
          },
        }),
      ],
    });
  }
  expect(exists).toHaveBeenCalledTimes(2);
  expect(exists.mock.calls[0][0]).toContain("img/A_B@2x-");
});

function manager() {
  return new CacheManager({ enabled: true, dir, skipCompressIfRemoteExists: false }, dir, "silent");
}

it("reuses public fingerprints across builds and invalidates in-place edits", async () => {
  const file = join(dir, "photo.jpg");
  await writeFile(file, "first file");
  const check = async (auto = true) => {
    const cache = manager();
    await cache.init();
    const stats = createBuildStats();
    const input = await ImageInput.publicFile(file, cache, stats, auto);
    const hash = await input.hash();
    await cache.save();
    return { hash, stats };
  };
  const first = await check();
  const repeat = await check();
  expect(repeat.hash).toBe(first.hash);
  expect(repeat.stats.sourceHashes).toBe(0);
  expect((await check(false)).stats.sourceHashes).toBe(1);
  await writeFile(file, "changed photo");
  expect((await check()).hash).not.toBe(first.hash);
});

it("merges concurrent writers and touches only the changed shard on the next build", async () => {
  const a = manager(),
    b = manager();
  await Promise.all([a.init(), b.init()]);
  for (let i = 0; i < 160; i++) {
    a.markAsUploaded("cdn", `a-${i}`, "a");
    b.markAsUploaded("cdn", `b-${i}`, "b");
  }
  await Promise.all([a.save(), b.save()]);
  const c = manager();
  await c.init();
  for (let i = 0; i < 160; i++) {
    expect(await c.isUploaded("cdn", `a-${i}`, "a")).toBe(true);
    expect(await c.isUploaded("cdn", `b-${i}`, "b")).toBe(true);
  }
  const path = join(dir, "viu-v4", "uploads");
  const snapshot = async () => {
    const entries = await Promise.all(
      (await readdir(path)).map(
        async (name) => [name, await readFile(join(path, name), "utf8")] as const,
      ),
    );
    return new Map(entries);
  };
  const before = await snapshot();
  expect(before.size).toBeGreaterThan(1);
  c.markAsUploaded("cdn", "only-new", "new");
  await c.save();
  const after = await snapshot();
  expect([...after].filter(([k, v]) => before.get(k) !== v)).toHaveLength(1);
  const sentinel = join(dir, "do-not-remove.txt");
  await writeFile(sentinel, "keep");
  await clearImageCache({ dir });
  expect(await readFile(sentinel, "utf8")).toBe("keep");
});
