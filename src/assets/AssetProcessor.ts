import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { NormalizedOutputOptions, OutputBundle } from "rollup";
import type CacheManager from "../CacheManager";
import ImageInput from "../cache/ImageInput";
import type { VariantPlan } from "../compression/recipes";
import CompressHandler from "../CompressHandler";
import UploadManager from "../UploadManager";
import { drain, mapWithConcurrency } from "../concurrency";
import type { BuildStats, CompressedVariant, ResolvedOptions } from "../types";
import { cleanUrl, getErrorMessage, md5, PLUGIN_NAME } from "../utils";
import type { ImageSource } from "./AssetPlanner";

export function stripImageMetadata(bundle: OutputBundle, names: ReadonlySet<string>) {
  for (const file of Object.values(bundle)) {
    if (file.type !== "chunk") continue;
    const assets = file.viteMetadata?.importedAssets;
    assets?.forEach((name) => {
      if (names.has(cleanUrl(name))) assets.delete(name);
    });
  }
}

function within(directory: string, name: string) {
  const path = resolve(directory, name);
  const rel = relative(directory, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`[${PLUGIN_NAME}] Invalid public image path: ${name}`);
  }
  return path;
}

export default class AssetProcessor {
  private readonly compressor: CompressHandler;
  private readonly uploads: UploadManager;

  constructor(
    private readonly options: ResolvedOptions,
    private readonly cache: CacheManager,
    readonly stats: BuildStats,
  ) {
    this.compressor = new CompressHandler(options.compressConcurrency, cache, options.logLevel);
    this.uploads = new UploadManager(
      options.uploadTargets,
      options.uploadConcurrency,
      options.uploadRetries,
      cache,
      options.logLevel,
    );
  }

  private async encode(
    plans: VariantPlan[],
    input: ImageInput,
    source: ImageSource,
  ): Promise<CompressedVariant[]> {
    const original = source.original ?? source.filename;
    const copied = source.type === "public" ? source.filename : undefined;
    try {
      const result = await this.compressor.encode(input, plans, original, copied);
      for (const { filename: name } of plans) {
        if (name === copied) continue;
        if (!result.variants.some((file) => file.filename === name)) {
          throw new Error(`Missing required output ${name}.`);
        }
      }
      this.stats.encodedFormats += result.encodedFormats;
      this.stats.reusedFormats += result.reusedFormats;
      if (result.fromCache) this.stats.cacheHitCount++;
      else if (result.encodedFormats) this.stats.compressedCount++;
      const primary = plans.find((plan) => plan.format === "primary");
      if (primary) {
        this.stats.sourceBytes += result.sourceSize;
        this.stats.outputBytes +=
          result.variants.find((file) => file.filename === primary.filename)?.size ??
          result.sourceSize;
      }
      for (const file of result.variants) {
        if (file.filename === primary?.filename) continue;
        if (file.mime === "image/webp") this.stats.webpGenerated++;
        else if (file.mime === "image/avif") this.stats.avifGenerated++;
      }
      return result.variants;
    } catch (error) {
      this.stats.failedCompressCount++;
      throw new Error(
        `[${PLUGIN_NAME}] Compression of ${original} failed: ${getErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  async processAssets(
    sources: ImageSource[],
    bundle: OutputBundle,
    emitsAssets: boolean,
    emit: (name: string, bytes: Uint8Array) => void,
    naming: Pick<NormalizedOutputOptions, "assetFileNames" | "sanitizeFileName">,
  ) {
    const offloaded = new Set<string>();
    const { compressConcurrency, uploadConcurrency, primaryTarget, cache } = this.options;
    // A worker owns a source until its uploads finish. The two smaller pools
    // still overlap CPU and network work without retaining every output buffer.
    const limit = compressConcurrency + (this.uploads.hasTargets() ? uploadConcurrency : 0);
    await mapWithConcurrency(sources, limit, async (source) => {
      const file = bundle[source.filename];
      if (file?.type !== "asset") {
        if (!emitsAssets) return; // SSR references files emitted by the client build.
        throw new Error(`[${PLUGIN_NAME}] Referenced asset missing: ${source.filename}`);
      }
      this.stats.totalAssets++;
      const input = ImageInput.asset(
        file,
        naming,
        this.cache,
        this.stats,
        cache.fingerprint !== "content",
      );
      const stamp = this.uploads.hasTargets() ? await input.uploadFingerprint() : undefined;
      for (const output of source.outputs.values()) {
        if (!output.plugins && !this.uploads.hasTargets() && output.filename === source.filename)
          continue;
        const plans = this.compressor.recipes.variants(output.filename, output.plugins);
        const identities =
          stamp && new Map(plans.map((p) => [p.filename, md5(`${stamp}:${p.hash}`)]));
        let needed = plans;
        if (
          cache.skipCompressIfRemoteExists &&
          identities &&
          (!output.plugins || !output.plugins.plugins?.length)
        ) {
          const missing = await drain(
            plans.map((plan) =>
              this.uploads.needsUpload(
                plan.filename,
                this.stats,
                identities.get(plan.filename),
                input.hashed,
              ),
            ),
          );
          needed = plans.filter((_, i) => missing[i]);
        }
        if (!needed.length) {
          this.stats.remoteSkipCount++;
          continue;
        }
        const variants = await this.encode(needed, input, source);
        if (identities) {
          await drain(
            variants.map((v) =>
              this.uploads.uploadVariant(v, this.stats, identities.get(v.filename), input.hashed),
            ),
          );
        }
        if (!primaryTarget) {
          for (const variant of variants) {
            if (variant.filename === source.filename) file.source = variant.buffer;
            else emit(variant.filename, variant.buffer);
          }
        }
      }
      if (primaryTarget) offloaded.add(source.filename);
    });

    // No deletions until every required variant is confirmed. Update the
    // metadata before Vite generates both manifests, even on a remote-only hit.
    if (!offloaded.size) return;
    for (const name of offloaded) delete bundle[name];
    stripImageMetadata(bundle, offloaded);
  }

  async processPublic(sources: ImageSource[], publicDir: string, outDir: string) {
    if (resolve(publicDir) === resolve(outDir)) {
      throw new Error(`[${PLUGIN_NAME}] publicDir and outDir must be different.`);
    }
    await mapWithConcurrency(sources, this.options.compressConcurrency, async (source) => {
      this.stats.totalPublic++;
      const input = await ImageInput.publicFile(
        within(publicDir, source.filename),
        this.cache,
        this.stats,
        this.options.cache.fingerprint !== "content",
      );
      for (const output of source.outputs.values()) {
        if (!output.plugins && output.filename === source.filename) continue;
        const plans = this.compressor.recipes.variants(output.filename, output.plugins);
        const variants = await this.encode(plans, input, source);
        for (const variant of variants) {
          if (variant.isOriginal && variant.filename === source.filename) continue;
          if (variant.filename !== source.filename) {
            // Vite also copies unreferenced public files. Do not replace a
            // hand-authored sibling, e.g. public/logo.webp for public/logo.png.
            const existing = await stat(within(publicDir, variant.filename)).catch((error) => {
              if (error.code !== "ENOENT") throw error;
              return undefined;
            });
            if (existing) {
              if (variant.filename !== output.filename) continue;
              throw new Error(
                `[${PLUGIN_NAME}] Public recipe would overwrite ${variant.filename}.`,
              );
            }
          }
          const path = within(outDir, variant.filename);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, variant.buffer);
        }
      }
    });
  }

  dispose() {
    this.uploads.dispose();
  }
}
