import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mapWithConcurrency } from "../concurrency";
import { md5 } from "../utils";

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function atomicWrite(path: string, data: string | Uint8Array) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temp, data);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Bound the file count, even for a large number of small images. Hash the
// entire key: upload keys share a destination prefix.
function shard(key: string) {
  return (parseInt(md5(key).slice(0, 2), 16) % 64).toString(16).padStart(2, "0");
}

/** Lazy reads; only deltas, never the reader's old snapshot, are committed. */
export class ShardStore<T extends object> {
  private readonly reads = new Map<string, Promise<Map<string, T>>>();
  private readonly changes = new Map<string, Map<string, T | null>>();

  constructor(private readonly dir: string) {}

  get dirty() {
    return this.changes.size !== 0;
  }

  reset() {
    this.reads.clear();
    this.changes.clear();
  }

  private async read(id: string) {
    const data = await readJson<Record<string, T>>(join(this.dir, `${id}.json`));
    return new Map(
      data && typeof data === "object" && !Array.isArray(data) ? Object.entries(data) : [],
    );
  }

  async get(key: string): Promise<T | undefined> {
    const id = shard(key);
    const dirty = this.changes.get(id);
    if (dirty?.has(key)) return dirty.get(key) ?? undefined;
    let pending = this.reads.get(id);
    if (!pending) {
      // A transient cache read failure is a miss. flush() reads again under
      // lock and must NOT replace an unreadable shard with an empty snapshot.
      pending = this.read(id).catch(() => new Map<string, T>());
      this.reads.set(id, pending);
    }
    return (await pending).get(key);
  }

  set(key: string, value: T | null) {
    const id = shard(key);
    let dirty = this.changes.get(id);
    if (!dirty) this.changes.set(id, (dirty = new Map()));
    dirty.set(key, value);
  }

  /** Called under the shared cache write lock, including for LRU maintenance. */
  async flush(merge?: (previous: T, next: T) => T) {
    await mapWithConcurrency([...this.changes], 6, async ([id, updates]) => {
      const current = await this.read(id);
      for (const [key, value] of updates) {
        const previous = current.get(key);
        if (!value) current.delete(key);
        else current.set(key, previous && merge ? merge(previous, value) : value);
      }
      const path = join(this.dir, `${id}.json`);
      if (current.size) await atomicWrite(path, JSON.stringify(Object.fromEntries(current)));
      else await rm(path, { force: true });
      this.reads.set(id, Promise.resolve(current));
      this.changes.delete(id);
    });
  }

  /** A full scan is reserved for expiration and capacity enforcement. */
  async snapshot() {
    const names = await readdir(this.dir).catch((error) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const shards = names.filter((file) => /^[0-3][0-9a-f]\.json$/.test(file));
    const maps = await mapWithConcurrency(shards, 6, async (file) => [
      ...(await this.read(file.slice(0, 2))),
    ]);
    return maps.flat();
  }
}
