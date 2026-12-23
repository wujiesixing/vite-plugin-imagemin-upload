import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import CacheManager from "../src/CacheManager";
import { md5 } from "../src/utils";

describe("CacheManager", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(os.tmpdir(), "imagemin-upload-cache-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("persists and reloads content-addressed compression & upload cache", async () => {
    const cm1 = new CacheManager(
      { enabled: true, dir: tmpDir, skipCompressIfRemoteExists: false },
      tmpDir,
      "silent",
    );
    await cm1.init();

    const blob = new Uint8Array([10, 20, 30, 40]);
    await cm1.writeBlob("abc123.webp", blob);
    cm1.setCompressionCache({
      sourceHash: "src-hash-1",
      sourceSize: 100,
      sourceMime: "image/jpeg",
      optionsHash: "opt-hash-1",
      files: [
        {
          ext: ".webp",
          mime: "image/webp",
          size: 4,
          isOriginal: false,
          blobKey: "abc123.webp",
        },
      ],
      updatedAt: Date.now(),
    });
    cm1.markAsUploaded("target-a", "dir/1.webp", "content-hash-1");
    await cm1.save();

    // Reload from disk in a fresh CacheManager instance
    const cm2 = new CacheManager(
      { enabled: true, dir: tmpDir, skipCompressIfRemoteExists: false },
      tmpDir,
      "silent",
    );
    await cm2.init();

    const item = await cm2.getCompressionCache("src-hash-1", "opt-hash-1");
    expect(item).toBeDefined();
    expect(item?.files).toHaveLength(1);
    expect(await cm2.readBlob("abc123.webp")).toEqual(blob);

    // Source content change automatically misses cache
    expect(await cm2.getCompressionCache("src-hash-2", "opt-hash-1")).toBeUndefined();

    // Per-target upload ledger isolation
    expect(await cm2.isUploaded("target-a", "dir/1.webp", "content-hash-1")).toBe(true);
    expect(await cm2.isUploaded("target-a", "dir/1.webp", "different-hash")).toBe(false);
    expect(await cm2.isUploaded("target-b", "dir/1.webp", "content-hash-1")).toBe(false);
  });

  it("acts as a clean no-op when cache is disabled", async () => {
    const cm = new CacheManager(
      { enabled: false, dir: tmpDir, skipCompressIfRemoteExists: false },
      tmpDir,
      "silent",
    );
    await cm.init();
    await cm.writeBlob("x.webp", new Uint8Array([1, 2]));
    cm.markAsUploaded("t", "k", "h");
    await cm.save();

    expect(await cm.readBlob("x.webp")).toBeNull();
    expect(await cm.isUploaded("t", "k", "h")).toBe(false);
  });

  it("evicts expired and oversized entries without deleting shared blobs", async () => {
    const cache = new CacheManager(
      {
        enabled: true,
        skipCompressIfRemoteExists: false,
        maxAgeMs: 60_000,
        maxBytes: 4,
      },
      tmpDir,
      "silent",
    );
    await cache.init();
    const now = Date.now();
    async function store(source: string, value: string, age: number) {
      const bytes = Buffer.from(value);
      const blobKey = `${md5(bytes)}.png`;
      await cache.writeBlob(blobKey, bytes);
      cache.setCompressionCache({
        sourceHash: source,
        optionsHash: "recipe",
        sourceSize: 99,
        sourceMime: "image/png",
        updatedAt: now - age,
        files: [{ blobKey, size: bytes.length, ext: ".png", mime: "image/png", isOriginal: false }],
      });
      return blobKey;
    }
    const shared = await store("expired", "abcd", 90_000);
    const old = await store("old", "efgh", 1_000);
    await store("new", "abcd", 10);
    await store("newer", "abcd", 0);
    await cache.save();
    expect(await cache.getCompressionCache("expired", "recipe")).toBeUndefined();
    expect(await cache.getCompressionCache("old", "recipe")).toBeUndefined();
    expect(await cache.getCompressionCache("new", "recipe")).toBeDefined();
    expect(await cache.getCompressionCache("newer", "recipe")).toBeDefined();
    expect(await cache.readBlob(old)).toBeNull();
    expect(await cache.readBlob(shared)).not.toBeNull();
  });

  it("does not trust a stale or unknown upload identity", async () => {
    const config = { enabled: true, skipCompressIfRemoteExists: true };
    const first = new CacheManager(config, tmpDir, "silent");
    await first.init();
    first.markAsUploaded("target", "one.png");
    first.markAsUploaded("target", "two.png", "version");
    expect(await first.isUploaded("target", "one.png", "new-content")).toBe(false);
    await first.save();
    const next = new CacheManager({ ...config, uploadTtlMs: 0 }, tmpDir, "silent");
    await next.init();
    expect(await next.isUploaded("target", "two.png", "version")).toBe(false);
  });
});
