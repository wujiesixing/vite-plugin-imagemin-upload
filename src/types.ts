import type { HeadObjectRequest, PutObjectRequest, S3ClientConfig } from "@aws-sdk/client-s3";
import type { FilterPattern } from "@rollup/pluginutils";
import type { HeadObjectOptions, Options as OSSClientOptions, PutObjectOptions } from "ali-oss";
import type { Plugin as ImageminPlugin } from "imagemin";
import type { Options as ImageminGifsicleOptions } from "imagemin-gifsicle";
import type { Options as ImageminJpegtranOptions } from "imagemin-jpegtran";
import type { Options as ImageminMozjpegOptions } from "imagemin-mozjpeg";
import type { Options as ImageminOptipngOptions } from "imagemin-optipng";
import type { Options as ImageminPngquantOptions } from "imagemin-pngquant";
import type { Options as ImageminSvgoOptions } from "imagemin-svgo";
import type { Options as ImageminWebpOptions } from "imagemin-webp";
import type { Options as ImageminZopfliOptions } from "imagemin-zopfli";

export type AssetType = "asset" | "public";
export type ModernFormat = "webp" | "avif";
export type LogLevel = "silent" | "info" | "verbose";
export type UploadStrategy = "immutable" | "ttl" | "always";
export type UploadPolicy = "reuse" | "changed" | "overwrite";

export interface Gif2WebpOptions {
  lossy?: boolean;
  mixed?: boolean;
  quality?: number;
  method?: number;
  minimize?: boolean;
  kmin?: number;
  kmax?: number;
  filter?: number;
  metadata?: string;
  multiThreading?: boolean;
}

export interface JpegRecompressOptions {
  accurate?: boolean;
  quality?: "low" | "medium" | "high" | "veryhigh";
  method?: "mpe" | "ssim" | "ms-ssim" | "smallfry";
  target?: number;
  min?: number;
  max?: number;
  loops?: number;
  defish?: number;
  progressive?: boolean;
  subsample?: "default" | "disable";
  strip?: boolean;
}

export interface AvifOptions {
  /**
   * Encoding speed (0 = slowest/smallest, 10 = fastest). Default: 4
   */
  speed?: number;
  /**
   * Min quantizer (0-63, lower is higher quality)
   */
  min?: number;
  /**
   * Max quantizer (0-63, lower is higher quality)
   */
  max?: number;
  /**
   * Lossless encoding
   */
  lossless?: boolean;
  /**
   * Quality convenience mapping (1-100) converted to quantizer when min/max not set
   */
  quality?: number;
  /**
   * Additional `@vheemstra/imagemin-avifenc` options
   */
  [key: string]: unknown;
}

export interface ImageminPluginMap {
  gifsicle?: boolean | ImageminGifsicleOptions;
  jpegRecompress?: boolean | JpegRecompressOptions;
  jpegtran?: boolean | ImageminJpegtranOptions;
  mozjpeg?: boolean | ImageminMozjpegOptions;
  optipng?:
    | boolean
    | (ImageminOptipngOptions & {
        errorRecovery?: boolean;
        interlaced?: boolean;
      });
  pngquant?: boolean | ImageminPngquantOptions;
  svgo?: boolean | ImageminSvgoOptions;
  webp?:
    | boolean
    | (Omit<ImageminWebpOptions, "lossless"> & {
        lossless?: boolean | number;
      });
  gif2webp?: boolean | Gif2WebpOptions;
  zopfli?: boolean | ImageminZopfliOptions;
  /**
   * AVIF encoding via optional `@vheemstra/imagemin-avifenc` or a custom imagemin plugin function.
   */
  avif?: boolean | AvifOptions | ImageminPlugin;
  /**
   * Additional custom imagemin plugins to run for matched files.
   */
  plugins?: ImageminPlugin[];
}

export interface CompressRule {
  filter:
    | FilterPattern
    | { include?: FilterPattern; exclude?: FilterPattern }
    | ((filename: string, type: AssetType, originalFilename?: string) => boolean);
  /**
   * Restrict this rule to bundled Vite assets, `public/` files, or both (default: both).
   */
  type?: AssetType | AssetType[];
  /**
   * Compression plugins for matched files. Set to `false` to skip compression.
   */
  options?: false | ImageminPluginMap;
}

export interface CompressOptions {
  /** Bundled asset quality (1-100). 100 selects the lossless presets. Default: 80. */
  quality?: number;
  /** Quality for public/ files, independent of asset quality. Default: 100 (v2.5). */
  publicQuality?: number;
  /** Enable progressive JPEG. Default: `true` */
  progressive?: boolean;
  /** Enable interlaced GIF / lossless PNG. Default: `true` */
  interlaced?: boolean;
  /** Generate WebP variant. Default: `true` */
  webp?: boolean;
  /** Generate AVIF variant (requires `@vheemstra/imagemin-avifenc` or custom plugin). Default: `false` */
  avif?: boolean;
  /** Max concurrent imagemin worker processes. Default: `min(cpuCount, 8)` */
  concurrency?: number;
  /** Process images inside `public/` directory. Default: `true` */
  public?: boolean;
  /** Custom rules evaluated BEFORE default extension rules (first match wins). */
  rules?: CompressRule[];
}

export interface BaseUploadTarget {
  /** Human-readable name for logs & cache isolation */
  name?: string;
  /**
   * CDN base URL for rewriting built asset URLs.
   * When multiple targets are configured, at most one target may specify `baseURL`.
   */
  baseURL?: string;
  /** Remote directory prefix */
  dir: string;
  /**
   * Preserve relative asset directory structure in remote keys & CDN URLs
   * instead of flattening to `basename(filename)`. Default: `false`
   */
  preservePath?: boolean;
  /** Always upload even if remote object already exists. Default: `false` */
  overwrite?: boolean;
  /** Override the global upload policy for this destination. */
  uploadPolicy?: UploadPolicy;
  /** Override failOnUploadError for this mirror. A target with baseURL is always required. */
  failOnError?: boolean;
}

export interface S3UploadTarget extends BaseUploadTarget {
  type: "s3";
  client: S3ClientConfig;
  head: Omit<HeadObjectRequest, "Key">;
  put: Omit<PutObjectRequest, "Key" | "Body">;
}

export interface OSSUploadTarget extends BaseUploadTarget {
  type: "oss";
  client: OSSClientOptions;
  head?: HeadObjectOptions;
  put?: PutObjectOptions;
}

export interface UploadFileMeta {
  filename: string;
  mime: string;
  size: number;
}

export interface CustomUploadTarget extends BaseUploadTarget {
  type: "custom";
  exists: (key: string) => Promise<boolean>;
  upload: (key: string, buffer: Uint8Array, meta: UploadFileMeta) => Promise<void>;
}

export type UploadTarget = S3UploadTarget | OSSUploadTarget | CustomUploadTarget;

export interface CacheOptions {
  /** Enable local disk cache. Default: `true` */
  enabled?: boolean;
  /**
   * Custom cache directory (recommended for CI cache persistence).
   * Default: `<root>/node_modules/.cache/vite-plugin-imagemin-upload`
   */
  dir?: string;
  /**
   * When `baseURL` is configured and all expected remote objects already exist on
   * every upload target, skip CPU compression completely (ideal for cold CI runners).
   * Default: `true` (automatically disabled if any upload target sets `overwrite: true`).
   */
  skipCompressIfRemoteExists?: boolean;
  /** When to recheck remote existence. By default trust Vite hashes, use TTL for other keys. */
  uploadStrategy?: UploadStrategy;
  /** Reuse legacy keys by default. `changed` replaces only known prior uploads on change. */
  uploadPolicy?: UploadPolicy;
  /** Setting this explicitly selects ttl unless uploadStrategy is supplied. 0 forces revalidation. */
  uploadTtlMs?: number;
  /** Use Vite output hashes and public file metadata, or always hash source bytes. */
  fingerprint?: "auto" | "content";
  /** Expire unused compression entries after this many ms. Default: 90 days. */
  maxAgeMs?: number;
  /** Maximum bytes of cached compressed blobs. Default: 5 GiB. */
  maxBytes?: number;
  /** Change when external state used by custom encoders changes. */
  version?: string;
}

export interface Options {
  /** Vite build mode(s) in which the plugin runs. Default: `"production"` */
  mode?: string | string[];
  /** Compression options, full custom rule list, or `false` to disable compression. */
  compress?: boolean | CompressOptions | CompressRule[];
  /** Single upload target or multiple targets (e.g. S3 + OSS dual-write or custom uploader). */
  upload?: UploadTarget | UploadTarget[];
  /** Max concurrent network HEAD/PUT operations. Default: `8` */
  uploadConcurrency?: number;
  /** Retry count for transient network failures. Default: `2` */
  uploadRetries?: number;
  /** Require successful mirror uploads too. The CDN target is always required. */
  failOnUploadError?: boolean;
  /** Disk cache and remote-skip options, or `false` to disable caching. */
  cache?: boolean | CacheOptions;
  /** Logging verbosity. Default: `"info"` */
  logLevel?: LogLevel;
}

export interface ResourceQueryOptions {
  quality?: number;
  progressive?: boolean;
  interlaced?: boolean;
  webp?: boolean;
  avif?: boolean;
  compress?: boolean;
}

export interface ResourceQueryResult {
  /** Clean path without leading slash, query, or hash */
  filepath: string;
  /** Original filename with only plugin-specific query params removed */
  cleanedFilename: string;
  /** Parsed per-resource overrides */
  query: ResourceQueryOptions;
}

export interface CompiledCompressRule {
  match: (filename: string, type: AssetType, originalFilename?: string) => boolean;
  options: false | ImageminPluginMap;
}

export type ResolvedUploadTarget = UploadTarget & {
  resolvedName: string;
  targetHash: string;
  preservePath: boolean;
  overwrite: boolean;
  uploadPolicy: UploadPolicy;
  required: boolean;
};

export interface ResolvedGlobalCompress {
  quality: number;
  progressive: boolean;
  interlaced: boolean;
  webp: boolean;
  avif: boolean;
}

export interface ResolvedCacheOptions extends CacheOptions {
  enabled: boolean;
  skipCompressIfRemoteExists: boolean;
}

export interface ResolvedOptions {
  modes: string[];
  compressEnabled: boolean;
  compressConcurrency: number;
  processPublic: boolean;
  globalCompress: ResolvedGlobalCompress;
  publicCompress: ResolvedGlobalCompress;
  hasCustomRules: boolean;
  rules: CompiledCompressRule[];
  uploadTargets: ResolvedUploadTarget[];
  primaryTarget?: ResolvedUploadTarget;
  baseURL?: string;
  uploadConcurrency: number;
  uploadRetries: number;
  failOnUploadError: boolean;
  cache: ResolvedCacheOptions;
  logLevel: LogLevel;
}

export interface CacheFile {
  ext: string;
  mime: string;
  size: number;
  isOriginal: boolean;
  blobKey?: string;
}

export interface CacheItem {
  sourceHash: string;
  sourceSize: number;
  sourceMime: string;
  optionsHash: string;
  files: CacheFile[];
  updatedAt: number;
}

export interface CompressedVariant {
  filename: string;
  ext: string;
  mime: string;
  size: number;
  isOriginal: boolean;
  buffer: Uint8Array;
}

export interface CompressionOutcome {
  sourceSize: number;
  sourceMime: string;
  fromCache: boolean;
  variants: CompressedVariant[];
  encodedFormats: number;
  reusedFormats: number;
}

export interface UploadTargetStats {
  name: string;
  uploaded: number;
  skippedCache: number;
  skippedRemote: number;
  failed: number;
}

export interface BuildStats {
  startedAt: number;
  processingMs: number;
  encodedFormats: number;
  reusedFormats: number;
  fingerprintHits: number;
  sourceHashes: number;
  totalAssets: number;
  totalPublic: number;
  compressedCount: number;
  cacheHitCount: number;
  remoteSkipCount: number;
  failedCompressCount: number;
  sourceBytes: number;
  outputBytes: number;
  webpGenerated: number;
  avifGenerated: number;
  uploads: Map<string, UploadTargetStats>;
}
