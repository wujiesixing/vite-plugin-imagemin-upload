export interface FormatSupport {
  webp: boolean;
  avif: boolean;
}

const WEBP_TEST_URI = "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";
const AVIF_TEST_URI =
  "data:image/avif;base64,AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAAB0AAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgQ0MAAAAABNjb2xybmNseAABAA0ABoAAAAAXaXBtYQAAAAAAAAABAAEEAQKDBAAAACVtZGF0EgAKCBgANogQEAwgMg8f8D///8WfhwB8+ErK42A=";

/**
 * Rewrites a single modern-image URL (`*.webp?from-format=...` or
 * `*.avif?from-format=...&fallback=webp`) according to detected browser support.
 */
export function rewriteImageUrl(url: string, support: FormatSupport): string {
  if (!url || !url.includes("from-format=")) {
    return url;
  }

  const qIndex = url.indexOf("?");
  if (qIndex === -1) return url;

  const hIndex = url.indexOf("#", qIndex);
  const pathPart = url.slice(0, qIndex);
  const queryPart = hIndex === -1 ? url.slice(qIndex + 1) : url.slice(qIndex + 1, hIndex);
  const hashPart = hIndex === -1 ? "" : url.slice(hIndex);

  const params = queryPart.split("&");
  const fromIndex = params.findIndex((part) => part.startsWith("from-format="));
  const fromFormat = params[fromIndex]?.slice("from-format=".length);
  if (!fromFormat || !/^(jpe?g|png|gif|svg)$/i.test(fromFormat)) {
    return url;
  }

  const isAvif = /\.avif$/i.test(pathPart);
  if (isAvif ? support.avif : !/\.webp$/i.test(pathPart) || support.webp) return url;

  const fallback = isAvif && params[fromIndex + 1]?.toLowerCase() === "fallback=webp";
  if (fallback) params.splice(fromIndex + 1, 1);
  const useWebp = fallback && support.webp;
  if (!useWebp) params.splice(fromIndex, 1);
  const ext = useWebp ? "webp" : fromFormat;
  const path = pathPart.replace(/\.(avif|webp)$/i, `.${ext}`);
  return `${path}${params.length ? `?${params.join("&")}` : ""}${hashPart}`;
}

/**
 * Rewrites multi-candidate `srcset` attributes (e.g. `a.webp?from-format=jpg 1x, b.webp?from-format=jpg 2x`).
 */
export function rewriteSrcset(srcset: string, support: FormatSupport): string {
  if (!srcset || !srcset.includes("from-format=")) {
    return srcset;
  }

  // A data URI can contain commas. Leave descriptors, separators and data
  // URLs intact and rewrite only complete URL tokens.
  return srcset.replace(/\S+/g, (token) => {
    const url = token.replace(/,+$/, "");
    return rewriteImageUrl(url, support) + token.slice(url.length);
  });
}

function probeDataUri(dataUri: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.width > 0 && img.height > 0);
    img.onerror = () => resolve(false);
    img.src = dataUri;
  });
}

export async function detectFormatSupport(): Promise<FormatSupport> {
  const [webp, avif] = await Promise.all([
    probeDataUri(WEBP_TEST_URI),
    probeDataUri(AVIF_TEST_URI),
  ]);
  return { webp, avif };
}

export function applyFallbackToElement(node: Node, support: FormatSupport): void {
  if (!node || node.nodeType !== 1) return;
  const el = node as Element;
  if (el.tagName !== "IMG" && el.tagName !== "SOURCE") return;

  try {
    const srcsetAttr = el.getAttribute("srcset");
    if (srcsetAttr) {
      const nextSrcset = rewriteSrcset(srcsetAttr, support);
      if (nextSrcset !== srcsetAttr) {
        el.setAttribute("srcset", nextSrcset);
      }
    }

    if (el.tagName === "IMG") {
      const srcAttr = el.getAttribute("src");
      if (srcAttr) {
        const nextSrc = rewriteImageUrl(srcAttr, support);
        if (nextSrc !== srcAttr) {
          el.setAttribute("src", nextSrc);
        }
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[vite-plugin-imagemin-upload] ${msg}`);
  }
}

export function initModernImagePolyfill(
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
  presetSupport?: FormatSupport,
): () => void {
  if (!doc) return () => {};
  let observer: MutationObserver | undefined;
  let disposed = false;

  const applySupport = (support: FormatSupport) => {
    if (disposed) return;

    if (!doc.body) {
      doc.addEventListener("DOMContentLoaded", () => applySupport(support), {
        once: true,
      });
      return;
    }

    doc.body.classList.remove("no-js");
    doc.body.classList.add(support.webp ? "webp" : "no-webp");
    doc.body.classList.add(support.avif ? "avif" : "no-avif");

    if (support.webp && support.avif) {
      return;
    }

    const scan = (root: ParentNode) => {
      root.querySelectorAll("img, source").forEach((el) => {
        applyFallbackToElement(el, support);
      });
    };

    scan(doc.body);

    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (
            mutation.type === "attributes" &&
            (mutation.attributeName === "src" || mutation.attributeName === "srcset")
          ) {
            applyFallbackToElement(mutation.target, support);
          } else if (mutation.type === "childList") {
            mutation.addedNodes.forEach((added) => {
              if (added.nodeType !== 1) return;
              const el = added as Element;
              if (el.tagName === "IMG" || el.tagName === "SOURCE") {
                applyFallbackToElement(el, support);
              } else {
                scan(el);
              }
            });
          }
        }
      });

      observer.observe(doc.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["src", "srcset"],
        characterData: false,
      });
    }
  };

  // Start probing format support immediately (does not require doc.body)
  if (presetSupport) {
    applySupport(presetSupport);
  } else {
    detectFormatSupport().then(applySupport);
  }

  return () => {
    disposed = true;
    observer?.disconnect();
  };
}

// Auto-initialize in browser environments; safe no-op during SSR
if (typeof window !== "undefined" && typeof document !== "undefined") {
  initModernImagePolyfill(document);
}
