import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { atomicWrite, readJson, ShardStore } from "./cache/ShardStore";
import { mapWithConcurrency } from "./concurrency";
import type { CacheItem, LogLevel, ResolvedCacheOptions } from "./types";
import { getErrorMessage, md5, PLUGIN_NAME } from "./utils";

const DAY = 86_400_000;
const blobName = /^[a-f0-9]{32}\.[a-z0-9]+$/i;
interface UploadRecord {
  checkedAt: number;
  checkedFor?: string;
  // A successful HEAD proves existence, never the recipe used for the bytes.
  uploadedIdentity?: string;
  uploadedAt?: number;
}
interface Fingerprint {
  stamp: string;
  digest: string;
  updatedAt: number;
}
interface Usage {
  sweptAt: number;
  bytes: number;
  capacity: number;
  maxAge: number;
}

function cacheRoot(root: string, dir?: string) {
  return resolve(root, dir || join("node_modules", ".cache", PLUGIN_NAME));
}

async function withWriter(dir: string, work: () => Promise<void>) {
  const release = await lockfile.lock(dir, {
    stale: 60_000,
    retries: { retries: 40, minTimeout: 20, maxTimeout: 500, factor: 1.5, randomize: true },
  });
  try {
    await work();
  } finally {
    await release();
  }
}

/** Explicit local maintenance only; never remove the caller's directory or cloud objects. */
export async function clearImageCache({
  root = process.cwd(),
  dir,
  scope = "all",
}: { root?: string; dir?: string; scope?: "uploads" | "compression" | "all" } = {}) {
  const path = join(cacheRoot(root, dir), "viu-v4");
  const info = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info?.isDirectory()) return;
  await withWriter(path, async () => {
    const names: string[] = [];
    if (scope === "uploads" || scope === "all") names.push("uploads");
    if (scope === "compression" || scope === "all") {
      names.push("compression", "fingerprints", "blobs", "usage.json");
    }
    for (const name of names) await rm(join(path, name), { recursive: true, force: true });
  });
}

function validName(key: string) {
  return /^[\w-]+\.[a-z0-9]+$/i.test(key);
}

function validEntry(item: CacheItem, key: string) {
  return (
    item &&
    `${item.sourceHash}:${item.optionsHash}` === key &&
    Number.isFinite(item.updatedAt) &&
    typeof item.sourceMime === "string" &&
    Array.isArray(item.files) &&
    item.files.length > 0 &&
    item.files.every(
      (file) =>
        file &&
        /^\.[a-z0-9]+$/i.test(file.ext) &&
        typeof file.mime === "string" &&
        Number.isSafeInteger(file.size) &&
        file.size > 0 &&
        (file.isOriginal
          ? file.mime === item.sourceMime
          : !!file.blobKey && validName(file.blobKey)),
    )
  );
}

export default class CacheManager {
  private enabled: boolean;
  private readonly root: string;
  private readonly path: string;
  private readonly usagePath: string;
  private readonly age: number;
  private readonly capacity: number;
  readonly version: string;
  private readonly entries: ShardStore<CacheItem>;
  private readonly fingerprints: ShardStore<Fingerprint>;
  private readonly uploads: ShardStore<UploadRecord>;
  private readonly writes = new Map<string, Promise<boolean>>();
  private addedBytes = 0;
  private maintenanceDue = false;

  constructor(
    private readonly options: ResolvedCacheOptions,
    root = process.cwd(),
    private readonly logLevel: LogLevel = "info",
  ) {
    this.enabled = options.enabled;
    this.root = cacheRoot(root, options.dir);
    this.path = join(this.root, "viu-v4");
    this.usagePath = join(this.path, "usage.json");
    this.entries = new ShardStore(join(this.path, "compression"));
    this.fingerprints = new ShardStore(join(this.path, "fingerprints"));
    this.uploads = new ShardStore(join(this.path, "uploads"));
    this.age = options.maxAgeMs ?? 90 * DAY;
    this.capacity = options.maxBytes ?? 5 * 1024 ** 3;
    this.version = options.version ?? "";
  }

  getCacheDir() {
    return this.root;
  }
  isEnabled() {
    return this.enabled;
  }
  canStore(bytes: number) {
    return this.enabled && this.age > 0 && this.capacity > 0 && bytes <= this.capacity;
  }

  private warn(error: unknown) {
    if (this.logLevel !== "silent")
      console.warn(`[${PLUGIN_NAME}] Cache: ${getErrorMessage(error)}`);
  }

  private due(usage?: Usage) {
    return (
      !usage ||
      !Number.isFinite(usage.bytes) ||
      !Number.isFinite(usage.sweptAt) ||
      this.capacity !== usage.capacity ||
      this.age !== usage.maxAge ||
      Date.now() - usage.sweptAt >= Math.min(DAY, this.age)
    );
  }

  async init() {
    if (!this.enabled) return;
    this.entries.reset();
    this.fingerprints.reset();
    this.uploads.reset();
    this.addedBytes = 0;
    try {
      await mkdir(this.path, { recursive: true });
      const usage = await readJson<Usage>(this.usagePath);
      this.maintenanceDue = !!usage && this.due(usage);
    } catch (error) {
      this.enabled = false;
      this.warn(error);
    }
  }

  async fingerprint(key: string, stamp: string, compute: () => Promise<string>) {
    if (!this.canStore(0)) return compute();
    const item = await this.fingerprints.get(key);
    const now = Date.now();
    if (
      item?.stamp === stamp &&
      now - item.updatedAt < this.age &&
      /^[a-f0-9]{32}$/.test(item.digest)
    ) {
      if (now - item.updatedAt >= Math.min(DAY, this.age / 10)) {
        this.fingerprints.set(key, { ...item, updatedAt: now });
      }
      return item.digest;
    }
    const digest = await compute();
    this.fingerprints.set(key, { stamp, digest, updatedAt: now });
    return digest;
  }

  async getCompressionCache(sourceHash: string, optionsHash: string) {
    if (!this.canStore(0)) return;
    const key = `${sourceHash}:${optionsHash}`;
    const item = await this.entries.get(key);
    if (!item || !validEntry(item, key)) return;
    const now = Date.now();
    if (now - item.updatedAt >= this.age) return;
    if (now - item.updatedAt >= Math.min(DAY, this.age / 10)) {
      this.entries.set(key, { ...item, updatedAt: now });
    }
    return item;
  }

  setCompressionCache(item: CacheItem) {
    const size = item.files.reduce((sum, f) => sum + (f.isOriginal ? 0 : f.size), 0);
    if (!this.canStore(size) || !item.files.length) return;
    this.entries.set(`${item.sourceHash}:${item.optionsHash}`, item);
    this.addedBytes += size;
  }

  blobPath(key: string) {
    if (!validName(key)) throw new Error("Invalid cache blob key");
    return join(this.path, "blobs", key.slice(0, 2), key);
  }

  async readBlob(key: string): Promise<Uint8Array | null> {
    if (!this.enabled || !validName(key)) return null;
    try {
      const data = await readFile(this.blobPath(key));
      if (blobName.test(key) && md5(data) !== key.slice(0, 32)) return null;
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } catch {
      return null;
    }
  }

  async writeBlob(key: string, bytes: Uint8Array): Promise<boolean> {
    if (!this.canStore(bytes.byteLength) || !validName(key)) return false;
    const pending = this.writes.get(key);
    if (pending) return pending;
    const write = atomicWrite(this.blobPath(key), bytes)
      .then(
        () => true,
        (error) => {
          this.warn(error);
          return false;
        },
      )
      .finally(() => this.writes.delete(key));
    this.writes.set(key, write);
    return write;
  }

  async uploadRecord(target: string, key: string, hashed = false) {
    if (!this.enabled) return;
    const entry = await this.uploads.get(`${target}:${key}`);
    if (!entry || !Number.isFinite(entry.checkedAt)) return;
    const { uploadStrategy, uploadTtlMs } = this.options;
    const strategy = uploadStrategy ?? (uploadTtlMs === undefined && hashed ? "immutable" : "ttl");
    const fresh =
      uploadTtlMs !== 0 &&
      strategy !== "always" &&
      (strategy === "immutable" || Date.now() - entry.checkedAt < (uploadTtlMs ?? DAY));
    return { ...entry, fresh };
  }

  async isUploaded(target: string, key: string, identity?: string) {
    const entry = await this.uploadRecord(target, key);
    return !!entry?.fresh && (identity === undefined || identity === entry.uploadedIdentity);
  }

  markPresent(target: string, key: string, checkedFor?: string, known?: UploadRecord) {
    if (!this.enabled) return;
    this.uploads.set(`${target}:${key}`, {
      checkedFor,
      checkedAt: Date.now(),
      uploadedAt: known?.uploadedAt,
      uploadedIdentity: known?.uploadedIdentity,
    });
  }

  markAsUploaded(target: string, key: string, identity?: string) {
    if (!this.enabled) return;
    const now = Date.now();
    this.uploads.set(`${target}:${key}`, {
      checkedFor: identity,
      checkedAt: now,
      uploadedAt: now,
      uploadedIdentity: identity,
    });
  }

  forgetUpload(target: string, key: string) {
    if (this.enabled) this.uploads.set(`${target}:${key}`, null);
  }

  private async sweep(now: number): Promise<number> {
    const live = new Set<string>();
    const discarded = new Set<string>();
    let remaining = this.capacity;
    const entries = await this.entries.snapshot();
    const valid = entries.filter(([key, item]) => {
      if (validEntry(item, key)) return true;
      this.entries.set(key, null);
      return false;
    });
    valid.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [key, item] of valid) {
      const files = item.files.filter((file) => file.blobKey && !live.has(file.blobKey));
      const size = files.reduce((sum, file) => sum + file.size, 0);
      if (now - item.updatedAt >= this.age || size > remaining) {
        this.entries.set(key, null);
        for (const file of files) discarded.add(file.blobKey!);
      } else {
        remaining -= size;
        for (const file of files) live.add(file.blobKey!);
      }
    }
    for (const [key, entry] of await this.fingerprints.snapshot()) {
      if (!entry || now - entry.updatedAt >= this.age) this.fingerprints.set(key, null);
    }
    await this.entries.flush();
    await this.fingerprints.flush();
    const blobs = join(this.path, "blobs");
    const dirs = await readdir(blobs).catch(() => [] as string[]);
    await mapWithConcurrency(
      dirs.filter((dir) => /^[0-9a-f]{2}$/i.test(dir)),
      4,
      async (dir) => {
        for (const key of await readdir(join(blobs, dir))) {
          if (!blobName.test(key) || live.has(key)) continue;
          const path = this.blobPath(key);
          // Do not collect new unindexed blobs owned by another in-progress build.
          if (discarded.has(key) || now - (await stat(path)).mtimeMs >= this.age) {
            await rm(path, { force: true });
          }
        }
      },
    );
    return this.capacity - remaining;
  }

  async save() {
    if (!this.enabled) return;
    await Promise.all(this.writes.values());
    if (
      !this.entries.dirty &&
      !this.uploads.dirty &&
      !this.fingerprints.dirty &&
      !this.maintenanceDue
    )
      return;
    try {
      await withWriter(this.path, async () => {
        await this.uploads.flush((a, b) => {
          const check = a.checkedAt > b.checkedAt ? a : b;
          const put = (a.uploadedAt ?? 0) > (b.uploadedAt ?? 0) ? a : b;
          return { ...check, uploadedAt: put.uploadedAt, uploadedIdentity: put.uploadedIdentity };
        });
        if (!this.entries.dirty && !this.fingerprints.dirty && !this.maintenanceDue) return;
        await this.entries.flush();
        await this.fingerprints.flush();
        const usage = await readJson<Usage>(this.usagePath);
        const now = Date.now();
        // The running estimate overcounts shared blobs; reconcile only at
        // the budget boundary or on scheduled maintenance, not every save.
        const estimate = (usage?.bytes ?? 0) + this.addedBytes;
        const sweep = this.due(usage) || estimate > this.capacity;
        const next: Usage = {
          bytes: sweep ? await this.sweep(now) : estimate,
          sweptAt: sweep ? now : usage!.sweptAt,
          capacity: this.capacity,
          maxAge: this.age,
        };
        await atomicWrite(this.usagePath, JSON.stringify(next));
        this.addedBytes = 0;
        this.maintenanceDue = false;
      });
    } catch (error) {
      this.warn(error);
    }
  }
}
