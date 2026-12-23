# vite-plugin-imagemin-upload

[English](./README.md) | 简体中文

一个基于 `imagemin` 的 Vite 构建图片压缩与上传插件，支持 WebP / 可选 AVIF 生成（附带 CSS 与 SSR 安全降级脚本）、分层持久化缓存，以及并发上传到 **AWS S3**、**阿里云 OSS** 或自定义对象存储。已通过 Vite 5、6、7 实测验证，要求 Node 20+（若使用 Vite 7，需满足 Vite 7 的 Node 20.19+ 或 22.12+ 要求）。

## 从 2.5 升级指南

- **Vite 插件配置已全面重构**：移除了旧版 `lossy` / `lossless` 与顶层 `oss` / `s3` 字段，统一改为 `compress` 与 `upload`（通过 `type` 区分目标），旧版字段不会生效。
- **业务侧写法保持 100% 兼容**：原有 HTML、Vue 模板、CSS 中的图片引用以及 `polyfill` 引入方式均无需修改；`?no-webp` 仍保持原格式输出；`@` 别名与之前一样依赖 Vite 自身的 `resolve.alias` 配置。
- **默认行为对齐 2.5**：默认仅在 `production` 模式生效；默认仅处理被引用的 JPEG、PNG、GIF；打包资源（`assets`）默认有损质量 **80**，被引用的 `public/` 图片默认走**无损**预设、保留本地 URL 且不会上传云端。被 Vite 内联为 `data:` URI 的小图不作为独立资源处理，如需独立处理可加 `?no-inline` 或配置 `build.assetsInlineLimit: 0`。
- **保留最高画质默认预设**：默认参数继续保持渐进式 JPEG、`pngquant` `speed: 1` + `quality: [quality/100, 1]`、`optipng` `optimizationLevel: 7`、`gifsicle` `optimizationLevel: 3`、WebP 有损 `method: 6` / 无损 `lossless: 9`。同格式压缩后体积变大时自动回退使用原图。
- **云端对象 Key 与 2.5 完全一致**：默认采用平铺 Key `<dir>/<Vite 文件名>`（含 Vite 内容哈希），例如 `assets/logo-abc.png` 对应 `my-app/images/logo-abc.png` 与 `my-app/images/logo-abc.webp`。保持目录和 Vite 文件命名规则不变即可直接复用 2.5 历史云端图片，无需迁移或重传。
- **防 404 构建门禁**：配置了 `baseURL` 的主目标默认**强制成功**；主目标查询/上传失败或任一承诺输出的格式（原图/WebP/AVIF）缺失时，即使 `logLevel: "silent"` 也会直接中止构建。仅在确认就绪后才会从本地产物以及 Vite 客户端 / SSR Manifest 中移除对应图片；未配置 `baseURL` 时图片保留在本地产物中。

压缩并发、上传并发与处理流水线均有界可控；相同内容的并发编码会自动复用；编码器与云存储 SDK 按需懒加载；远端 `HEAD` 查询结果会在上传阶段直接复用，不重复请求。

兼容 `@vitejs/plugin-legacy`，无论注册在 `legacy()` 之前还是之后均可正常工作：Legacy 与现代浏览器两套产物各自获得正确的改写 URL，但共享图片只压缩、上传与统计一次。构建日志统计的是插件自身耗时，不包含 Vite 编译另一套产物的时间。

## 安装

```bash
pnpm add -D vite-plugin-imagemin-upload
```

> **pnpm v10+ 注意事项**：`imagemin-*` 依赖在安装阶段需要执行构建脚本下载/准备原生二进制文件。请在业务项目的 `package.json` 中放行这些依赖（或执行 `pnpm approve-builds`）：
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

## 快速开始

### 1. 仅本地压缩（带 WebP 兼容降级）

```ts
// main.ts（支持 SSR 环境直接引入）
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

### 2. 上传到阿里云 OSS 或 AWS S3

```ts
// vite.config.ts（阿里云 OSS 示例）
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
// AWS S3 示例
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

### 3. 多目标同时上传（如 OSS + S3 双写）与自定义上传器

配置多个目标时，最多只能有一个目标指定 `baseURL`（用于改写构建产物中的图片地址）：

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
      failOnError: true, // 将该镜像目标也设为必须成功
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

## 配置参考

```ts
interface Options {
  /** 启用插件的 Vite 构建模式，默认："production" */
  mode?: string | string[];
  /** 压缩配置、完整自定义规则数组，或设为 false 关闭压缩 */
  compress?: boolean | CompressOptions | CompressRule[];
  /** 单个上传目标或目标数组（支持 s3 / oss / custom） */
  upload?: UploadTarget | UploadTarget[];
  /** 最大网络并发 HEAD/PUT 数，默认：8 */
  uploadConcurrency?: number;
  /** 网络临时异常重试次数，默认：2 */
  uploadRetries?: number;
  /** 镜像目标失败时是否中断构建（配置了 baseURL 的主目标始终必选），默认：false */
  failOnUploadError?: boolean;
  /** 磁盘缓存与远端跳过配置，设为 false 可完全关闭 */
  cache?: boolean | CacheOptions;
  /** 日志级别："silent" | "info" | "verbose"，默认："info" */
  logLevel?: "silent" | "info" | "verbose";
}
```

### `compress` 压缩配置

```ts
interface CompressOptions {
  /** 打包图片（assets）压缩质量（1-100），100 时走无损预设，默认：80 */
  quality?: number;
  /** public/ 目录图片独立压缩质量，默认：100（无损） */
  publicQuality?: number;
  /** 渐进式 JPEG，默认：true */
  progressive?: boolean;
  /** 交错式 GIF / 无损 PNG，默认：true */
  interlaced?: boolean;
  /** 是否生成 WebP，默认：true */
  webp?: boolean;
  /** 是否生成 AVIF（需安装可选 AVIF 插件或传入自定义函数），默认：false */
  avif?: boolean;
  /** 最大并发 imagemin 子进程数，默认：min(CPU 核数, 8) */
  concurrency?: number;
  /** 是否压缩 Vite publicDir 中被引用的图片，默认：true */
  public?: boolean;
  /** 自定义规则，优先于默认扩展名预设匹配（首条命中生效） */
  rules?: CompressRule[];
}
```

#### 自定义规则示例

`compress.rules` 会在默认预设之前匹配；若直接向 `compress` 传入规则数组，则会完全替代默认预设。`filter` 同时支持匹配源文件路径和构建输出路径，其中 `exclude` 对任一路径命中即排除。设置 `options: false` 表示跳过压缩编码，但被选中的资源在配置上传时仍会原样上传。

```ts
imageminUpload({
  compress: {
    rules: [
      { filter: /\.svg$/i, options: { svgo: true } }, // 按需开启 SVG 压缩
      { filter: /\.webp$/i, options: { webp: { lossless: 9 } } },
      {
        // 首屏 Banner 提高画质并关闭 WebP
        filter: { include: /hero/, exclude: /thumb/ },
        type: "asset",
        options: {
          mozjpeg: { quality: 92, progressive: true },
          webp: false,
        },
      },
      {
        // raw/ 目录完全跳过压缩
        filter: /assets\/raw\//,
        options: false,
      },
    ],
  },
});
```

### AVIF 支持

支持全局开启（`compress: { avif: true }`）、按规则开启或通过 URL 参数单图开启（`?avif`），默认关闭。若编码器未安装或返回非 AVIF 格式，构建会立即报错中止，防止发布失效链接。

- 按需安装 `imagemin-avif` 或 `@vheemstra/imagemin-avifenc`（运行时动态加载），**或**
- 直接在 `options.avif` 中传入自定义 `imagemin` 插件函数：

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

当同时开启 `avif` 和 `webp` 时：
- **HTML / JS**：输出 `image.avif?from-format=jpg&fallback=webp`，运行时 `polyfill` 会按 `AVIF -> WebP -> 原格式` 逐级降级。
- **CSS**：生成级联规则（基础原图 → `body.webp` → `body.avif`），浏览器自动按最高支持格式加载。

### 单图 URL 查询参数

插件专用参数会在最终生产 URL 中自动剥离，同时原样保留业务查询参数与 `#hash`：

```html
<!-- 单图禁用 WebP -->
<img src="@/assets/logo.png?no-webp" />
<img src="@/assets/logo.png?webp=false" />

<!-- 单独指定画质（100 表示无损） -->
<img src="@/assets/banner.jpg?quality=92" />

<!-- 单图启用 AVIF -->
<img src="@/assets/hero.png?avif" />

<!-- 单图跳过压缩 -->
<img src="@/assets/pixel.png?no-compress" />
```

```css
.logo { background-image: url("@/assets/images/logo.png?no-webp"); }
```

格式选择按引用生效：同一项目中 `logo.png?no-webp` 与 `logo.png` 可以安全共存。若同一次构建中对同一原图请求了不同编码结果（如 `?no-compress`、`?quality=90` 与默认配置），常规产物保持原名，其余变体会在扩展名前追加确定的 `-raw`、`-q90` 等后缀。若输出命名会覆盖已有资源或产生平铺云端 Key 冲突，插件会直接报错中止。

### CI 与长期增量缓存最佳实践

建议在 CI 中持久化项目专属的缓存目录（不要只按 Git commit 哈希作为缓存键）。日常项目使用默认缓存配置即可，无需额外参数：

```ts
imageminUpload({
  cache: {
    dir: ".cache/imagemin-upload",
    fingerprint: "auto",
    skipCompressIfRemoteExists: true,
    uploadPolicy: "reuse",
    maxAgeMs: 90 * 86_400_000,
    maxBytes: 5 * 1024 ** 3,
    version: "1", // 当自定义插件依赖外部状态变化时递增
  },
});
```

**本地分层复用**：默认缓存目录为 `<root>/node_modules/.cache/vite-plugin-imagemin-upload`，采用独立的 `viu-v4` 命名空间（首次运行可能发一次 `HEAD` 建立账本，但不会改动历史云端对象名）。索引按 64 个分片按需加载，并在写锁保护下增量合并，支持多进程并发安全写入。压缩条目默认保留 90 天、Blob 总容量上限 5 GiB（LRU 淘汰）。原格式、WebP、AVIF 各自独立缓存（键包含原图哈希、对应格式生效参数及已安装编码器版本），单个格式缺失或损坏只会补算该格式；读取缓存 Blob 时会校验内容完整性。

`fingerprint: "auto"` 会信任标准 Rollup `[name]-[hash]` 内容哈希模板（至少 8 位且与源文件名匹配），并在 `public/` 文件大小、设备号、inode、mtime、ctime 均未变化时复用摘要；若存在其他插件原地改写资源字节或文件元数据不可靠，可设为 `"content"` 强制每次计算内容哈希。`cache: false` 关闭磁盘缓存与远端跳过；无状态 CI 可配置 `{ enabled: false, skipCompressIfRemoteExists: true }` 保留远端存在即跳过压缩的能力。

**远端验证策略（`cache.uploadStrategy`）**：默认对带可信 Vite 哈希的资源长期信任本地记录，对其余文件名按 24 小时 TTL 重新验证：

- `"immutable"`：长期信任已匹配的本地上传记录，仅适用于云端对象不会被外部删除的场景。
- `"ttl"`：超过 `cache.uploadTtlMs`（默认 24 小时）后重新发 `HEAD` 验证；单独配置了 `uploadTtlMs` 时自动切换此策略。
- `"always"` 或 `uploadTtlMs: 0`：每次构建都发 `HEAD` 核验。人工删除过云端图片时，可临时开启该项以自动补传缺失对象。**注意：在本地记录仍受信任期间，插件不会主动发现云端被人工删除的文件。**

**上传更新策略（`cache.uploadPolicy` / 目标级 `uploadPolicy`）**：对象存在不代表内容与当前压缩配置一致。插件将实际 `PUT` 成功记录与 `HEAD` 探活记录分开保存：

- `"reuse"`（默认）：只要云端存在即复用（兼容 2.5 历史图片），单纯修改压缩质量不会覆盖已有云端文件。
- `"changed"`：当同 Key 下源图或编码配置变化时，**仅替换有本地历史 `PUT` 记录的对象**；仅通过 `HEAD` 发现的历史对象（包括本地账本丢失后的旧对象）继续保留不被误覆盖。
- `"overwrite"`：跳过 `HEAD` 强制重新上传全部选中对象（含历史图片）。若线上旧版本仍需引用旧字节，请改用新目录而不是原地覆盖。

如需手动清理本地缓存（**仅影响本地磁盘，绝不删除云端对象**；清理 `uploads` 会一并清空历史 `PUT` 记录），请在非构建期间调用：

```ts
import { clearImageCache } from "vite-plugin-imagemin-upload";

await clearImageCache({ dir: ".cache/imagemin-upload", scope: "compression" });
// scope 可选："compression" | "uploads" | "all"（默认）。不传 dir 则清理默认缓存目录。
```

### 上传目标通用配置

所有目标（`s3`、`oss`、`custom`）均支持以下公共字段：

- `name?: string` — 日志展示名称及上传缓存隔离标识
- `baseURL?: string` — CDN 域名（多目标时最多只能配置一个）
- `dir: string` — 云端目录前缀
- `preservePath?: boolean` — 是否保留相对路径（如 `dir/assets/logo-hash.webp`），默认 `false`（平铺为 `dir/logo-hash.webp`，与 2.5 保持一致）
- `overwrite?: boolean` — 是否无视远端已存在强制覆盖上传，默认 `false`
- `uploadPolicy?: "reuse" | "changed" | "overwrite"` — 目标级上传策略；若设置了 `overwrite: true` 则以覆盖优先
- `failOnError?: boolean` — 覆盖全局 `failOnUploadError`；配置了 `baseURL` 的主目标不可设为可选

## 开发与测试

- `pnpm typecheck`：校验 Node 端与浏览器端 TypeScript 类型。
- `pnpm test`：打包产物并执行全部 Vitest 测试，以及针对 Vite 5 / 6 / 7 真实 ESM 与 CommonJS 入口的集成测试（覆盖 Legacy 两种注册顺序、SSR Manifest、Vue SFC 与长期增量缓存场景）。
- `pnpm test:stress`：使用真实 SVGO 与内存存储运行 1,000 张 SVG / 2,000 次引用的压力测试，验证并发上限及冷构建、热缓存、全新 CI 三种场景下的请求次数（可通过 `VIU_STRESS_COUNT` 调整规模）。

以上测试均不读取示例项目的云端配置，也不会写入真实云存储。

## License

MIT
