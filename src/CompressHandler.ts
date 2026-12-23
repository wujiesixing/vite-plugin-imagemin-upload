import { extname } from "node:path";
import type CacheManager from "./CacheManager";
import ImageInput from "./cache/ImageInput";
import { buildJobs } from "./compression/encoders";
import { RecipeBook, type VariantPlan } from "./compression/recipes";
import { ConcurrencyPool, drain } from "./concurrency";
import type {
  CacheFile,
  CompressedVariant,
  CompressionOutcome,
  ImageminPluginMap,
  LogLevel,
} from "./types";
import {
  bufferView,
  formatBytes,
  imageTypeFromBuffer,
  md5,
  PLUGIN_NAME,
  replaceExtension,
} from "./utils";

type Encoded = CacheFile & { buffer?: Uint8Array };
interface EncodedImage {
  sourceMime: string;
  files: Encoded[];
  fromCache: boolean;
}

function complete(image: EncodedImage, plan: VariantPlan) {
  if (plan.format === "primary") return image.files.some((f) => f.mime === image.sourceMime);
  return image.files.some((f) => f.mime === `image/${plan.format}` && f.ext === `.${plan.format}`);
}

export default class CompressHandler {
  private readonly pool: ConcurrencyPool;
  readonly recipes: RecipeBook;
  // Share bytes, not filenames. A concurrent hit may have a different output directory.
  private readonly pending = new Map<string, Promise<EncodedImage>>();

  constructor(
    concurrency: number,
    private readonly cache: CacheManager,
    private readonly logLevel: LogLevel = "info",
  ) {
    this.pool = new ConcurrencyPool(concurrency);
    this.recipes = new RecipeBook(cache.version);
  }

  async compress(
    filename: string,
    bytes: Uint8Array,
    options: ImageminPluginMap,
    originalFilename = filename,
    sourceHash?: string,
  ): Promise<CompressionOutcome> {
    const input = new ImageInput(
      bytes.length,
      async () => bytes,
      this.cache,
      undefined,
      undefined,
      sourceHash,
    );
    return this.encode(input, this.recipes.variants(filename, options), originalFilename);
  }

  async encode(
    input: ImageInput,
    plans: VariantPlan[],
    originalFilename: string,
    copied?: string,
  ): Promise<CompressionOutcome> {
    const images = await drain(plans.map((plan) => this.variant(input, plan)));
    const variants = new Map<string, CompressedVariant>();
    let encodedFormats = 0;
    let reusedFormats = 0;
    for (const [i, image] of images.entries()) {
      const plan = plans[i];
      if (image.fromCache) reusedFormats++;
      else if (Object.keys(plan.options).length) encodedFormats++;
      for (const file of image.files) {
        const primary = file.mime === image.sourceMime;
        const name = primary ? plan.filename : replaceExtension(plan.filename, file.ext);
        if (file.isOriginal && name === copied) continue;
        const old = variants.get(name);
        if (old && old.size <= file.size) continue;
        const buffer = file.isOriginal ? await input.bytes() : file.buffer!;
        if (this.logLevel === "verbose") {
          console.log(
            `[${PLUGIN_NAME}] [${image.fromCache ? "reuse" : "encode"}] ${originalFilename} -> ${name} (${formatBytes(file.size)})`,
          );
        }
        if (!image.fromCache && !primary && file.size >= input.size && this.logLevel !== "silent") {
          console.warn(
            `[${PLUGIN_NAME}] ${name} is larger than ${originalFilename}. Consider ?no-${file.ext.slice(1)}.`,
          );
        }
        variants.set(name, {
          filename: name,
          mime: file.mime,
          ext: extname(name),
          size: file.size,
          isOriginal: file.isOriginal,
          buffer,
        });
      }
    }
    return {
      sourceSize: input.size,
      sourceMime: images[0].sourceMime,
      fromCache: reusedFormats > 0 && !encodedFormats,
      encodedFormats,
      reusedFormats,
      variants: [...variants.values()],
    };
  }

  private async variant(input: ImageInput, plan: VariantPlan): Promise<EncodedImage> {
    if (!Object.keys(plan.options).length) {
      const mime = await input.mime();
      return {
        sourceMime: mime,
        fromCache: false,
        files: [{ mime, ext: extname(plan.filename), size: input.size, isOriginal: true }],
      };
    }
    const sourceHash = await input.hash();
    const key = `${sourceHash}:${plan.hash}`;
    const shared = this.pending.get(key);
    if (shared) return { ...(await shared), fromCache: true };
    const pending = this.loadOrEncode(input, plan, sourceHash).finally(() =>
      this.pending.delete(key),
    );
    this.pending.set(key, pending);
    return pending;
  }

  private async loadOrEncode(
    input: ImageInput,
    plan: VariantPlan,
    sourceHash: string,
  ): Promise<EncodedImage> {
    const { filename, options, hash: optionsHash } = plan;
    const item = await this.cache.getCompressionCache(sourceHash, optionsHash);
    if (item && item.sourceSize === input.size) {
      const loaded = await Promise.all(
        item.files.map(async (file): Promise<Encoded | null> => {
          if (file.isOriginal) return file.size === input.size ? file : null;
          const buffer = await this.cache.readBlob(file.blobKey!);
          if (!buffer || buffer.byteLength !== file.size) return null;
          return { ...file, buffer };
        }),
      );
      const files = loaded.filter((v) => v !== null);
      const hit = { files, sourceMime: item.sourceMime, fromCache: true };
      if (files.length === item.files.length && complete(hit, plan)) return hit;
    }

    const bytes = await input.bytes();
    const sourceMime = await input.mime();
    if (!sourceMime.startsWith("image/"))
      throw new Error(`Cannot detect image type of ${filename}.`);
    const original: Encoded = {
      mime: sourceMime,
      ext: extname(filename),
      size: bytes.byteLength,
      isOriginal: true,
    };
    const jobs = await buildJobs(sourceMime, options);
    const results = await drain(
      jobs.map((job) =>
        this.pool.run(async (): Promise<Encoded> => {
          const { default: imagemin } = await import("imagemin");
          const input =
            job.kind === "custom" || (job.kind === "avif" && typeof options.avif === "function")
              ? Buffer.from(bytes)
              : bufferView(bytes);
          const buffer = await imagemin.buffer(input, { plugins: job.plugins });
          const type = await imageTypeFromBuffer(buffer);
          const expected = job.kind === "primary" ? sourceMime : `image/${job.kind}`;
          if (
            !type?.mime.startsWith("image/") ||
            (job.kind !== "custom" && type.mime !== expected)
          ) {
            throw new Error(
              `${filename}: ${job.kind} encoder returned ${type?.mime ?? "invalid bytes"} instead of ${expected}.`,
            );
          }
          const primary = type.mime === sourceMime;
          if (primary && buffer.byteLength >= bytes.byteLength) return original;
          return {
            buffer,
            size: buffer.byteLength,
            mime: type.mime,
            ext: primary ? original.ext : `.${type.ext}`,
            isOriginal: false,
          };
        }),
      ),
    );
    const best = new Map<string, Encoded>();
    if (plan.format === "primary") best.set(sourceMime, original);
    for (const file of results) {
      const previous = best.get(file.mime);
      if (!previous || file.size < previous.size) best.set(file.mime, file);
    }
    const image = { sourceMime, files: [...best.values()], fromCache: false };
    if (!complete(image, plan)) {
      throw new Error(`${filename}: required output format missing for ${sourceMime}.`);
    }
    if (this.cache.canStore(image.files.reduce((sum, f) => sum + (f.isOriginal ? 0 : f.size), 0))) {
      const files = await Promise.all(
        image.files.map(async (file): Promise<CacheFile | null> => {
          const { buffer, ...meta } = file;
          if (!buffer) return meta;
          const blobKey = `${md5(buffer)}${file.ext}`;
          return (await this.cache.writeBlob(blobKey, buffer)) ? { ...meta, blobKey } : null;
        }),
      );
      if (files.every((file) => file !== null)) {
        this.cache.setCompressionCache({
          sourceHash,
          sourceSize: bytes.byteLength,
          sourceMime,
          optionsHash,
          files,
          updatedAt: Date.now(),
        });
      }
    }
    return image;
  }
}
