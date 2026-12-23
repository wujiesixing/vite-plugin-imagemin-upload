import { posix } from "node:path";
import type { ImageReference } from "../assets/AssetPlanner";
import type { ResolvedOptions } from "../types";
import { getRemoteKey, joinURL, replaceExtension } from "../utils";

export type Host = "js" | "css" | "html";

export function relativeBase(base: string) {
  return base === "" || base === "./";
}

function append(suffix: string, param: string) {
  const index = suffix.indexOf("#");
  const query = index < 0 ? suffix : suffix.slice(0, index);
  const fragment = index < 0 ? "" : suffix.slice(index);
  return `${query}${query ? "&" : "?"}${param}${fragment}`;
}

/** HTML and CSS resolve relative to their output file; JS uses import.meta.url. */
export function renderImageUrl(
  ref: ImageReference,
  options: ResolvedOptions,
  base: string,
  host: Host,
  hostFile: string,
  ssr: boolean,
) {
  const { output, formats } = ref;
  let filename = output.filename;
  let suffix = ref.suffix;
  if (formats.length > 0) {
    if (host === "css") {
      suffix = append(suffix, `to-format=${formats.join("%2C")}`);
    } else {
      const original = posix.extname(filename).slice(1);
      filename = replaceExtension(filename, formats[0]);
      suffix = append(suffix, `from-format=${original}`);
      if (formats.length > 1) suffix = append(suffix, "fallback=webp");
    }
  }

  const target = options.primaryTarget;
  let path: string;
  if (ref.remote && target?.baseURL) {
    path = joinURL(target.baseURL, getRemoteKey(filename, target.dir, target.preservePath));
  } else if (relativeBase(base) && !ssr) {
    const relative = posix.relative(posix.dirname(hostFile), filename);
    path = relative.startsWith(".") ? relative : `./${relative}`;
  } else {
    path = `${base}${base && !base.endsWith("/") ? "/" : ""}${filename}`;
  }
  // The token has already passed through Vite's URI/string escaping stage.
  return (encodeURI(path) + suffix).replace(
    /['"()`\\<>\s]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
