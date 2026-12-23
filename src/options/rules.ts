import { createFilter, type FilterPattern } from "@rollup/pluginutils";
import type {
  AssetType,
  CompiledCompressRule,
  CompressRule,
  ImageminPluginMap,
  ModernFormat,
  ResolvedGlobalCompress,
  ResourceQueryOptions,
} from "../types";
import { avifPreset, gifPreset, webpPreset } from "./defaults";

function compilePattern(
  filter: FilterPattern | { include?: FilterPattern; exclude?: FilterPattern },
) {
  const { include, exclude } =
    filter && typeof filter === "object" && !(filter instanceof RegExp) && !Array.isArray(filter)
      ? (filter as { include?: FilterPattern; exclude?: FilterPattern })
      : { include: filter as FilterPattern, exclude: undefined };
  const included = createFilter(include, undefined, { resolve: false });
  const allowed = createFilter(undefined, exclude, { resolve: false });
  return (filename: string, _type: AssetType, original?: string) =>
    allowed(filename) &&
    (!original || allowed(original)) &&
    (included(filename) || !!(original && included(original)));
}

export function compileRule(rule: CompressRule): CompiledCompressRule {
  const types = rule.type && (Array.isArray(rule.type) ? rule.type : [rule.type]);
  const test = typeof rule.filter === "function" ? rule.filter : compilePattern(rule.filter);
  return {
    match: (file, type, original) => (!types || types.includes(type)) && test(file, type, original),
    options: rule.options ?? {},
  };
}

export function matchCompressRule(
  rules: readonly CompiledCompressRule[],
  filename: string,
  type: AssetType,
  original?: string,
) {
  return rules.find((rule) => rule.match(filename, type, original));
}

export function canConvertToFormat(filename: string, format: ModernFormat): boolean {
  return format === "webp"
    ? /\.(jpe?g|png|gif)$/i.test(filename)
    : /\.(jpe?g|png)$/i.test(filename);
}

export function getEnabledModernFormats(
  plugins: false | ImageminPluginMap,
  filename: string,
): ModernFormat[] {
  if (!plugins) return [];
  const formats: ModernFormat[] = [];
  if (plugins.avif && canConvertToFormat(filename, "avif")) formats.push("avif");
  const webp = /\.gif$/i.test(filename) ? plugins.gif2webp : plugins.webp;
  if (webp && canConvertToFormat(filename, "webp")) formats.push("webp");
  return formats;
}

function settings<T extends object>(value: T | boolean | undefined) {
  return typeof value === "object" ? value : {};
}

/** Derive a new map per reference. Never mutate a compiled rule shared by other files. */
export function resolveEffectivePluginMap(
  base: false | ImageminPluginMap,
  query: ResourceQueryOptions,
  filename: string,
  defaults: ResolvedGlobalCompress,
): false | ImageminPluginMap {
  if (!base || query.compress === false) return false;
  const map = { ...base };
  const quality = query.quality ?? defaults.quality;
  const progressive = query.progressive ?? defaults.progressive;
  const interlaced = query.interlaced ?? defaults.interlaced;

  if (query.quality !== undefined) {
    if (quality === 100) {
      if (map.mozjpeg || map.jpegRecompress) {
        delete map.mozjpeg;
        delete map.jpegRecompress;
        map.jpegtran = { progressive, ...settings(map.jpegtran) };
      }
      if (map.pngquant) {
        delete map.pngquant;
        map.optipng = { optimizationLevel: 7, interlaced, ...settings(map.optipng) };
      }
    } else {
      if (map.jpegtran && !map.mozjpeg && defaults.quality === 100) {
        delete map.jpegtran;
        map.mozjpeg = { progressive };
      }
      if (map.optipng && !map.pngquant && defaults.quality === 100) {
        delete map.optipng;
        map.pngquant = true;
      }
      if (map.mozjpeg) map.mozjpeg = { ...settings(map.mozjpeg), quality };
      if (map.pngquant) {
        map.pngquant = { speed: 1, ...settings(map.pngquant), quality: [quality / 100, 1] };
      }
    }
    if (map.webp) {
      const opts = map.webp === true ? {} : { ...map.webp };
      delete opts.lossless;
      delete opts.quality;
      if (quality === 100) delete opts.method;
      map.webp = { ...webpPreset(quality), ...opts };
    }
    if (map.gif2webp) {
      const opts = map.gif2webp === true ? {} : { ...map.gif2webp };
      delete opts.lossy;
      delete opts.quality;
      map.gif2webp = { ...gifPreset(quality), ...opts };
    }
    if (map.avif && typeof map.avif !== "function") {
      const opts = map.avif === true ? {} : { ...map.avif };
      delete opts.quality;
      delete opts.min;
      delete opts.max;
      delete opts.lossless;
      map.avif = { ...avifPreset(quality), ...opts };
    }
  }
  if (query.progressive !== undefined) {
    if (map.mozjpeg) map.mozjpeg = { ...settings(map.mozjpeg), progressive };
    if (map.jpegtran) map.jpegtran = { ...settings(map.jpegtran), progressive };
  }
  if (query.interlaced !== undefined) {
    if (map.gifsicle) map.gifsicle = { ...settings(map.gifsicle), interlaced };
    if (map.optipng) map.optipng = { ...settings(map.optipng), interlaced };
  }

  const enableWebp = query.webp;
  if (enableWebp === false || /\.(svg|avif)$/i.test(filename)) {
    delete map.webp;
    delete map.gif2webp;
  } else if (/\.gif$/i.test(filename)) {
    if ((enableWebp || map.webp) && !map.gif2webp) map.gif2webp = gifPreset(quality);
    delete map.webp;
  } else if (enableWebp && !map.webp && canConvertToFormat(filename, "webp")) {
    map.webp = webpPreset(quality);
  }
  const enableAvif = query.avif;
  if (enableAvif === false || !canConvertToFormat(filename, "avif")) delete map.avif;
  else if (enableAvif && !map.avif) map.avif = avifPreset(quality);
  return map;
}
