import { createHash } from "node:crypto";
import { basename, extname } from "node:path";

export const PLUGIN_NAME = "vite-plugin-imagemin-upload";

export function isURL(url: string): boolean {
  if (!/^(https?:)?\/\/[^/]/i.test(url) || /[?#]/.test(url)) return false;
  try {
    const parsed = new URL(url, "https://localhost");
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

const postfixRE = /[?#].*$/s;
export function cleanUrl(url: string): string {
  return url.replace(postfixRE, "");
}

export function joinURL(base: string, ...paths: Array<string | undefined | null>): string {
  return paths.reduce<string>(
    (url, path) => {
      if (!path) return url;
      const cleaned = path.replace(/^\/+/, "");
      if (!cleaned) return url;
      if (!url) return cleaned;
      return `${url.replace(/\/+$/, "")}/${cleaned}`;
    },
    base.replace(/\/+$/, ""),
  );
}

export function toUint8Array(source: string | Uint8Array): Uint8Array {
  return typeof source === "string" ? Buffer.from(source) : source;
}

export function bufferView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function normalizePosixPath(filepath: string): string {
  return filepath.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function replaceExtension(filename: string, newExt: string): string {
  const normalizedExt = newExt.startsWith(".") ? newExt : `.${newExt}`;
  const path = filename.replace(/\\/g, "/");
  return path.slice(0, path.length - extname(path).length) + normalizedExt;
}

export function getRemoteKey(filename: string, dir: string, preservePath = false): string {
  const clean = normalizePosixPath(cleanUrl(filename));
  const targetPart = preservePath ? clean : basename(clean);
  return joinURL(dir, targetPart);
}

export function deepSortKeys(input: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (input === null || input === undefined) {
    return input;
  }

  if (typeof input === "function") {
    return `[Function:${input.name || "anonymous"}:${input.toString()}]`;
  }

  if (typeof input !== "object") {
    return input;
  }

  if (input instanceof RegExp) {
    return `[RegExp:${input.toString()}]`;
  }

  if (input instanceof Date) {
    return input.toISOString();
  }

  if (seen.has(input)) {
    return seen.get(input);
  }

  if (Array.isArray(input)) {
    const arrResult: unknown[] = [];
    seen.set(input, arrResult);
    for (const item of input) {
      arrResult.push(deepSortKeys(item, seen));
    }
    return arrResult;
  }

  const result: Record<string, unknown> = {};
  seen.set(input, result);

  const keys = Object.keys(input).sort();

  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) {
      result[key] = deepSortKeys(value, seen);
    }
  }

  return result;
}

export function md5(data: string | NodeJS.ArrayBufferView): string {
  return createHash("md5").update(data).digest("hex");
}

export function hashObject(obj: unknown): string {
  const sorted = deepSortKeys(obj);
  const json = JSON.stringify(sorted) ?? "undefined";
  return md5(json);
}

export interface ImageTypeResult {
  ext: string;
  mime: string;
}

export async function imageTypeFromBuffer(
  buffer: Uint8Array | ArrayBuffer,
): Promise<ImageTypeResult | undefined> {
  const buf = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  if (buf.length === 0) return undefined;

  const { fileTypeFromBuffer } = await import("file-type");
  const fileTypeResult = await fileTypeFromBuffer(buf);
  if (fileTypeResult && fileTypeResult.mime !== "application/xml") {
    return {
      ext: fileTypeResult.ext,
      mime: fileTypeResult.mime,
    };
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const text = decoder
    .decode(buf.subarray(0, Math.min(buf.length, 1024)))
    .trimStart()
    .replace(/^\uFEFF/, "")
    .toLowerCase();

  if (/<svg[\s/>]/.test(text)) {
    return {
      ext: "svg",
      mime: "image/svg+xml",
    };
  }

  if (fileTypeResult) {
    return {
      ext: fileTypeResult.ext,
      mime: fileTypeResult.mime,
    };
  }

  return undefined;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(2)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
