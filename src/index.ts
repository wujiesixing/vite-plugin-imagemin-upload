import { resolve } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import type { Plugin as RollupPlugin } from "rollup";
import AssetRegistry, { type OutputPlan } from "./assets/AssetRegistry";
import AssetProcessor, { stripImageMetadata } from "./assets/AssetProcessor";
import type { ImageSource } from "./assets/AssetPlanner";
import CacheManager from "./CacheManager";
import { createBuildStats, reportBuildSummary } from "./reporter";
import resolveOptions from "./resolveOptions";
import { hashObject, PLUGIN_NAME } from "./utils";
import type { Options } from "./types";

export type {
  AssetType,
  AvifOptions,
  BaseUploadTarget,
  BuildStats,
  CacheFile,
  CacheItem,
  CacheOptions,
  CompressedVariant,
  CompressionOutcome,
  CompressOptions,
  CompressRule,
  CustomUploadTarget,
  Gif2WebpOptions,
  ImageminPluginMap,
  JpegRecompressOptions,
  LogLevel,
  ModernFormat,
  Options,
  OSSUploadTarget,
  S3UploadTarget,
  UploadFileMeta,
  UploadTarget,
  UploadTargetStats,
  UploadStrategy,
  UploadPolicy,
} from "./types";
export { clearImageCache } from "./CacheManager";

export function imageminUpload(userOptions: Options = {}): Plugin {
  const options = resolveOptions(userOptions);
  const target = options.primaryTarget;
  const registry = new AssetRegistry(
    options,
    hashObject({
      compress: userOptions.compress,
      cdn: target && [target.baseURL, target.dir, target.preservePath],
    }),
  );
  let enabled = false;
  let base = "/";
  let publicDir = "";
  let outDir = "";
  let emitsAssets = true;
  let cache: CacheManager;
  let processor: AssetProcessor | undefined;
  let publicSources: ImageSource[] = [];
  const legacyPlans: OutputPlan[] = [];
  let legacyConfig: ResolvedConfig | undefined;

  // Legacy creates all SystemJS outputs first, followed by their ES counterparts.
  // Read the output array at render time: legacy may configure it after us.
  function pairedLegacy(format: string) {
    const output = legacyConfig?.build.rollupOptions.output;
    return (
      format === "system" && Array.isArray(output) && output.some((o) => o.format !== "system")
    );
  }

  // Vite runs rollupOptions plugins after build-html but before user post
  // plugins. Capture only the plan here, before legacy removes shared assets.
  // Do not retain the legacy buffers or schedule upload/encoding twice.
  const legacyBridge: RollupPlugin = {
    name: `${PLUGIN_NAME}:legacy-plan`,
    async generateBundle(output, bundle) {
      if (!processor || !pairedLegacy(output.format)) return;
      const start = performance.now();
      const plan = await registry.plan(bundle, base);
      legacyPlans.push(plan);
      if (options.primaryTarget) {
        stripImageMetadata(
          bundle,
          new Set(plan.sources.filter((s) => s.type === "asset").map((s) => s.filename)),
        );
      }
      processor.stats.processingMs += performance.now() - start;
    },
  };

  return {
    name: PLUGIN_NAME,
    apply: "build",
    // Normal generateBundle order on a post plugin: after vite:build-html,
    // but before vite:manifest and vite:ssr-manifest snapshot the bundle.
    enforce: "post",
    config(config, { mode }) {
      enabled =
        options.modes.includes(mode) &&
        (options.compressEnabled || options.uploadTargets.length > 0);
      if (!enabled) return;
      const experimental = (config.experimental ??= {});
      const previous = experimental.renderBuiltUrl;
      experimental.renderBuiltUrl = (filename, context) => {
        if (context.type === "public" && !publicDir) return previous?.(filename, context);
        return (
          registry.capture(
            { filename, type: context.type, hostType: context.hostType, ssr: context.ssr },
            base,
          ) ?? previous?.(filename, context)
        );
      };
      return { build: { rollupOptions: { plugins: [legacyBridge] } } };
    },
    configResolved(config) {
      if (!enabled) return;
      legacyConfig =
        !config.build.ssr && config.plugins?.some((p) => p.name === "vite:legacy-post-process")
          ? config
          : undefined;
      base = config.base;
      emitsAssets = config.build.emitAssets ?? (!config.build.ssr || !!config.build.ssrEmitAssets);
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.build.copyPublicDir !== false && emitsAssets ? config.publicDir : "";
      cache = new CacheManager(options.cache, config.root, options.logLevel);
    },
    async buildStart() {
      if (!enabled) return;
      processor?.dispose();
      registry.clear();
      legacyPlans.length = 0;
      publicSources = [];
      const stats = createBuildStats();
      await cache.init();
      stats.processingMs += performance.now() - stats.startedAt;
      processor = new AssetProcessor(options, cache, stats);
    },
    async generateBundle(output, bundle, isWrite) {
      if (!processor) return;
      publicSources = [];
      if (pairedLegacy(output.format)) {
        if (!legacyPlans.length)
          throw new Error(`[${PLUGIN_NAME}] Legacy output was not captured.`);
        return;
      }
      const start = performance.now();
      const shared = output.format !== "system" ? legacyPlans.shift() : undefined;
      const { sources } = await registry.plan(bundle, base, shared);
      publicSources = publicDir ? sources.filter((s) => s.type === "public") : [];
      try {
        await processor.processAssets(
          sources.filter((s) => s.type === "asset"),
          bundle,
          emitsAssets,
          (fileName, source) => this.emitFile({ type: "asset", fileName, source }),
          output,
        );
      } catch (error) {
        await cache.save();
        throw error;
      }
      // writeBundle persists both indexes once when public files are still pending.
      if (!isWrite || !publicSources.length) await cache.save();
      processor.stats.processingMs += performance.now() - start;
    },
    async writeBundle(output) {
      if (!processor || !publicDir || !publicSources.length) return;
      const start = performance.now();
      try {
        await processor.processPublic(publicSources, publicDir, resolve(output.dir ?? outDir));
      } finally {
        await cache.save();
        processor.stats.processingMs += performance.now() - start;
      }
    },
    closeBundle() {
      if (!processor) return;
      processor.dispose();
      reportBuildSummary(processor.stats, options.logLevel);
      processor = undefined;
    },
  };
}

export default imageminUpload;
