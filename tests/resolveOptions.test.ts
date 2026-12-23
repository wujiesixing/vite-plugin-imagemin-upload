import { describe, expect, it } from "vitest";

import resolveOptions, {
  getEnabledModernFormats,
  matchCompressRule,
  resolveEffectivePluginMap,
} from "../src/resolveOptions";

describe("resolveOptions", () => {
  it("provides highest-quality default compression presets", () => {
    const opts = resolveOptions();
    expect(opts.modes).toEqual(["production"]);
    expect(opts.compressEnabled).toBe(true);
    expect(opts.globalCompress).toEqual({
      quality: 80,
      progressive: true,
      interlaced: true,
      webp: true,
      avif: false,
    });
    expect(opts.cache.enabled).toBe(true);
    expect(opts.cache.skipCompressIfRemoteExists).toBe(false);

    const pngRule = matchCompressRule(opts.rules, "assets/a.png", "asset");
    expect(pngRule?.options).toMatchObject({
      pngquant: { speed: 1, quality: [0.8, 1] },
      webp: { method: 6, quality: 80 },
    });

    const gifRule = matchCompressRule(opts.rules, "assets/a.gif", "asset");
    expect(gifRule?.options).toMatchObject({
      gifsicle: { optimizationLevel: 3, interlaced: true },
      gif2webp: {
        lossy: true,
        quality: 80,
        method: 6,
        minimize: true,
        multiThreading: true,
      },
    });
  });

  it("switches to highest-quality lossless defaults when quality === 100", () => {
    const opts = resolveOptions({ compress: { quality: 100, avif: true } });
    const jpgRule = matchCompressRule(opts.rules, "assets/a.jpg", "asset");
    expect(jpgRule?.options).toMatchObject({
      jpegtran: { progressive: true },
      webp: { lossless: 9 },
      avif: { lossless: true, speed: 4 },
    });
    const pngRule = matchCompressRule(opts.rules, "assets/a.png", "asset");
    expect(pngRule?.options).toMatchObject({
      optipng: { optimizationLevel: 7, interlaced: true },
      webp: { lossless: 9 },
    });
  });

  it("keeps public lossless and SVG/WebP opt-in independently of the asset quality", () => {
    const { rules } = resolveOptions({ compress: { quality: 73 } });
    expect(matchCompressRule(rules, "dir/a.jpg", "asset")?.options).toMatchObject({
      mozjpeg: { quality: 73, progressive: true },
      webp: { method: 6, quality: 73 },
    });
    expect(matchCompressRule(rules, "dir/a.jpg", "public")?.options).toEqual({
      jpegtran: { progressive: true },
      webp: { lossless: 9 },
    });
    expect(matchCompressRule(rules, "a.png", "public")?.options).toEqual({
      optipng: { optimizationLevel: 7, interlaced: true },
      webp: { lossless: 9 },
    });
    expect(matchCompressRule(rules, "a.gif", "public")?.options).toMatchObject({
      gifsicle: { optimizationLevel: 3, interlaced: true },
    });
    for (const type of ["asset", "public"] as const) {
      expect(matchCompressRule(rules, "icon.svg", type)).toBeUndefined();
      expect(matchCompressRule(rules, "photo.webp", type)).toBeUndefined();
    }
    const custom = resolveOptions({ compress: { publicQuality: 90 } });
    expect(matchCompressRule(custom.rules, "a.JPG", "public")?.options).toHaveProperty(
      "mozjpeg.quality",
      90,
    );
  });

  it("evaluates custom rules before default rules and respects asset type", () => {
    const opts = resolveOptions({
      compress: {
        rules: [
          {
            filter: { include: /hero/, exclude: /skip/ },
            type: "asset",
            options: { mozjpeg: { quality: 92 }, webp: false },
          },
          {
            filter: /raw\//,
            options: false,
          },
        ],
      },
    });

    const heroAsset = matchCompressRule(opts.rules, "assets/hero-123.jpg", "asset");
    expect(heroAsset?.options).toEqual({ mozjpeg: { quality: 92 }, webp: false });

    const heroPublic = matchCompressRule(opts.rules, "hero.jpg", "public");
    expect(heroPublic?.options).toHaveProperty("webp");

    const rawAsset = matchCompressRule(
      opts.rules,
      "assets/1-abc.png",
      "asset",
      "src/assets/raw/1.png",
    );
    expect(rawAsset?.options).toBe(false);
  });

  it("validates multi-target uploads and enables CI remote-skip when baseURL is set", () => {
    expect(() =>
      resolveOptions({
        upload: [
          {
            type: "custom",
            baseURL: "https://a.example.com",
            dir: "img",
            exists: async () => false,
            upload: async () => {},
          },
          {
            type: "custom",
            baseURL: "https://b.example.com",
            dir: "img",
            exists: async () => false,
            upload: async () => {},
          },
        ],
      }),
    ).toThrow(/Only one upload target/);

    expect(() =>
      resolveOptions({
        upload: {
          type: "custom",
          baseURL: "not-a-url",
          dir: "img",
          exists: async () => false,
          upload: async () => {},
        },
      }),
    ).toThrow(/Invalid baseURL/);

    const opts = resolveOptions({
      upload: [
        {
          type: "custom",
          name: "primary",
          baseURL: "https://cdn.example.com",
          dir: "app/img",
          exists: async () => false,
          upload: async () => {},
        },
        {
          type: "custom",
          name: "mirror",
          dir: "app/img",
          exists: async () => false,
          upload: async () => {},
        },
      ],
    });

    expect(opts.uploadTargets).toHaveLength(2);
    expect(opts.baseURL).toBe("https://cdn.example.com");
    expect(opts.primaryTarget?.resolvedName).toBe("primary");
    expect(opts.cache.skipCompressIfRemoteExists).toBe(true);
  });

  it("isolates query overrides per reference and never converts SVG to webp/avif", () => {
    const opts = resolveOptions();
    const jpgRule = matchCompressRule(opts.rules, "assets/1.jpg", "asset")!;

    const noWebp = resolveEffectivePluginMap(
      jpgRule.options,
      { webp: false, avif: true },
      "assets/1.jpg",
      opts.globalCompress,
    );
    expect(getEnabledModernFormats(noWebp, "assets/1.jpg")).toEqual(["avif"]);

    const secondReference = resolveEffectivePluginMap(
      jpgRule.options,
      {},
      "assets/1.jpg",
      opts.globalCompress,
    );
    expect(getEnabledModernFormats(secondReference, "assets/1.jpg")).toEqual(["webp"]);

    const svgMap = resolveEffectivePluginMap(
      { svgo: true },
      { webp: true, avif: true },
      "assets/icon.svg",
      opts.globalCompress,
    );
    expect(getEnabledModernFormats(svgMap, "assets/icon.svg")).toEqual([]);

    // Custom rule plugins must be preserved when query overrides quality
    const customAvifFn = async (buf: Uint8Array) => buf;
    const patched = resolveEffectivePluginMap(
      { zopfli: true, webp: { method: 6, quality: 80 }, avif: customAvifFn },
      { quality: 92 },
      "assets/custom.png",
      opts.globalCompress,
    );
    expect(patched).toMatchObject({
      zopfli: true,
      webp: { method: 6, quality: 92 },
    });
    expect(patched && typeof patched !== "boolean" && patched.avif).toBe(customAvifFn);
  });
});
