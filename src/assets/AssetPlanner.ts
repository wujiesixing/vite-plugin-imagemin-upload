import { extname } from "node:path";
import type { OutputBundle } from "rollup";
import {
  getEnabledModernFormats,
  matchCompressRule,
  resolveEffectivePluginMap,
} from "../options/rules";
import parseResourceQuery from "../parseResourceQuery";
import type {
  AssetType,
  ImageminPluginMap,
  ModernFormat,
  ResolvedOptions,
  ResourceQueryOptions,
} from "../types";
import { getRemoteKey, PLUGIN_NAME, replaceExtension } from "../utils";

export interface ImageOutput {
  filename: string;
  plugins: ImageminPluginMap | false;
}

export interface ImageSource {
  type: AssetType;
  filename: string;
  original?: string;
  rule: ImageminPluginMap | false;
  outputs: Map<string, ImageOutput>;
  primary?: string;
}

export interface ImageReference {
  output: ImageOutput;
  formats: ModernFormat[];
  suffix: string;
  remote: boolean;
}

export function expectedFiles(output: ImageOutput) {
  const { filename, plugins } = output;
  return [
    filename,
    ...getEnabledModernFormats(plugins, filename).map((format) =>
      replaceExtension(filename, format),
    ),
  ];
}

// Format opt-outs affect a reference, not the source. Only settings that can
// change the encoded bytes need distinct output names for the same source.
function recipeKey(query: ResourceQueryOptions): string {
  if (query.compress === false) return "raw";
  return [
    query.quality && `q${query.quality}`,
    query.progressive !== undefined && `p${Number(query.progressive)}`,
    query.interlaced !== undefined && `i${Number(query.interlaced)}`,
  ]
    .filter(Boolean)
    .join("-");
}

export default class AssetPlanner {
  private readonly sources = new Map<string, ImageSource | null>();

  constructor(
    private readonly options: ResolvedOptions,
    private readonly bundle: OutputBundle,
    shared: readonly ImageSource[] = [],
  ) {
    for (const source of shared) this.sources.set(`${source.type}:${source.filename}`, source);
  }

  private source(type: AssetType, filename: string): ImageSource | null {
    const id = `${type}:${filename}`;
    const existing = this.sources.get(id);
    if (existing !== undefined) return existing;

    const file = type === "asset" ? this.bundle[filename] : undefined;
    const original =
      file?.type === "asset"
        ? (file.originalFileNames?.[0] ?? file.originalFileName ?? file.name)
        : undefined;
    const rule = matchCompressRule(this.options.rules, filename, type, original);
    const uploadOnly =
      type === "asset" && !this.options.compressEnabled && this.options.uploadTargets.length;
    const source =
      rule || uploadOnly
        ? {
            type,
            filename,
            original,
            rule: rule?.options ?? false,
            outputs: new Map<string, ImageOutput>(),
          }
        : null;
    this.sources.set(id, source);
    return source;
  }

  reference(type: AssetType, url: string): ImageReference {
    const { filepath, cleanedFilename, query } = parseResourceQuery(url);
    const source = this.source(type, filepath);
    const suffix = cleanedFilename.slice(cleanedFilename.search(/[?#]|$/));
    if (!source) {
      return { output: { filename: filepath, plugins: false }, formats: [], suffix, remote: false };
    }

    const defaults = type === "public" ? this.options.publicCompress : this.options.globalCompress;
    const plugins =
      !this.options.hasCustomRules && !Object.keys(query).length
        ? source.rule
        : resolveEffectivePluginMap(source.rule, query, filepath, defaults);
    const formats = getEnabledModernFormats(plugins, filepath);
    const key = source.rule ? recipeKey(query) : "";
    let output = source.outputs.get(key);
    if (!output) {
      output = { filename: filepath, plugins };
      source.outputs.set(key, output);
    } else if (output.plugins && plugins && output.plugins !== plugins) {
      // Union the encoders, but never enable WebP on a ?no-webp reference.
      output.plugins = {
        ...output.plugins,
        ...(plugins.webp && { webp: plugins.webp }),
        ...(plugins.gif2webp && { gif2webp: plugins.gif2webp }),
        ...(plugins.avif && { avif: plugins.avif }),
      };
    }
    return {
      output,
      formats: type === "asset" ? formats : [],
      suffix,
      remote: type === "asset" && !!this.options.primaryTarget,
    };
  }

  finish(): ImageSource[] {
    const sources: ImageSource[] = [];
    const claimed = new Map<string, string>();
    const claim = (path: string, source: string) => {
      const previous = claimed.get(path);
      if (previous) {
        throw new Error(
          `[${PLUGIN_NAME}] Output collision: ${previous} and ${source} both produce ${path}.`,
        );
      }
      claimed.set(path, source);
    };
    for (const source of this.sources.values()) {
      if (!source) continue;
      const { filename, type, outputs } = source;
      // A SystemJS reference may already have been rendered. Keep its mapping
      // when the modern output adds e.g. an HTML-only recipe.
      const primary = (source.primary ??= outputs.has("") ? "" : [...outputs.keys()].sort()[0]);
      for (const [key, output] of outputs) {
        // Preserve v2.5 keys for the normal recipe, regardless of reference order.
        if (key !== primary) {
          const ext = extname(filename);
          output.filename = `${filename.slice(0, -ext.length)}-${key || "default"}${ext}`;
        }
        for (const name of expectedFiles(output)) {
          if (name !== filename && this.bundle[name]) {
            throw new Error(`[${PLUGIN_NAME}] ${filename} would overwrite ${name}.`);
          }
          claim(`local:${name}`, filename);
          if (type === "asset") {
            for (const target of this.options.uploadTargets) {
              claim(
                `${target.targetHash}:${getRemoteKey(name, target.dir, target.preservePath)}`,
                filename,
              );
            }
          }
        }
      }
      sources.push(source);
    }
    return sources;
  }
}
