import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CacheManager from "../src/CacheManager";
import { createBuildStats } from "../src/reporter";
import resolveOptions from "../src/resolveOptions";
import UploadManager from "../src/UploadManager";

import type { CompressedVariant } from "../src/types";

function makeVariant(filename: string, data = "img-bytes"): CompressedVariant {
  const buf = new Uint8Array(Buffer.from(data));
  return {
    filename,
    ext: filename.endsWith(".webp") ? ".webp" : ".jpg",
    mime: filename.endsWith(".webp") ? "image/webp" : "image/jpeg",
    size: buf.byteLength,
    isOriginal: false,
    buffer: buf,
  };
}

describe("UploadManager", () => {
  let tmpDir: string;
  let cacheManager: CacheManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(os.tmpdir(), "imagemin-upload-uploader-"));
    cacheManager = new CacheManager(
      { enabled: true, dir: tmpDir, skipCompressIfRemoteExists: true },
      tmpDir,
      "silent",
    );
    await cacheManager.init();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("uploads concurrently to multiple targets and caches HEAD-existing & PUT-uploaded files", async () => {
    const storeA = new Map<string, Uint8Array>();
    const storeB = new Map<string, Uint8Array>();
    // Pre-seed storeB with an already existing remote file
    storeB.set("app/images/1-hash.webp", new Uint8Array([1, 2, 3]));

    const existsA = vi.fn(async (key: string) => storeA.has(key));
    const uploadA = vi.fn(async (key: string, buf: Uint8Array) => {
      storeA.set(key, buf);
    });
    const existsB = vi.fn(async (key: string) => storeB.has(key));
    const uploadB = vi.fn(async (key: string, buf: Uint8Array) => {
      storeB.set(key, buf);
    });

    const resolved = resolveOptions({
      upload: [
        {
          type: "custom",
          name: "cdn-a",
          baseURL: "https://cdn-a.example.com",
          dir: "app/images",
          exists: existsA,
          upload: uploadA,
        },
        {
          type: "custom",
          name: "cdn-b",
          dir: "app/images",
          exists: existsB,
          upload: uploadB,
        },
      ],
    });

    const manager = new UploadManager(resolved.uploadTargets, 4, 1, cacheManager, "silent");

    const stats1 = createBuildStats();
    const variant = makeVariant("assets/1-hash.webp", "webp-content");
    await manager.uploadVariant(variant, stats1);

    expect(uploadA).toHaveBeenCalledTimes(1);
    expect(uploadA.mock.calls[0][0]).toBe("app/images/1-hash.webp");
    expect(uploadB).toHaveBeenCalledTimes(0); // Already existed on B!
    expect(stats1.uploads.get("cdn-a")?.uploaded).toBe(1);
    expect(stats1.uploads.get("cdn-b")?.skippedRemote).toBe(1);

    // 2nd run: BOTH targets should hit local cache with ZERO remote HEAD/PUT calls!
    const stats2 = createBuildStats();
    await manager.uploadVariant(variant, stats2);
    expect(existsA).toHaveBeenCalledTimes(1);
    expect(existsB).toHaveBeenCalledTimes(1);
    expect(uploadA).toHaveBeenCalledTimes(1);
    expect(stats2.uploads.get("cdn-a")?.skippedCache).toBe(1);
    expect(stats2.uploads.get("cdn-b")?.skippedCache).toBe(1);
  });

  it("retries transient upload failures and never marks permanent failures as uploaded", async () => {
    let transientCount = 0;
    const resolved = resolveOptions({
      upload: [
        {
          type: "custom",
          name: "flaky",
          dir: "img",
          exists: async () => false,
          upload: async () => {
            transientCount += 1;
            if (transientCount < 2) throw new Error("network reset");
          },
        },
        {
          type: "custom",
          name: "broken",
          dir: "img",
          exists: async () => false,
          upload: async () => {
            throw new Error("503 unavailable");
          },
        },
      ],
      uploadRetries: 2,
    });

    const manager = new UploadManager(resolved.uploadTargets, 4, 2, cacheManager, "silent");

    const stats = createBuildStats();
    const variant = makeVariant("assets/retry.jpg");
    await manager.uploadVariant(variant, stats);

    expect(stats.uploads.get("flaky")?.uploaded).toBe(1);
    expect(stats.uploads.get("broken")?.failed).toBe(1);

    // Verify broken target was NOT cached as uploaded
    const brokenTarget = resolved.uploadTargets[1];
    expect(await cacheManager.isUploaded(brokenTarget.targetHash, "img/retry.jpg")).toBe(false);
  });

  it("supports CI cold-cache remote-skip only when every variant exists on every target", async () => {
    const remote = new Set(["dir/1-abc.jpg", "dir/1-abc.webp"]);
    const existsSpy = vi.fn(async (key: string) => remote.has(key));

    const resolved = resolveOptions({
      upload: {
        type: "custom",
        name: "s3-mock",
        baseURL: "https://cdn.example.com",
        dir: "dir",
        exists: existsSpy,
        upload: async () => {},
      },
    });

    const manager = new UploadManager(resolved.uploadTargets, 4, 0, cacheManager, "silent");

    const stats = createBuildStats();
    expect(
      await manager.checkAllExistRemotely(["assets/1-abc.jpg", "assets/1-abc.webp"], stats),
    ).toBe(true);
    expect(stats.uploads.get("s3-mock")?.skippedRemote).toBe(2);

    // Missing avif -> must return false so compression runs
    expect(
      await manager.checkAllExistRemotely(
        ["assets/1-abc.jpg", "assets/1-abc.webp", "assets/1-abc.avif"],
        stats,
      ),
    ).toBe(false);
  });

  it("uses one HEAD per missing key and honors overwrite without a HEAD", async () => {
    const exists = vi.fn(async () => false);
    const upload = vi.fn(async () => {});
    const target = {
      type: "custom" as const,
      dir: "img",
      baseURL: "https://cdn.invalid",
      exists,
      upload,
    };
    const files = ["assets/a.jpg", "assets/a.webp"];
    for (const overwrite of [false, true]) {
      const { uploadTargets } = resolveOptions({ upload: { ...target, overwrite } });
      const manager = new UploadManager(uploadTargets, 2, 0, cacheManager, "silent");
      const stats = createBuildStats();
      expect(await manager.checkAllExistRemotely(files, stats)).toBe(false);
      await Promise.all(
        files.map((filename) => manager.uploadVariant(makeVariant(filename), stats)),
      );
      expect(exists).toHaveBeenCalledTimes(2);
      expect(upload).toHaveBeenCalledTimes(overwrite ? 4 : 2);
    }
  });

  it("never treats an authorization error as an absent object", async () => {
    const exists = vi.fn(async () => {
      throw Object.assign(new Error("denied"), { status: 403 });
    });
    const upload = vi.fn(async () => {});
    const { uploadTargets } = resolveOptions({
      upload: { type: "custom", dir: "img", baseURL: "https://cdn.invalid", exists, upload },
    });
    const manager = new UploadManager(uploadTargets, 2, 2, cacheManager, "silent");
    await expect(manager.checkAllExistRemotely(["a.jpg"], createBuildStats())).rejects.toThrow(
      "denied",
    );
    expect(exists).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
    expect(await cacheManager.isUploaded(uploadTargets[0].targetHash, "img/a.jpg")).toBe(false);
  });
});
