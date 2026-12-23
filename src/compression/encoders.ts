import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "imagemin";
import { avifPreset, qualityToAvifQuantizer } from "../options/defaults";
import type { AvifOptions, ImageminPluginMap } from "../types";

const packages = {
  gifsicle: "imagemin-gifsicle",
  jpegRecompress: "imagemin-jpeg-recompress",
  jpegtran: "imagemin-jpegtran",
  mozjpeg: "imagemin-mozjpeg",
  optipng: "imagemin-optipng",
  pngquant: "imagemin-pngquant",
  svgo: "imagemin-svgo",
  webp: "imagemin-webp",
  gif2webp: "imagemin-gif2webp",
  zopfli: "imagemin-zopfli",
} as const;
type Encoder = keyof typeof packages;
const primaryByMime: Record<string, Encoder[]> = {
  "image/jpeg": ["mozjpeg", "jpegtran", "jpegRecompress"],
  "image/png": ["pngquant", "optipng", "zopfli"],
  "image/gif": ["gifsicle"],
  "image/svg+xml": ["svgo"],
  "image/webp": ["webp"],
};
const avifPackages = ["imagemin-avif", "@vheemstra/imagemin-avifenc"];
const resolvePackage = createRequire(import.meta.url).resolve;
const versions = new Map<string, string>();

function version(name: string) {
  if (!versions.has(name)) {
    let version = "unavailable";
    try {
      let dir = dirname(resolvePackage(name));
      for (let i = 0; i < 3; i++, dir = dirname(dir)) {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
          if (pkg.name === name) {
            version = pkg.version;
            break;
          }
        } catch {
          /* Some packages expose a file under dist/ or src/. */
        }
      }
    } catch {
      /* Optional encoders are checked only when actually needed. */
    }
    versions.set(name, version);
  }
  return `${name}@${versions.get(name)}`;
}

/** Installed versions, not semver ranges. This does not execute the encoders. */
export function encoderVersions(options: ImageminPluginMap) {
  const ids = [version("imagemin")];
  for (const key of Object.keys(packages) as Encoder[]) {
    if (options[key]) ids.push(version(packages[key]));
  }
  if (options.avif && typeof options.avif !== "function") ids.push(...avifPackages.map(version));
  return ids;
}

interface Job {
  kind: "primary" | "webp" | "avif" | "custom";
  plugins: Plugin[];
}

// Native import() works for ESM-only imagemin dependencies in both published
// entry points. Only instantiate plugins for a cache miss of the matching MIME.
async function plugin(name: string, options: unknown): Promise<Plugin> {
  const { default: factory } = await import(name);
  return factory(options === true ? {} : options);
}

async function avifPlugin(value: true | AvifOptions | Plugin): Promise<Plugin> {
  if (typeof value === "function") return value;
  const options: AvifOptions = value === true ? avifPreset(80) : { speed: 4, ...value };
  if (
    options.quality &&
    options.min === undefined &&
    options.max === undefined &&
    !options.lossless
  ) {
    Object.assign(options, qualityToAvifQuantizer(options.quality));
  }
  for (const name of avifPackages) {
    try {
      return await plugin(name, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error(
    "AVIF requires imagemin-avif, @vheemstra/imagemin-avifenc or a custom avif plugin.",
  );
}

export async function buildJobs(mime: string, options: ImageminPluginMap): Promise<Job[]> {
  const jobs: Job[] = [];
  const keys = (primaryByMime[mime] ?? []).filter((key) => options[key]);
  if (keys.length) {
    // imagemin.buffer chains same-format encoders sequentially.
    const plugins = await Promise.all(keys.map((key) => plugin(packages[key], options[key])));
    jobs.push({ kind: "primary", plugins });
  }
  if (mime === "image/png" || mime === "image/jpeg") {
    if (options.webp)
      jobs.push({ kind: "webp", plugins: [await plugin(packages.webp, options.webp)] });
    if (options.avif) jobs.push({ kind: "avif", plugins: [await avifPlugin(options.avif)] });
  }
  if (mime === "image/gif" && options.gif2webp) {
    jobs.push({ kind: "webp", plugins: [await plugin(packages.gif2webp, options.gif2webp)] });
  }
  for (const custom of options.plugins ?? []) {
    jobs.push({ kind: "custom", plugins: [custom] });
  }
  return jobs;
}
