import type CacheManager from "./CacheManager";
import { ConcurrencyPool, drain, withRetry } from "./concurrency";
import { createS3Uploader } from "./upload/S3Uploader";
import { createOSSUploader } from "./upload/OSSUploader";
import { getErrorMessage, getRemoteKey, md5, PLUGIN_NAME } from "./utils";
import type {
  BuildStats,
  CompressedVariant,
  CustomUploadTarget,
  LogLevel,
  ResolvedUploadTarget,
  UploadTargetStats,
} from "./types";

interface Uploader extends Pick<CustomUploadTarget, "exists" | "upload"> {
  dispose?(): void;
}

type Lookup = "cached" | "present" | "missing" | "failed";
interface Destination {
  target: ResolvedUploadTarget;
  client?: Promise<Uploader>;
  dispose?: () => void;
  preflight: Map<string, Lookup>;
  confirmed: Map<string, string | undefined>;
}

async function connect(destination: Destination): Promise<Uploader> {
  const { target } = destination;
  if (target.type === "custom") return target;
  if (target.type === "oss") return createOSSUploader(target);
  const client = await createS3Uploader(target);
  destination.dispose = client.dispose;
  return client;
}

function transient(error: unknown): boolean {
  const err = error as { status?: number; $metadata?: { httpStatusCode?: number } };
  const status = err?.status ?? err?.$metadata?.httpStatusCode;
  return !status || status === 408 || status === 429 || status >= 500;
}

export default class UploadManager {
  private readonly destinations: Destination[];
  private readonly pool: ConcurrencyPool;

  constructor(
    targets: ResolvedUploadTarget[],
    concurrency: number,
    private readonly retries: number,
    private readonly cache: CacheManager,
    private readonly logLevel: LogLevel = "info",
  ) {
    this.destinations = targets.map((target) => ({
      target,
      preflight: new Map(),
      confirmed: new Map(),
    }));
    this.pool = new ConcurrencyPool(concurrency);
  }

  hasTargets() {
    return this.destinations.length > 0;
  }

  dispose() {
    for (const dest of this.destinations) {
      dest.dispose?.();
      dest.client = undefined;
      dest.dispose = undefined;
      dest.preflight.clear();
      dest.confirmed.clear();
    }
  }

  private stats(build: BuildStats, { resolvedName: name }: ResolvedUploadTarget) {
    let stats = build.uploads.get(name);
    if (!stats) {
      stats = { name, uploaded: 0, skippedCache: 0, skippedRemote: 0, failed: 0 };
      build.uploads.set(name, stats);
    }
    return stats;
  }

  private request<T>(dest: Destination, work: (client: Uploader) => Promise<T>) {
    return withRetry(
      () =>
        this.pool.run(async () => {
          const client = await (dest.client ??= connect(dest));
          return work(client);
        }),
      { retries: this.retries, shouldRetry: transient },
    );
  }

  private failure(
    target: ResolvedUploadTarget,
    stats: UploadTargetStats,
    key: string,
    error: unknown,
  ) {
    stats.failed++;
    const message = `${target.resolvedName} "${key}": ${getErrorMessage(error)}`;
    if (target.required) {
      throw new Error(
        `[${PLUGIN_NAME}] Required image upload(s) failed after retries: ${message}`,
        { cause: error },
      );
    }
    if (this.logLevel !== "silent") console.warn(`[${PLUGIN_NAME}] Mirror failed: ${message}`);
  }

  private async lookup(
    dest: Destination,
    key: string,
    stats: UploadTargetStats,
    identity?: string,
    hashed = false,
  ): Promise<Lookup> {
    const { target } = dest;
    if (dest.confirmed.has(key) && dest.confirmed.get(key) === identity) return "cached";
    if (target.overwrite) return "missing";
    const known = await this.cache.uploadRecord(target.targetHash, key, hashed);
    // Only a previous PUT authorizes a changed-policy replacement. A legacy
    // object adopted through HEAD must not be re-labelled as a verified upload.
    if (
      target.uploadPolicy === "changed" &&
      identity &&
      known?.uploadedIdentity &&
      known.uploadedIdentity !== identity
    )
      return "missing";
    if (known?.fresh && (identity === undefined || known.checkedFor === identity)) {
      dest.confirmed.set(key, identity);
      return "cached";
    }
    try {
      if (!(await this.request(dest, (client) => client.exists(key)))) {
        if (known) this.cache.forgetUpload(target.targetHash, key);
        return "missing";
      }
      this.cache.markPresent(target.targetHash, key, identity, known);
      dest.confirmed.set(key, identity);
      return "present";
    } catch (error) {
      // A denied or unavailable HEAD is not permission to overwrite the object.
      this.failure(target, stats, key, error);
      return "failed";
    }
  }

  private skipped(stats: UploadTargetStats, state: Lookup) {
    if (state === "cached") stats.skippedCache++;
    if (state === "present") stats.skippedRemote++;
  }

  /** Request work only for this output, not for its already-present siblings. */
  async needsUpload(filename: string, build: BuildStats, identity?: string, hashed = false) {
    const checks = await drain(
      this.destinations.map(async (dest) => {
        const { target } = dest;
        const key = getRemoteKey(filename, target.dir, target.preservePath);
        const stats = this.stats(build, target);
        const state = await this.lookup(dest, key, stats, identity, hashed);
        return { dest, key, stats, state };
      }),
    );
    const missing = checks.some(({ state }) => state === "missing");
    for (const { dest, key, stats, state } of checks) {
      if (missing) dest.preflight.set(key, state);
      else this.skipped(stats, state);
    }
    return missing;
  }

  async checkAllExistRemotely(filenames: readonly string[], build: BuildStats, identity?: string) {
    if (
      !this.hasTargets() ||
      !filenames.length ||
      this.destinations.some((d) => d.target.overwrite)
    )
      return false;
    const missing = await drain(filenames.map((name) => this.needsUpload(name, build, identity)));
    return !missing.some(Boolean);
  }

  async uploadVariant(
    variant: CompressedVariant,
    build: BuildStats,
    identity?: string,
    hashed = false,
  ) {
    if (!this.hasTargets()) return;
    const hash = identity ?? (this.cache.isEnabled() ? md5(variant.buffer) : undefined);
    const { filename, mime, size, buffer } = variant;
    await drain(
      this.destinations.map(async (dest) => {
        const { target, preflight } = dest;
        const key = getRemoteKey(filename, target.dir, target.preservePath);
        const stats = this.stats(build, target);
        const state = preflight.get(key) ?? (await this.lookup(dest, key, stats, hash, hashed));
        preflight.delete(key);
        if (state !== "missing") {
          this.skipped(stats, state);
          return;
        }
        try {
          await this.request(dest, (client) =>
            client.upload(key, buffer, { filename, mime, size }),
          );
          this.cache.markAsUploaded(target.targetHash, key, hash);
          dest.confirmed.set(key, hash);
          stats.uploaded++;
          if (this.logLevel === "verbose")
            console.log(`[${PLUGIN_NAME}] ${target.resolvedName}: ${key}`);
        } catch (error) {
          this.failure(target, stats, key, error);
        }
      }),
    );
  }
}
