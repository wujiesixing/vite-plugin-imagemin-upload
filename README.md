# vite-plugin-imagemin-upload

English | [简体中文](./README_zh.md)

A Vite build plugin for image compression with `imagemin`, WebP / optional AVIF, and concurrent uploads to **AWS S3**, **Alibaba Cloud OSS** or custom storage. Tested with Vite 5, 6 and 7. Use Node 20+ subject to Vite's requirements (Vite 7 requires Node 20.19+ or 22.12+).

## Upgrading from 2.5

- The **Vite configuration** has changed. Replace `lossy`/`lossless` with `compress` and move `oss`/`s3` under `upload` with the corresponding `type`. Old option names are not read.
- Keep the existing HTML, Vue, CSS and polyfill imports. `?no-webp` stays on the original format. `@` requires the same Vite alias as before.
- Default mode is `production`. Only referenced JPEG, PNG and GIF files are selected by default. Bundled assets use quality **80**. Referenced `public/` files use **lossless** presets, keep their local URLs and never upload. Inlined data URLs are not separate bundle assets; use `?no-inline` or `build.assetsInlineLimit: 0` when needed.
- The preset retains progressive JPEG, `pngquant` speed 1 with `[quality/100, 1]`, `optipng` level 7, `gifsicle` level 3 and WebP method 6 or lossless level 9. A larger same-format result falls back to the original bytes.
- The remote key is still `<dir>/<Vite basename>` (including the Vite hash). For example `assets/logo-abc.png` becomes `my-app/images/logo-abc.png` and `my-app/images/logo-abc.webp`. Keep the same directory and Vite file naming to reuse old objects. Changing Vite's hash or asset naming can produce new keys.
- If `baseURL` is set, its target is **required**. A failed lookup/upload or a missing requested format fails the build, even with `logLevel: "silent"`. Offloaded files are removed from both local output and Vite's client/SSR manifests only after confirmation. Without `baseURL` the files stay local.

Compression workers, upload requests and the number of images in flight are bounded. Same-content encodes share in-flight work. Encoders and cloud SDKs load on demand, and remote checks are reused during upload.

`@vitejs/plugin-legacy` can be registered before or after this plugin. When Legacy emits SystemJS and ES bundles, each bundle gets its own rewritten URLs, but shared images are processed and counted once. The summary measures plugin work, not the time Vite spends compiling the other bundle.

## Installation

```bash
pnpm add -D vite-plugin-imagemin-upload
```

> **Note for pnpm v10+**: `imagemin-*` plugins download/build native binaries during install. Allow their build scripts in `package.json` (or run `pnpm approve-builds`):
>
> ```json
> {
>   "pnpm": {
>     "onlyBuiltDependencies": [
>       "cwebp-bin",
>       "gif2webp-bin",
>       "gifsicle",
>       "jpeg-recompress-bin",
>       "jpegtran-bin",
>       "mozjpeg",
>       "optipng-bin",
>       "pngquant-bin",
>       "zopflipng-bin"
>     ]
>   }
> }
> ```

## Quick Start

### 1. Compression Only (with WebP fallback)

```ts
// main.ts (SSR-safe)
import "vite-plugin-imagemin-upload/polyfill";
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { imageminUpload } from "vite-plugin-imagemin-upload";

export default defineConfig({
  plugins: [imageminUpload()],
});
```

### 2. Upload to Alibaba Cloud OSS or AWS S3

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { imageminUpload } from "vite-plugin-imagemin-upload";

export default defineConfig({
  plugins: [
    imageminUpload({
      upload: {
        type: "oss",
        baseURL: "https://your-bucket.oss-cn-hangzhou.aliyuncs.com",
        dir: "my-app/images",
        client: {
          region: "oss-cn-hangzhou",
          bucket: "your-bucket",
          accessKeyId: process.env.OSS_ACCESS_KEY_ID!,
          accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET!,
        },
      },
    }),
  ],
});
```

```ts
// AWS S3 example
imageminUpload({
  upload: {
    type: "s3",
    baseURL: "https://your-cdn.cloudfront.net",
    dir: "my-app/images",
    client: {
      region: "us-west-2",
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      },
    },
    head: { Bucket: "your-bucket" },
    put: { Bucket: "your-bucket", ACL: "public-read" },
  },
});
```

### 3. Multi-Target Upload (S3 + OSS Dual-Write) & Custom Uploader

At most one target may specify `baseURL` (used for rewriting built asset URLs):

```ts
imageminUpload({
  upload: [
    {
      type: "oss",
      name: "primary-oss",
      baseURL: "https://cdn.example.com",
      dir: "my-app/images",
      client: { /* ... */ },
    },
    {
      type: "s3",
      name: "backup-s3",
      dir: "my-app/images",
      failOnError: true, // also require this mirror
      client: { /* ... */ },
      head: { Bucket: "backup-bucket" },
      put: { Bucket: "backup-bucket" },
    },
    {
      type: "custom",
      name: "my-storage",
      dir: "my-app/images",
      exists: async (key) => myClient.exists(key),
      upload: async (key, buffer, meta) => myClient.put(key, buffer, meta.mime),
    },
  ],
});
```

## Configuration Reference

```ts
interface Options {
  /** Build mode(s) in which the plugin runs. Default: "production" */
  mode?: string | string[];
  /** Compression config, full custom rule array, or false to disable compression */
  compress?: boolean | CompressOptions | CompressRule[];
  /** Single upload target or array of targets (S3 / OSS / Custom) */
  upload?: UploadTarget | UploadTarget[];
  /** Max concurrent network HEAD/PUT operations. Default: 8 */
  uploadConcurrency?: number;
  /** Retry count for transient upload/head errors. Default: 2 */
  uploadRetries?: number;
  /** Require mirrors by default. The baseURL target is always required. Default: false */
  failOnUploadError?: boolean;
  /** Disk cache & CI remote-skip options, or false to disable */
  cache?: boolean | CacheOptions;
  /** Logging verbosity: "silent" | "info" | "verbose". Default: "info" */
  logLevel?: "silent" | "info" | "verbose";
}
```

### `compress`

```ts
interface CompressOptions {
  /** Asset quality (1-100). 100 selects the lossless presets. Default: 80 */
  quality?: number;
  /** Independent public/ quality. Default: 100 */
  publicQuality?: number;
  /** Progressive JPEG. Default: true */
  progressive?: boolean;
  /** Interlaced GIF / lossless PNG. Default: true */
  interlaced?: boolean;
  /** Generate WebP variant. Default: true */
  webp?: boolean;
  /** Generate AVIF variant (requires optional AVIF plugin or custom function). Default: false */
  avif?: boolean;
  /** Max concurrent imagemin child processes. Default: min(cpuCount, 8) */
  concurrency?: number;
  /** Compress images referenced from Vite publicDir. Default: true */
  public?: boolean;
  /** Custom rules evaluated before default extension rules (first match wins) */
  rules?: CompressRule[];
}
```

#### Custom Rules Example

`compress.rules` runs before the presets. Passing an array directly as `compress` replaces the presets entirely. Patterns can match the original source path or its emitted filename; `exclude` takes precedence for either path. `options: false` skips encoding, but a selected asset may still be uploaded unchanged.

```ts
imageminUpload({
  compress: {
    rules: [
      { filter: /\.svg$/i, options: { svgo: true } }, // opt in
      { filter: /\.webp$/i, options: { webp: { lossless: 9 } } },
      {
        // High-quality hero banners without WebP
        filter: { include: /hero/, exclude: /thumb/ },
        type: "asset",
        options: {
          mozjpeg: { quality: 92, progressive: true },
          webp: false,
        },
      },
      {
        // Skip compression completely for raw/ directory
        filter: /assets\/raw\//,
        options: false,
      },
    ],
  },
});
```

### AVIF Support

Enable AVIF for JPEG/PNG globally (`compress: { avif: true }`), per rule, or per image (`?avif`). It is off by default. If an encoder is missing or returns the wrong format, the build stops rather than publishing a broken URL.

- Install either `imagemin-avif` or `@vheemstra/imagemin-avifenc` (loaded dynamically on demand), **or**
- Pass a custom `imagemin` plugin function directly via `options.avif`:

```ts
imageminUpload({
  compress: {
    rules: [
      {
        filter: /\.(jpe?g|png)$/i,
        options: {
          mozjpeg: { quality: 80 },
          webp: { quality: 80, method: 6 },
          avif: myCustomAvifPlugin,
        },
      },
    ],
  },
});
```

When both `avif` and `webp` are enabled:
- **HTML / JS**: emits `image.avif?from-format=jpg&fallback=webp`; the polyfill gracefully degrades AVIF → WebP → original format.
- **CSS**: emits cascading rules (`base` → `body.webp` → `body.avif`) so browsers pick the best supported format automatically.

### Per-Image URL Query Parameters

Plugin-specific parameters are automatically stripped from the final production URL while keeping your own query parameters and `#hash`:

```html
<!-- Disable WebP for a specific image -->
<img src="@/assets/logo.png?no-webp" />
<img src="@/assets/logo.png?webp=false" />

<!-- Override quality (100 = lossless) -->
<img src="@/assets/banner.jpg?quality=92" />

<!-- Enable AVIF for a specific image -->
<img src="@/assets/hero.png?avif" />

<!-- Skip compression for a specific image -->
<img src="@/assets/pixel.png?no-compress" />
```

```css
.logo { background-image: url("@/assets/images/logo.png?no-webp"); }
```

Format choices are per reference: `logo.png?no-webp` and `logo.png` can coexist. If a single build requests different encodings of one file (e.g. `?no-compress`, `?quality=90` and normal), the normal output keeps its name. Additional encodings receive deterministic `-raw`, `-q90`, etc. suffixes before the extension. If your output naming would overwrite another asset or flat CDN key, the plugin stops with a collision error.

### CI Caching Best Practices

Persist the same project-specific cache directory across builds. Do not key it exclusively by Git commit. The normal configuration needs no cache options.

```ts
imageminUpload({
  cache: {
    dir: ".cache/imagemin-upload",
    fingerprint: "auto",
    skipCompressIfRemoteExists: true,
    uploadPolicy: "reuse",
    maxAgeMs: 90 * 86_400_000,
    maxBytes: 5 * 1024 ** 3,
    version: "1", // Bump when external state used by custom plugins changes
  },
});
```

**Local reuse.** The default directory is `<root>/node_modules/.cache/vite-plugin-imagemin-upload`. The `viu-v4` namespace is independent of older caches; the first run may perform HEAD requests but does not rename old cloud objects. Index shards load on demand and merge changes under a write lock. Compression entries expire after 90 unused days and share a 5 GiB blob budget. Each original-format, WebP and AVIF recipe has its own key including effective encoder options and installed versions. A missing WebP does not invalidate a valid JPEG. Cached blobs are content-checked when read.

`fingerprint: "auto"` trusts supported Rollup `[name]-[hash]` templates with matching source names and at least eight hash characters. It also reuses public-file digests when size, device, inode, mtime and ctime agree. Use `"content"` if another plugin modifies emitted bytes in place or file metadata is unreliable. `cache: false` disables disk caching and early remote skipping. `{ enabled: false, skipCompressIfRemoteExists: true }` allows remote checks on stateless CI.

**Remote validation.** By default the plugin trusts a matching receipt for Vite content-hashed assets and rechecks other names after 24 hours. Set `cache.uploadStrategy` to change this:

- `"immutable"`: trust matching stored records until explicitly cleared. Only use when objects are not deleted outside the build.
- `"ttl"`: recheck after `cache.uploadTtlMs` (default 24 hours). Providing a TTL by itself selects this mode.
- `"always"` or `uploadTtlMs: 0`: recheck on every build, including hashed keys. Use this after manual deletes to repair missing objects. **A deleted object cannot be detected while its cached record is trusted.**

**Upload policy.** Existence is not a content comparison. Successful PUTs and HEAD checks are recorded separately. Choose `cache.uploadPolicy` globally or `uploadPolicy` per destination:

- `"reuse"` (default): keep existing cloud objects, including v2.5 objects. A quality change alone does not replace them.
- `"changed"`: replace a changed source or recipe at the same key only if a prior successful PUT is recorded. Objects discovered by HEAD alone are preserved, including after loss of the local ledger.
- `"overwrite"`: upload all selected objects, including historical ones, without a HEAD. Use a new directory instead if old deployments must keep their bytes.

For manual maintenance, run this outside an active build. It never deletes cloud objects. Clearing the upload ledger also discards knowledge of prior PUTs.

```ts
import { clearImageCache } from "vite-plugin-imagemin-upload";
await clearImageCache({ dir: ".cache/imagemin-upload", scope: "compression" });
// scope: "compression" | "uploads" | "all" (default). Omit dir for the default cache.
```

### Upload Target Common Options

Every target (`s3`, `oss`, `custom`) supports:
- `name?: string` — label used in summary logs and upload cache ledger isolation
- `baseURL?: string` — CDN domain (at most one target may define it)
- `dir: string` — remote directory prefix
- `preservePath?: boolean` — keep relative path (e.g. `dir/assets/logo-hash.webp`) instead of flattening to `basename` (`dir/logo-hash.webp`). Default: `false`
- `overwrite?: boolean` — always upload even if object already exists remotely. Default: `false`
- `uploadPolicy?: "reuse" | "changed" | "overwrite"` — per-target policy. `overwrite: true` takes precedence.
- `failOnError?: boolean` — override `failOnUploadError` for a mirror. A target with `baseURL` cannot be made optional.

## Development

- `pnpm typecheck` checks the Node and browser sources.
- `pnpm test` builds the package and runs Vitest plus the actual ESM and CommonJS entry points against Vite 5/6/7, including Legacy in both registration orders, SSR manifests, a Vue SFC and incremental cache scenarios.
- `pnpm test:stress` builds 1,000 generated SVGs with 2,000 references using SVGO and an in-memory object store. It checks the network concurrency limit and cold, warm and fresh-CI request counts. Set `VIU_STRESS_COUNT` to change the size.

These tests do not read the example project's cloud configuration or write to real buckets.

## License

MIT
