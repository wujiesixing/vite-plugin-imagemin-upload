import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import CacheManager from "../src/CacheManager";
import CompressHandler from "../src/CompressHandler";
import { md5 } from "../src/utils";

const EXAMPLE_ASSETS = resolve(process.cwd(), "tests/fixtures/assets");

// Valid minimal AVIF header bytes (1x1 AVIF) for testing custom AVIF plugin pipeline
const SAMPLE_AVIF_BYTES = Buffer.from(
  "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAAB0AAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgQ0MAAAAABNjb2xybmNseAABAA0ABoAAAAAXaXBtYQAAAAAAAAABAAEEAQKDBAAAACVtZGF0EgAKCBgANogQEAwgMg8f8D///8WfhwB8+ErK42A=",
  "base64",
);

describe("CompressHandler (real imagemin binaries)", () => {
  let tmpDir: string;
  let cacheManager: CacheManager;
  let handler: CompressHandler;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(os.tmpdir(), "imagemin-upload-compress-"));
    cacheManager = new CacheManager(
      { enabled: true, dir: tmpDir, skipCompressIfRemoteExists: false },
      tmpDir,
      "silent",
    );
    await cacheManager.init();
    handler = new CompressHandler(4, cacheManager, "silent");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("compresses real JPEG to smaller JPEG + WebP and hits disk cache on 2nd run", async () => {
    const jpgBuf = new Uint8Array(await readFile(join(EXAMPLE_ASSETS, "5.jpg")));
    const pluginMap = {
      mozjpeg: { progressive: true, quality: 75 },
      webp: { method: 4, quality: 75 },
    };

    const first = await handler.compress("assets/5-hash.jpg", jpgBuf, pluginMap);
    expect(first.fromCache).toBe(false);
    expect(first.sourceMime).toBe("image/jpeg");

    const jpgVariant = first.variants.find((v) => v.filename === "assets/5-hash.jpg");
    const webpVariant = first.variants.find((v) => v.filename === "assets/5-hash.webp");
    expect(jpgVariant).toBeDefined();
    expect(webpVariant).toBeDefined();
    expect(webpVariant?.mime).toBe("image/webp");
    expect(jpgVariant!.size).toBeLessThanOrEqual(jpgBuf.byteLength);
    expect(webpVariant!.size).toBeLessThan(jpgBuf.byteLength);

    await cacheManager.save();

    // 2nd run with fresh CacheManager reloads from disk cache!
    const cm2 = new CacheManager(
      { enabled: true, dir: tmpDir, skipCompressIfRemoteExists: false },
      tmpDir,
      "silent",
    );
    await cm2.init();
    const handler2 = new CompressHandler(4, cm2, "silent");

    const second = await handler2.compress("assets/5-hash.jpg", jpgBuf, pluginMap);
    expect(second.fromCache).toBe(true);
    expect(second.variants).toHaveLength(2);
    expect(second.variants.find((v) => v.filename === "assets/5-hash.webp")?.buffer).toEqual(
      webpVariant!.buffer,
    );
  });

  it("compresses real PNG to smaller PNG + WebP", async () => {
    const pngBuf = new Uint8Array(await readFile(join(EXAMPLE_ASSETS, "6.png")));
    const result = await handler.compress("assets/6-hash.png", pngBuf, {
      pngquant: { speed: 4, quality: [0.65, 0.8] },
      webp: { method: 4, quality: 80 },
    });

    expect(result.fromCache).toBe(false);
    expect(result.sourceMime).toBe("image/png");
    expect(result.variants.map((v) => v.ext).sort()).toEqual([".png", ".webp"]);
    const webp = result.variants.find((v) => v.ext === ".webp")!;
    expect(webp.size).toBeLessThan(pngBuf.byteLength);
  });

  it("compresses real SVG with svgo without generating WebP", async () => {
    const svgBuf = new Uint8Array(await readFile(join(EXAMPLE_ASSETS, "7.svg")));
    const result = await handler.compress("assets/7-hash.svg", svgBuf, {
      svgo: true,
    });

    expect(result.sourceMime).toBe("image/svg+xml");
    expect(result.variants).toHaveLength(1);
    expect(result.variants[0].filename).toBe("assets/7-hash.svg");
    expect(result.variants[0].size).toBeLessThanOrEqual(svgBuf.byteLength);
  });

  it("supports custom AVIF plugin function alongside primary and WebP variants", async () => {
    const jpgBuf = new Uint8Array(await readFile(join(EXAMPLE_ASSETS, "5.jpg")));
    const result = await handler.compress("assets/5-avif.jpg", jpgBuf, {
      mozjpeg: { quality: 80 },
      webp: { method: 4, quality: 80 },
      avif: async () => SAMPLE_AVIF_BYTES,
    });

    expect(result.variants.map((v) => v.ext).sort()).toEqual([".avif", ".jpg", ".webp"]);
    const avif = result.variants.find((v) => v.ext === ".avif")!;
    expect(avif.mime).toBe("image/avif");
    expect(avif.filename).toBe("assets/5-avif.avif");
  });

  it("throws a helpful error when avif: true is used without an installed AVIF plugin", async () => {
    const jpgBuf = new Uint8Array(await readFile(join(EXAMPLE_ASSETS, "5.jpg")));
    await expect(
      handler.compress("assets/5-missing-avif.jpg", jpgBuf, {
        avif: true,
      }),
    ).rejects.toThrow(/imagemin-avif/);
  });

  it("shares concurrent encodes, remaps names, and repairs same-length blob corruption", async () => {
    const input = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><!--long input--></svg>');
    const output = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    let calls = 0;
    const plugins = [
      async () => {
        calls++;
        return output;
      },
    ];
    const tasks = Array.from({ length: 32 }, (_, i) =>
      handler.compress(`dir/${i}.svg`, input, { plugins }),
    );
    const results = await Promise.all(tasks);
    expect(calls).toBe(1);
    results.forEach((result, i) => expect(result.variants[0].filename).toBe(`dir/${i}.svg`));
    await cacheManager.save();

    const key = `${md5(output)}.svg`;
    await writeFile(cacheManager.blobPath(key), Buffer.alloc(output.length));
    const repaired = await handler.compress("repaired.svg", input, { plugins });
    expect(calls).toBe(2);
    expect(repaired.fromCache).toBe(false);
    expect(Buffer.from((await cacheManager.readBlob(key))!)).toEqual(output);

    const changed = new CacheManager(
      {
        enabled: true,
        version: "different",
        skipCompressIfRemoteExists: false,
      },
      tmpDir,
      "silent",
    );
    await changed.init();
    const next = new CompressHandler(1, changed, "silent");
    expect((await next.compress("other.svg", input, { plugins })).fromCache).toBe(false);
    expect(calls).toBe(3);
  });

  it("repairs only the damaged format and reuses the JPEG across WebP changes", async () => {
    const input = await readFile(join(EXAMPLE_ASSETS, "5.jpg"));
    const jpeg = { mozjpeg: { quality: 80, progressive: true } };
    const both = { ...jpeg, webp: { quality: 80, method: 6 } };
    const first = await handler.compress("a.jpg", input, both);
    expect(first.encodedFormats).toBe(2);
    const webp = first.variants.find((f) => f.ext === ".webp")!;
    await rm(cacheManager.blobPath(`${md5(webp.buffer)}.webp`));
    const repaired = await handler.compress("b.jpg", input, both);
    expect(repaired).toMatchObject({ encodedFormats: 1, reusedFormats: 1 });
    expect(repaired.variants.find((f) => f.ext === ".webp")?.buffer).toEqual(webp.buffer);
    const disabled = await handler.compress("a.jpg", input, jpeg);
    expect(disabled).toMatchObject({ encodedFormats: 0, reusedFormats: 1 });
    expect(disabled.variants).toHaveLength(1);
    const changed = await handler.compress("a.jpg", input, { ...jpeg, webp: { quality: 92 } });
    expect(changed).toMatchObject({ encodedFormats: 1, reusedFormats: 1 });
    const extended = await handler.compress("a.jpg", input, {
      ...both,
      avif: async () => SAMPLE_AVIF_BYTES,
    });
    expect(extended).toMatchObject({ encodedFormats: 1, reusedFormats: 2 });
    expect(extended.variants.map((f) => f.ext).sort()).toEqual([".avif", ".jpg", ".webp"]);
  });
});
