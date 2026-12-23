import type { OutputBundle } from "rollup";
import type { AssetType, ResolvedOptions } from "../types";
import { defaultImages, supportedImages } from "../options/defaults";
import { cleanUrl, md5, PLUGIN_NAME, bufferView } from "../utils";
import { transformModernCss } from "../cssPlugin";
import { type Host, relativeBase, renderImageUrl } from "../transform/url";
import AssetPlanner, { type ImageReference, type ImageSource } from "./AssetPlanner";

interface CapturedUrl {
  filename: string;
  type: AssetType;
  hostType: Host;
  ssr: boolean;
}

export interface OutputPlan {
  sources: ImageSource[];
  references: Map<string, { ref: ImageReference; context: CapturedUrl }>;
}

const tokenRE = /__VIU_[a-f0-9]{32}__/g;
// Vite appends the original query and fragment *after* renderBuiltUrl in HTML.
// Only read suffixes attached to tokens issued by this plugin, never other URLs.
const htmlTokenRE = /__VIU_[a-f0-9]{32}__(?:[?#](?:[^\s"'`<>(),]|,(?!\s|__VIU_))*)?/g;

export default class AssetRegistry {
  private readonly captured = new Map<string, CapturedUrl>();

  constructor(
    private readonly options: ResolvedOptions,
    private readonly signature: string,
  ) {}

  clear() {
    this.captured.clear();
  }

  capture(url: CapturedUrl, base: string) {
    const { type, filename, hostType, ssr } = url;
    const { compressEnabled, processPublic, hasCustomRules, uploadTargets } = this.options;
    if (type === "public" && !processPublic) return;
    if (!compressEnabled && !uploadTargets.length) return;
    const include = hasCustomRules || !compressEnabled ? supportedImages : defaultImages;
    if (!include.test(cleanUrl(filename))) return;

    // Rollup hashes JS/CSS before originalFileNames becomes available. Make the
    // token stable across builds and sensitive to the source URL and output policy.
    const key = md5(JSON.stringify([this.signature, base, type, hostType, ssr, filename]));
    const token = `__VIU_${key}__`;
    this.captured.set(token, url);
    if (hostType === "js" && !ssr && relativeBase(base)) {
      return { runtime: `new URL("${token}", import.meta.url).href` };
    }
    return token;
  }

  async plan(bundle: OutputBundle, base: string, shared?: OutputPlan): Promise<OutputPlan> {
    const references =
      shared?.references ?? new Map<string, { ref: ImageReference; context: CapturedUrl }>();
    if (this.captured.size === 0) return { sources: [], references };
    const planner = new AssetPlanner(this.options, bundle, shared?.sources);
    const hosts: Array<{ filename: string; text: string; pattern: RegExp }> = [];
    for (const [filename, file] of Object.entries(bundle)) {
      const html = /\.html?$/i.test(filename);
      if (file.type !== "chunk" && !html && !/\.css$/i.test(filename)) continue;
      const source = file.type === "chunk" ? file.code : file.source;
      const text = typeof source === "string" ? source : bufferView(source).toString();
      if (!text.includes("__VIU_")) continue;
      const pattern = html ? htmlTokenRE : tokenRE;
      for (const [match] of text.matchAll(pattern)) {
        if (references.has(match)) continue;
        const token = cleanUrl(match);
        const context = this.captured.get(token);
        if (!context) throw new Error(`[${PLUGIN_NAME}] Unknown image token in ${filename}.`);
        const postfix = match.slice(token.length).replace(/&amp;/gi, "&");
        const ref = planner.reference(context.type, context.filename + postfix);
        references.set(match, { ref, context });
      }
      hosts.push({ filename, text, pattern });
    }

    const plans = planner.finish();
    for (const { filename, text, pattern } of hosts) {
      const file = bundle[filename];
      const rendered = text.replace(pattern, (token) => {
        const { ref, context } = references.get(token)!;
        return renderImageUrl(ref, this.options, base, context.hostType, filename, context.ssr);
      });
      if (file.type === "chunk") file.code = rendered;
      else file.source = /\.css$/i.test(filename) ? await transformModernCss(rendered) : rendered;
    }
    return { sources: plans, references };
  }
}
