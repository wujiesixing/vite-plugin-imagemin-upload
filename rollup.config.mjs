import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import terser from "@rollup/plugin-terser";
import typescript from "@rollup/plugin-typescript";
import dts from "rollup-plugin-dts";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8"));

const external = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.optionalDependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
  "imagemin-avif",
  "@vheemstra/imagemin-avifenc",
];

function isExternal(id) {
  return external.some((dep) => id === dep || id.startsWith(`${dep}/`));
}

function cleanupTempTypes() {
  return {
    name: "cleanup-temp-types",
    async closeBundle() {
      await rm(new URL("./dist/types", import.meta.url), {
        recursive: true,
        force: true,
      });
    },
  };
}

export default [
  {
    input: "src/index.ts",
    external: isExternal,
    output: [
      {
        file: "dist/index.js",
        format: "es",
      },
      {
        file: "dist/index.cjs",
        format: "cjs",
        exports: "named",
        interop: "auto",
        dynamicImportInCjs: true,
      },
    ],
    plugins: [
      typescript({
        tsconfig: "tsconfig.node.json",
        declaration: true,
        declarationDir: "dist/types",
        outDir: "dist",
      }),
    ],
  },
  {
    input: "src/polyfill.ts",
    output: [
      {
        file: "dist/polyfill.js",
        format: "es",
      },
      {
        file: "dist/polyfill.cjs",
        format: "cjs",
      },
    ],
    plugins: [
      typescript({
        tsconfig: "tsconfig.dom.json",
        declaration: true,
        declarationDir: "dist/types",
        outDir: "dist",
      }),
      terser(),
    ],
  },
  {
    input: "dist/types/index.d.ts",
    external: isExternal,
    output: {
      file: "dist/index.d.ts",
      format: "es",
    },
    plugins: [dts()],
  },
  {
    input: "dist/types/polyfill.d.ts",
    output: {
      file: "dist/polyfill.d.ts",
      format: "es",
    },
    plugins: [dts(), cleanupTempTypes()],
  },
];
