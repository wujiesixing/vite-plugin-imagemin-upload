import type { AssetType, CompressRule, Gif2WebpOptions, ResolvedGlobalCompress } from "../types";

export const defaultImages = /\.(jpe?g|png|gif)$/i;
export const supportedImages = /\.(jpe?g|png|gif|svg|webp|avif)$/i;

export function qualityToAvifQuantizer(quality: number) {
  const q = Math.round(((100 - quality) / 100) * 63);
  return { min: Math.max(0, q - 4), max: Math.min(63, q + 4) };
}

export function avifPreset(quality: number) {
  return quality === 100
    ? { lossless: true, speed: 4 }
    : { speed: 4, quality, ...qualityToAvifQuantizer(quality) };
}

export function webpPreset(quality: number) {
  return quality === 100 ? { lossless: 9 } : { method: 6, quality };
}

export function gifPreset(quality: number): Gif2WebpOptions {
  return {
    method: 6,
    minimize: true,
    multiThreading: true,
    ...(quality === 100 ? {} : { lossy: true, quality }),
  };
}

// Keep the v2.5 encoder settings. Parallelism and reuse, not lower effort,
// are the performance knobs. SVG and existing modern images are opt-in.
export function buildDefaultRules(
  { quality, progressive, interlaced, webp, avif }: ResolvedGlobalCompress,
  type: AssetType = "asset",
): CompressRule[] {
  const modern = {
    ...(webp && { webp: webpPreset(quality) }),
    ...(avif && { avif: avifPreset(quality) }),
  };
  return [
    {
      type,
      filter: /\.jpe?g$/i,
      options: {
        ...(quality === 100
          ? { jpegtran: { progressive } }
          : { mozjpeg: { progressive, quality } }),
        ...modern,
      },
    },
    {
      type,
      filter: /\.png$/i,
      options: {
        ...(quality === 100
          ? { optipng: { optimizationLevel: 7, interlaced } }
          : { pngquant: { speed: 1, quality: [quality / 100, 1] as [number, number] } }),
        ...modern,
      },
    },
    {
      type,
      filter: /\.gif$/i,
      options: {
        gifsicle: { optimizationLevel: 3, interlaced },
        ...(webp && { gif2webp: gifPreset(quality) }),
      },
    },
  ];
}
