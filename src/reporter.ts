import { PLUGIN_NAME, formatBytes, formatDuration } from "./utils";

import type { BuildStats, LogLevel } from "./types";

export function createBuildStats(): BuildStats {
  return {
    startedAt: performance.now(),
    processingMs: 0,
    encodedFormats: 0,
    reusedFormats: 0,
    fingerprintHits: 0,
    sourceHashes: 0,
    totalAssets: 0,
    totalPublic: 0,
    compressedCount: 0,
    cacheHitCount: 0,
    remoteSkipCount: 0,
    failedCompressCount: 0,
    sourceBytes: 0,
    outputBytes: 0,
    webpGenerated: 0,
    avifGenerated: 0,
    uploads: new Map(),
  };
}

export function reportBuildSummary(stats: BuildStats, logLevel: LogLevel): void {
  if (logLevel === "silent") return;

  const totalProcessed = stats.totalAssets + stats.totalPublic;
  if (totalProcessed === 0) return;

  const elapsed = formatDuration(stats.processingMs);
  const savedBytes = Math.max(0, stats.sourceBytes - stats.outputBytes);
  const savedPct =
    stats.sourceBytes > 0 ? ((savedBytes / stats.sourceBytes) * 100).toFixed(1) : "0.0";

  const lines: string[] = [
    "",
    `[${PLUGIN_NAME}] Summary (${elapsed}): ` +
      `${totalProcessed} images (assets: ${stats.totalAssets}, public: ${stats.totalPublic})`,
  ];

  const compressionParts: string[] = [
    `compressed: ${stats.compressedCount}`,
    `cache hit: ${stats.cacheHitCount}`,
  ];
  if (stats.remoteSkipCount > 0) {
    compressionParts.push(`remote skipped: ${stats.remoteSkipCount}`);
  }
  if (stats.failedCompressCount > 0) {
    compressionParts.push(`failed: ${stats.failedCompressCount}`);
  }
  lines.push(`  Compression: ${compressionParts.join(" | ")}`);
  lines.push(
    `  Variants: encoded ${stats.encodedFormats} | cache hit ${stats.reusedFormats} | ` +
      `fingerprint hits ${stats.fingerprintHits} | source hashes ${stats.sourceHashes}`,
  );

  if (stats.sourceBytes > 0) {
    lines.push(
      `  Original format: ${formatBytes(stats.sourceBytes)} -> ${formatBytes(stats.outputBytes)} ` +
        `(saved ${formatBytes(savedBytes)}, ${savedPct}%)`,
    );
  }

  const modernParts: string[] = [];
  if (stats.webpGenerated > 0) modernParts.push(`webp: ${stats.webpGenerated}`);
  if (stats.avifGenerated > 0) modernParts.push(`avif: ${stats.avifGenerated}`);
  if (modernParts.length > 0) {
    lines.push(`  Modern formats: ${modernParts.join(" | ")}`);
  }

  for (const upload of stats.uploads.values()) {
    const uploadParts = [
      `uploaded: ${upload.uploaded}`,
      `cache skipped: ${upload.skippedCache}`,
      `remote skipped: ${upload.skippedRemote}`,
    ];
    if (upload.failed > 0) {
      uploadParts.push(`failed: ${upload.failed}`);
    }
    lines.push(`  Upload [${upload.name}]: ${uploadParts.join(" | ")}`);
  }

  console.log(lines.join("\n"));
}
