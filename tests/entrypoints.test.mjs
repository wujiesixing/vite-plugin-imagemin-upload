// Run in plain Node, outside Vitest's module interop, against the actual exports.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import legacy from "@vitejs/plugin-legacy";
import vue from "@vitejs/plugin-vue";

const require = createRequire(import.meta.url);
const pkg = "vite-plugin-imagemin-upload";
const root = process.cwd().replaceAll("\\", "/");
const page = `${root}/pages/entry-test.html`;
const js = `${root}/entry-test.js`;
const css = `${root}/entry-test.css`;
const virtual = {
  name: "in-memory-project",
  enforce: "pre",
  resolveId(id) {
    if (id === page) return page;
    if (id === "/entry-test.js") return js;
    if (id === "/entry-test.css") return css;
  },
  load(id) {
    if (id === page)
      return `<!DOCTYPE html>
      <img src="/tests/fixtures/assets/6.png?no-webp">
      <script type="module" src="/entry-test.js"></script>`;
    if (id === js)
      return `import "/entry-test.css";
      import banner from "/tests/fixtures/assets/5.jpg"; console.log(banner)`;
    if (id === css) return `.bg { background-image: url("/tests/fixtures/assets/5.jpg") }`;
  },
};

const common = { root, configFile: false, envFile: false, publicDir: false, logLevel: "silent" };
const buildOptions = {
  write: false,
  assetsInlineLimit: 0,
  modulePreload: false,
  minify: false,
  rollupOptions: { input: page },
};

for (const version of ["vite5", "vite6", "vite"]) {
  const { build, version: installed } = await import(version);
  for (const entry of ["import", "require"]) {
    test(`Vite ${installed} / ${entry}: relative HTML, JS and CSS share real WebP output`, async () => {
      const load = entry === "require" ? require : (name) => import(name);
      const { imageminUpload } = await load(pkg);
      assert.equal(typeof (await load(`${pkg}/polyfill`)).rewriteImageUrl, "function");
      const { output } = await build({
        ...common,
        base: "./",
        build: buildOptions,
        plugins: [virtual, imageminUpload({ cache: false })],
      });
      const webp = output.find((f) => f.fileName.endsWith(".webp"));
      assert.ok(webp);
      assert.equal(Buffer.from(webp.source).toString("ascii", 8, 12), "WEBP");
      const png = output.find((f) => f.fileName.endsWith(".png"));
      const html = output.find((f) => f.fileName.endsWith(".html")).source;
      const styles = output.find((f) => f.fileName.endsWith(".css")).source;
      const code = output.find((f) => f.type === "chunk").code;
      assert.ok(html.includes(`../${png.fileName}`));
      assert.match(code, /new URL\(.*import\.meta\.url\)/);
      assert.ok(code.includes(`./${webp.fileName.slice("assets/".length)}?from-format=jpg`));
      assert.ok(styles.includes(webp.fileName.slice("assets/".length)));
      assert.match(styles, /body\.webp/);
      assert.doesNotMatch(`${html}${code}${styles}`, /__VIU_|no-webp|to-format=/);
    });
  }

  test(`Vite ${installed}: CDN-only files are absent from both manifests`, async () => {
    const { imageminUpload } = await import(pkg);
    const lookedUp = new Set();
    const { output } = await build({
      ...common,
      build: { ...buildOptions, manifest: "client.json", ssrManifest: "server.json" },
      plugins: [
        virtual,
        imageminUpload({
          cache: { enabled: false },
          logLevel: "silent",
          upload: {
            type: "custom",
            dir: "legacy/images",
            baseURL: "https://cdn.invalid",
            exists: async (key) => {
              lookedUp.add(key);
              return true;
            },
            upload: async () => assert.fail("Existing v2.5 keys must not be uploaded"),
          },
        }),
      ],
    });
    assert.equal(lookedUp.size, 3);
    for (const key of lookedUp) assert.match(key, /^legacy\/images\/[^/]+$/);
    for (const name of ["client.json", "server.json"]) {
      const manifest = output.find((f) => f.fileName === name);
      assert.ok(manifest, name);
      assert.doesNotMatch(String(manifest.source), /assets\/[56]-[^"]+\.(jpg|png|webp)/);
    }
    assert.ok(output.every((f) => !/\.(jpg|png|webp)$/.test(f.fileName)));
    assert.match(
      output.find((f) => f.type === "chunk").code,
      /https:\/\/cdn.invalid\/legacy\/images\/5-/,
    );
  });
}

for (const legacyFirst of [true, false]) {
  test(`Legacy first=${legacyFirst}: share image work and keep both bundles and manifests valid`, async () => {
    const { build } = await import("vite");
    const { imageminUpload } = await import(pkg);
    const heads = [],
      puts = [];
    const compatibility = legacy({ polyfills: false });
    const images = imageminUpload({
      cache: { enabled: false },
      upload: {
        type: "custom",
        dir: "ssr/images",
        baseURL: "https://mock.invalid",
        exists: async (key) => {
          heads.push(key);
          return false;
        },
        upload: async (key) => {
          puts.push(key);
        },
      },
    });
    const outputs = await build({
      ...common,
      build: { ...buildOptions, manifest: true, ssrManifest: true },
      plugins: [virtual, ...(legacyFirst ? [compatibility, images] : [images, compatibility])],
    });
    assert.equal(outputs.length, 2);
    assert.equal(heads.length, 3);
    assert.equal(new Set(heads).size, 3);
    assert.deepEqual(puts.sort(), heads.sort());
    for (const { output } of outputs) {
      const js = output
        .filter((f) => f.type === "chunk")
        .map((f) => f.code)
        .join("\n");
      assert.match(js, /mock.invalid\/ssr\/images\/5-[^"']+\.webp/);
      assert.doesNotMatch(js, /__VIU_/);
      for (const file of output.filter((f) => f.fileName.endsWith("manifest.json"))) {
        assert.doesNotMatch(String(file.source), /assets\/[56]-[^"]+\.(jpg|png|webp)/);
      }
    }
  });
}

test("Vue SFC: v2.5 @ alias, template and scoped style opt out of WebP", async () => {
  const { build } = await import("vite");
  const { imageminUpload } = await import(pkg);
  const sfc = `${root}/Compatibility.vue`;
  const { output } = await build({
    ...common,
    resolve: { alias: { "@": resolve("tests/fixtures") } },
    build: {
      ...buildOptions,
      rollupOptions: { input: sfc, external: ["vue"], preserveEntrySignatures: "strict" },
    },
    plugins: [
      {
        name: "sfc-input",
        enforce: "pre",
        resolveId: (id) => (id === sfc ? id : null),
        load: (id) =>
          id === sfc
            ? `
        <template><img src="@/assets/6.png?no-webp" /></template>
        <style scoped>.logo{background-image:url("@/assets/6.png?no-webp")}</style>`
            : null,
      },
      vue(),
      imageminUpload({ cache: false, logLevel: "silent" }),
    ],
  });
  const png = output.find((f) => f.fileName.endsWith(".png"));
  assert.ok(png);
  assert.ok(output.find((f) => f.type === "chunk").code.includes(png.fileName));
  assert.ok(output.find((f) => f.fileName.endsWith(".css")).source.includes(png.fileName));
  assert.ok(output.every((f) => !f.fileName.endsWith(".webp")));
});
