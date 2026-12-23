import { availableParallelism } from "node:os";
import { buildDefaultRules } from "./options/defaults";
import { compileRule } from "./options/rules";
import { hashObject, isURL, PLUGIN_NAME } from "./utils";
import type { Options, ResolvedOptions, ResolvedUploadTarget, UploadTarget } from "./types";

export { buildDefaultRules, qualityToAvifQuantizer } from "./options/defaults";
export * from "./options/rules";

function integer(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`[${PLUGIN_NAME}] Invalid ${name}: ${value}.`);
  }
  return value;
}

function destination(target: UploadTarget, name: string) {
  // Never serialize credentials, clients or request handlers into cache metadata.
  switch (target.type) {
    case "s3": {
      if (!target.put.Bucket || target.put.Bucket !== target.head.Bucket) {
        throw new Error(`[${PLUGIN_NAME}] S3 HEAD and PUT must use the same bucket.`);
      }
      const { region, endpoint } = target.client;
      return {
        bucket: target.put.Bucket,
        region: typeof region === "string" ? region : undefined,
        endpoint: typeof endpoint === "string" ? endpoint : undefined,
      };
    }
    case "oss": {
      const { bucket, region, endpoint } = target.client;
      return { bucket, region, endpoint };
    }
    case "custom":
      return { name, baseURL: target.baseURL };
  }
}

function resolveUploadTargets(options: Options): ResolvedUploadTarget[] {
  const { upload } = options;
  const targets = !upload ? [] : Array.isArray(upload) ? upload : [upload];
  if (targets.filter((target) => target.baseURL).length > 1) {
    throw new Error(`[${PLUGIN_NAME}] Only one upload target may specify baseURL.`);
  }
  const names = new Set<string>();
  return targets.map((target, i) => {
    if (target.baseURL && !isURL(target.baseURL)) {
      throw new Error(`[${PLUGIN_NAME}] Invalid baseURL for ${target.type}.`);
    }
    const resolvedName =
      target.name || (targets.length === 1 ? target.type.toUpperCase() : `${target.type}#${i + 1}`);
    if (names.has(resolvedName)) {
      throw new Error(`[${PLUGIN_NAME}] Duplicate upload target name: ${resolvedName}.`);
    }
    names.add(resolvedName);
    const preservePath = target.preservePath ?? false;
    const defaultPolicy =
      typeof options.cache === "object" ? options.cache.uploadPolicy : undefined;
    const uploadPolicy = target.overwrite
      ? "overwrite"
      : (target.uploadPolicy ?? defaultPolicy ?? "reuse");
    if (!["reuse", "changed", "overwrite"].includes(uploadPolicy)) {
      throw new Error(`[${PLUGIN_NAME}] Invalid upload policy for ${resolvedName}.`);
    }
    return {
      ...target,
      resolvedName,
      preservePath,
      overwrite: uploadPolicy === "overwrite",
      uploadPolicy,
      required: !!target.baseURL || (target.failOnError ?? options.failOnUploadError ?? false),
      targetHash: hashObject({
        type: target.type,
        dir: target.dir,
        preservePath,
        ...destination(target, resolvedName),
      }),
    };
  });
}

export default function resolveOptions(options: Options = {}): ResolvedOptions {
  const { mode = "production", compress = true, cache = true } = options;
  const config = typeof compress === "object" && !Array.isArray(compress) ? compress : {};
  const globalCompress = {
    quality: integer("compress.quality", config.quality ?? 80, 1, 100),
    progressive: config.progressive ?? true,
    interlaced: config.interlaced ?? true,
    webp: config.webp ?? true,
    avif: config.avif ?? false,
  };
  const publicCompress = {
    ...globalCompress,
    quality: integer("compress.publicQuality", config.publicQuality ?? 100, 1, 100),
  };
  const custom = Array.isArray(compress) ? compress : (config.rules ?? []);
  const rules = custom.map(compileRule);
  if (compress !== false && !Array.isArray(compress)) {
    rules.push(
      ...buildDefaultRules(globalCompress).map(compileRule),
      ...buildDefaultRules(publicCompress, "public").map(compileRule),
    );
  }
  const uploadTargets = resolveUploadTargets(options);
  const primaryTarget = uploadTargets.find((target) => target.baseURL);
  const disk = typeof cache === "object" ? cache : {};
  for (const key of ["uploadTtlMs", "maxAgeMs", "maxBytes"] as const) {
    if (disk[key] !== undefined) integer(`cache.${key}`, disk[key], 0);
  }
  if (
    disk.uploadStrategy !== undefined &&
    !["immutable", "ttl", "always"].includes(disk.uploadStrategy)
  ) {
    throw new Error(`[${PLUGIN_NAME}] Invalid cache.uploadStrategy.`);
  }
  if (disk.fingerprint !== undefined && !["auto", "content"].includes(disk.fingerprint)) {
    throw new Error(`[${PLUGIN_NAME}] Invalid cache.fingerprint.`);
  }

  return {
    modes: Array.isArray(mode) ? mode : [mode],
    compressEnabled: compress !== false,
    compressConcurrency: integer(
      "compress.concurrency",
      config.concurrency ?? Math.min(availableParallelism(), 8),
      1,
    ),
    processPublic: compress !== false && config.public !== false,
    globalCompress,
    publicCompress,
    hasCustomRules: custom.length > 0,
    rules,
    uploadTargets,
    primaryTarget,
    baseURL: primaryTarget?.baseURL,
    uploadConcurrency: integer("uploadConcurrency", options.uploadConcurrency ?? 8, 1),
    uploadRetries: integer("uploadRetries", options.uploadRetries ?? 2, 0),
    failOnUploadError: options.failOnUploadError ?? false,
    cache: {
      ...disk,
      enabled: cache !== false && disk.enabled !== false,
      skipCompressIfRemoteExists:
        cache !== false &&
        disk.skipCompressIfRemoteExists !== false &&
        !!primaryTarget &&
        uploadTargets.every((target) => !target.overwrite),
    },
    logLevel: options.logLevel ?? "info",
  };
}
