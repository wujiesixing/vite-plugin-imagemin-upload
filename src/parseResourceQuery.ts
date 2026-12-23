import { cleanUrl, normalizePosixPath } from "./utils";

import type { ResourceQueryOptions, ResourceQueryResult } from "./types";

const PLUGIN_QUERY_KEYS = new Set([
  "quality",
  "progressive",
  "interlaced",
  "webp",
  "no-webp",
  "avif",
  "no-avif",
  "compress",
  "no-compress",
]);

function parseBoolParam(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "no";
}

export default function parseResourceQuery(filename: string): ResourceQueryResult {
  const queryIndex = filename.indexOf("?");
  const hashIndex = filename.indexOf("#");
  if (queryIndex === -1 || (hashIndex >= 0 && hashIndex < queryIndex)) {
    return {
      filepath: normalizePosixPath(cleanUrl(filename)),
      cleanedFilename: filename,
      query: {},
    };
  }

  const pathPart = filename.slice(0, queryIndex);
  const queryPart =
    hashIndex === -1 ? filename.slice(queryIndex + 1) : filename.slice(queryIndex + 1, hashIndex);
  const hashPart = hashIndex === -1 ? "" : filename.slice(hashIndex);

  const remainingParams: string[] = [];
  const query: ResourceQueryOptions = {};

  // Keep business query strings byte-for-byte, including flags, duplicate keys
  // and percent escapes. Re-serialising them can change a CDN signature.
  for (const part of queryPart.split("&")) {
    const key = part.split("=", 1)[0].toLowerCase();
    if (!PLUGIN_QUERY_KEYS.has(key)) {
      remainingParams.push(part);
      continue;
    }
    const rawValue = new URLSearchParams(part).values().next().value ?? "";

    switch (key) {
      case "quality": {
        const num = Number(rawValue);
        if (Number.isInteger(num) && num >= 1 && num <= 100) {
          query.quality = num;
        }
        break;
      }
      case "progressive":
        query.progressive = parseBoolParam(rawValue);
        break;
      case "interlaced":
        query.interlaced = parseBoolParam(rawValue);
        break;
      case "webp":
        query.webp = parseBoolParam(rawValue);
        break;
      case "no-webp":
        query.webp = false;
        break;
      case "avif":
        query.avif = parseBoolParam(rawValue);
        break;
      case "no-avif":
        query.avif = false;
        break;
      case "compress":
        query.compress = parseBoolParam(rawValue);
        break;
      case "no-compress":
        query.compress = false;
        break;
    }
  }

  const remainingStr = remainingParams.join("&");
  const cleanedFilename = `${pathPart}${remainingStr ? `?${remainingStr}` : ""}${hashPart}`;

  return {
    filepath: normalizePosixPath(pathPart),
    cleanedFilename,
    query,
  };
}
