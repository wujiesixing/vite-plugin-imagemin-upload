import type { Declaration, Plugin as PostcssPlugin, Rule } from "postcss";
import type SelectorParser from "postcss-selector-parser";
import type { ModernFormat } from "./types";

const URL_FUNC_RE = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;

function parseToFormatFromUrl(urlStr: string): {
  formats: ModernFormat[];
  cleanedUrl: string;
} {
  const qIndex = urlStr.indexOf("?");
  if (qIndex === -1) {
    return { formats: [], cleanedUrl: urlStr };
  }

  const hIndex = urlStr.indexOf("#", qIndex);
  const pathPart = urlStr.slice(0, qIndex);
  const queryPart = hIndex === -1 ? urlStr.slice(qIndex + 1) : urlStr.slice(qIndex + 1, hIndex);
  const hashPart = hIndex === -1 ? "" : urlStr.slice(hIndex);

  const params = queryPart.split("&");
  let marker = params.length - 1;
  while (marker >= 0 && !params[marker].startsWith("to-format=")) marker--;
  if (marker === -1) {
    return { formats: [], cleanedUrl: urlStr };
  }

  const rawFormat = new URLSearchParams(params.splice(marker, 1)[0]).get("to-format") ?? "";
  const formats: ModernFormat[] = [];
  for (const token of rawFormat.split(",")) {
    const trimmed = token.trim().toLowerCase();
    if (trimmed === "webp" || trimmed === "avif") {
      if (!formats.includes(trimmed)) {
        formats.push(trimmed);
      }
    }
  }

  const remaining = params.join("&");
  const cleanedUrl = `${pathPart}${remaining ? `?${remaining}` : ""}${hashPart}`;
  return { formats, cleanedUrl };
}

function replaceUrlExtension(urlStr: string, format: ModernFormat): string {
  const qIndex = urlStr.indexOf("?");
  const hIndex = urlStr.indexOf("#");
  const cutIndex = qIndex === -1 ? hIndex : hIndex === -1 ? qIndex : Math.min(qIndex, hIndex);

  const pathPart = cutIndex === -1 ? urlStr : urlStr.slice(0, cutIndex);
  const suffix = cutIndex === -1 ? "" : urlStr.slice(cutIndex);

  const nextPath = pathPart.replace(/\.(jpe?g|png|gif)$/i, `.${format}`);
  return `${nextPath}${suffix}`;
}

function extractUrlListValue(value: string): string {
  const matches: string[] = [];
  value.replace(URL_FUNC_RE, (full) => {
    matches.push(full);
    return full;
  });
  return matches.length > 0 ? matches.join(", ") : value;
}

function scopeSelectorWithBodyClass(
  selectorText: string,
  className: string,
  selectorParser: typeof SelectorParser,
): string {
  return selectorParser((selectors) => {
    selectors.each((selector) => {
      let bodyNode: SelectorParser.Tag | undefined;
      let htmlNode: SelectorParser.Tag | undefined;

      selector.walkTags((tag) => {
        if (tag.value === "body" && !bodyNode) {
          bodyNode = tag;
        } else if (tag.value === "html" && !htmlNode) {
          htmlNode = tag;
        }
      });

      const classNode = selectorParser.className({ value: className });

      if (bodyNode && bodyNode.parent) {
        bodyNode.parent.insertAfter(bodyNode, classNode);
        return;
      }

      const bodyTag = selectorParser.tag({ value: "body" });
      const spaceCombinator = selectorParser.combinator({ value: " " });

      if (htmlNode && htmlNode.parent) {
        let inserted = false;
        let seenHtml = false;
        selector.walk((node) => {
          if (inserted) return;
          if (node === htmlNode) {
            seenHtml = true;
            return;
          }
          if (seenHtml && node.type === "combinator" && node.parent) {
            node.parent.insertAfter(node, bodyTag);
            node.parent.insertAfter(bodyTag, classNode);
            node.parent.insertAfter(classNode, spaceCombinator);
            inserted = true;
          }
        });
        if (!inserted && htmlNode.parent) {
          htmlNode.parent.insertAfter(htmlNode, spaceCombinator);
          htmlNode.parent.insertAfter(spaceCombinator, bodyTag);
          htmlNode.parent.insertAfter(bodyTag, classNode);
        }
        return;
      }

      if (selector.first) {
        selector.first.spaces.before = " ";
      }
      selector.prepend(classNode);
      selector.prepend(bodyTag);
    });
  }).processSync(selectorText);
}

function rewriteDeclValue(
  value: string,
  targetFormat: ModernFormat | null,
): { nextValue: string; detectedFormats: Set<ModernFormat> } {
  const detectedFormats = new Set<ModernFormat>();

  const nextValue = value.replace(URL_FUNC_RE, (fullMatch, quote: string, urlStr: string) => {
    const { formats, cleanedUrl } = parseToFormatFromUrl(urlStr);
    if (formats.length === 0) {
      return fullMatch;
    }
    for (const fmt of formats) {
      detectedFormats.add(fmt);
    }

    if (targetFormat === null) {
      return `url(${quote}${cleanedUrl}${quote})`;
    }

    if (formats.includes(targetFormat)) {
      const converted = replaceUrlExtension(cleanedUrl, targetFormat);
      return `url(${quote}${converted}${quote})`;
    }

    return `url(${quote}${cleanedUrl}${quote})`;
  });

  return { nextValue, detectedFormats };
}

function hasMultipleLayersOrGradient(value: string): boolean {
  return /(?:gradient|image-set)\s*\(/i.test(value) || value.includes(",");
}

function modernImageCssPlugin(selectorParser: typeof SelectorParser): PostcssPlugin {
  const generatedRules = new WeakSet<Rule>();

  return {
    postcssPlugin: "vite-plugin-imagemin-upload/modern-image-css",
    Rule(rule: Rule) {
      if (generatedRules.has(rule)) {
        return;
      }

      const matchedDecls: Array<{
        decl: Declaration;
        originalValue: string;
        formats: Set<ModernFormat>;
      }> = [];

      rule.each((node) => {
        if (node.type !== "decl") return;
        if (!node.value.includes("to-format=")) return;

        const { nextValue, detectedFormats } = rewriteDeclValue(node.value, null);
        if (detectedFormats.size === 0) return;

        matchedDecls.push({
          decl: node,
          originalValue: node.value,
          formats: detectedFormats,
        });

        // Clean internal `to-format` marker from base fallback declaration
        node.value = nextValue;
      });

      if (matchedDecls.length === 0) return;

      // Cascade order: base (fallback) -> body.webp -> body.avif
      // Inserting in reverse with cloneAfter or chaining `lastInserted` preserves exact order.
      const orderedFormats: ModernFormat[] = [];
      if (matchedDecls.some((m) => m.formats.has("webp"))) {
        orderedFormats.push("webp");
      }
      if (matchedDecls.some((m) => m.formats.has("avif"))) {
        orderedFormats.push("avif");
      }

      let anchor: Rule = rule;
      for (const fmt of orderedFormats) {
        const cloned = rule.clone({
          selector: scopeSelectorWithBodyClass(rule.selector, fmt, selectorParser),
          nodes: [],
        });

        for (const item of matchedDecls) {
          if (!item.formats.has(fmt)) continue;
          const { nextValue } = rewriteDeclValue(item.originalValue, fmt);
          const isSimpleShorthandBg =
            item.decl.prop === "background" && !hasMultipleLayersOrGradient(nextValue);
          cloned.append({
            prop: isSimpleShorthandBg ? "background-image" : item.decl.prop,
            value: isSimpleShorthandBg ? extractUrlListValue(nextValue) : nextValue,
            important: item.decl.important,
          });
        }

        if (cloned.nodes.length > 0) {
          generatedRules.add(cloned);
          anchor.after(cloned);
          anchor = cloned;
        }
      }
    },
  };
}

export async function transformModernCss(cssSource: string): Promise<string> {
  if (!cssSource.includes("to-format=")) {
    return cssSource;
  }

  const [{ default: postcss }, { default: selectorParser }] = await Promise.all([
    import("postcss"),
    import("postcss-selector-parser"),
  ]);
  const result = await postcss([modernImageCssPlugin(selectorParser)]).process(cssSource, {
    from: undefined,
  });
  return result.css;
}
