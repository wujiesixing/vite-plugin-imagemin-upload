import { readFile, stat } from "node:fs/promises";
import { posix } from "node:path";
import type { NormalizedOutputOptions, OutputAsset } from "rollup";
import type CacheManager from "../CacheManager";
import type { BuildStats } from "../types";
import { imageTypeFromBuffer, md5, toUint8Array } from "../utils";

type AssetPattern = NormalizedOutputOptions["assetFileNames"];

/** An arbitrary "-xxxxxx" suffix is not evidence of a Rollup content hash. */
export function trustedViteName(
  file: OutputAsset,
  pattern?: AssetPattern,
  sanitize?: NormalizedOutputOptions["sanitizeFileName"],
) {
  if (typeof pattern !== "string" || !file.originalFileNames?.length) return false;
  const match = /^([^[\]]*)\[name\]([.-])\[hash(?::(\d+))?\](?:\.\[ext\]|\[extname\])$/.exec(
    pattern,
  );
  if (!match || !file.fileName.startsWith(match[1])) return false;
  const length = Number(match[3] ?? 8);
  if (length < 8 || length > 64) return false;
  const ext = posix.extname(file.fileName);
  const stem = file.fileName.slice(match[1].length, -ext.length);
  const name = stem.slice(0, -(length + 1)) + ext;
  return (
    stem.at(-length - 1) === match[2] &&
    /^[\w-]+$/.test(stem.slice(-length)) &&
    !!file.names?.some((candidate) => {
      // Rollup applies sanitizeFileName *before* expanding [name], e.g. A&B -> A_B.
      return posix.basename(sanitize ? sanitize(candidate) : candidate) === name;
    })
  );
}

/** One lazy input per source. A cloud-only hit needs neither file bytes nor a full digest. */
export default class ImageInput {
  private content?: Promise<Uint8Array>;
  private digest?: Promise<string>;
  private detected?: Promise<string>;
  private fingerprintCounted = false;

  constructor(
    readonly size: number,
    private readonly read: () => Promise<Uint8Array>,
    private readonly cache?: CacheManager,
    private readonly stats?: BuildStats,
    private readonly hint?: { key: string; stamp: string; vite: boolean },
    private readonly suppliedHash?: string,
  ) {}

  static asset(
    file: OutputAsset,
    naming: Pick<NormalizedOutputOptions, "assetFileNames" | "sanitizeFileName">,
    cache: CacheManager,
    stats: BuildStats,
    auto: boolean,
  ) {
    const source = file.source;
    const size = typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
    const hint =
      auto && trustedViteName(file, naming.assetFileNames, naming.sanitizeFileName)
        ? { key: `vite:${file.fileName}`, stamp: String(size), vite: true }
        : undefined;
    return new ImageInput(size, async () => toUint8Array(source), cache, stats, hint);
  }

  static async publicFile(path: string, cache: CacheManager, stats: BuildStats, auto: boolean) {
    const info = await stat(path, { bigint: true });
    const hint =
      auto && cache.isEnabled()
        ? {
            key: `public:${md5(path)}`,
            stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"),
            vite: false,
          }
        : undefined;
    return new ImageInput(Number(info.size), () => readFile(path), cache, stats, hint);
  }

  get hashed() {
    return !!this.hint?.vite;
  }

  bytes() {
    return (this.content ??= this.read());
  }

  mime() {
    return (this.detected ??= this.bytes().then(
      async (bytes) => (await imageTypeFromBuffer(bytes))?.mime ?? "application/octet-stream",
    ));
  }

  async uploadFingerprint() {
    if (!this.hint?.vite) return this.hash();
    this.countHit();
    return `${this.hint.key}:${this.hint.stamp}`;
  }

  private countHit() {
    if (this.stats && !this.fingerprintCounted) this.stats.fingerprintHits++;
    this.fingerprintCounted = true;
  }

  hash() {
    return (this.digest ??= this.compute());
  }

  private async compute() {
    if (this.suppliedHash) return this.suppliedHash;
    let reused = true;
    const calculate = async () => {
      reused = false;
      const bytes = await this.bytes();
      if (this.stats) this.stats.sourceHashes++;
      return md5(bytes);
    };
    if (!this.hint || !this.cache) return calculate();
    const hash = await this.cache.fingerprint(this.hint.key, this.hint.stamp, calculate);
    if (reused) this.countHit();
    return hash;
  }
}
