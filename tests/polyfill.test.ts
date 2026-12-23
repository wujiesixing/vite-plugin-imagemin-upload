// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { initModernImagePolyfill, rewriteImageUrl, rewriteSrcset } from "../src/polyfill";

describe("polyfill", () => {
  it("rewrites single WebP and AVIF URLs according to support matrix", () => {
    const webpUrl = "https://cdn.com/1.webp?a=1&from-format=jpg#hero";
    expect(rewriteImageUrl(webpUrl, { webp: true, avif: false })).toBe(webpUrl);
    expect(rewriteImageUrl(webpUrl, { webp: false, avif: false })).toBe(
      "https://cdn.com/1.jpg?a=1#hero",
    );

    const avifWithWebp = "https://cdn.com/2.avif?a=2&from-format=png&fallback=webp#top";
    // Browser supports AVIF -> keep AVIF
    expect(rewriteImageUrl(avifWithWebp, { webp: true, avif: true })).toBe(avifWithWebp);
    // Browser supports WebP only -> downgrade AVIF to WebP
    expect(rewriteImageUrl(avifWithWebp, { webp: true, avif: false })).toBe(
      "https://cdn.com/2.webp?a=2&from-format=png#top",
    );
    // Browser supports neither -> downgrade AVIF to original PNG
    expect(rewriteImageUrl(avifWithWebp, { webp: false, avif: false })).toBe(
      "https://cdn.com/2.png?a=2#top",
    );
  });

  it("rewrites multi-candidate srcset attributes properly", () => {
    const srcset =
      "/assets/a.webp?from-format=jpg 1x, /assets/b.avif?from-format=png&fallback=webp 2x, /assets/c.svg 3x";

    expect(rewriteSrcset(srcset, { webp: true, avif: false })).toBe(
      "/assets/a.webp?from-format=jpg 1x, /assets/b.webp?from-format=png 2x, /assets/c.svg 3x",
    );

    expect(rewriteSrcset(srcset, { webp: false, avif: false })).toBe(
      "/assets/a.jpg 1x, /assets/b.png 2x, /assets/c.svg 3x",
    );
  });

  it("preserves data URIs, business parameters and the original extension case", () => {
    const srcset = "data:image/png;base64,AAAA 1x, /photo.webp?flag&q=a%20b&from-format=JPG#x 2x";
    expect(rewriteSrcset(srcset, { webp: false, avif: false })).toBe(
      "data:image/png;base64,AAAA 1x, /photo.JPG?flag&q=a%20b#x 2x",
    );
  });

  it("sets body classes, rewrites existing images, and observes dynamically added/mutated images", async () => {
    document.body.className = "no-js";
    document.body.innerHTML = `
      <img id="i1" src="/assets/1.webp?from-format=jpg" srcset="/assets/1.webp?from-format=jpg 1x, /assets/2.webp?from-format=png 2x" />
    `;

    const cleanup = initModernImagePolyfill(document, {
      webp: false,
      avif: false,
    });

    expect(document.body.classList.contains("no-js")).toBe(false);
    expect(document.body.classList.contains("no-webp")).toBe(true);
    expect(document.body.classList.contains("no-avif")).toBe(true);

    const img1 = document.getElementById("i1") as HTMLImageElement;
    expect(img1.getAttribute("src")).toBe("/assets/1.jpg");
    expect(img1.getAttribute("srcset")).toBe("/assets/1.jpg 1x, /assets/2.png 2x");

    // Dynamic insertion via MutationObserver
    const img2 = document.createElement("img");
    img2.setAttribute("src", "/assets/3.avif?from-format=jpg&fallback=webp");
    document.body.appendChild(img2);

    await new Promise((r) => setTimeout(r, 20));
    expect(img2.getAttribute("src")).toBe("/assets/3.jpg");

    // Attribute mutation via MutationObserver
    img2.setAttribute("src", "/assets/4.webp?from-format=png");
    await new Promise((r) => setTimeout(r, 20));
    expect(img2.getAttribute("src")).toBe("/assets/4.png");

    // <picture><source srcset> fallback
    const picture = document.createElement("picture");
    const source = document.createElement("source");
    source.setAttribute(
      "srcset",
      "/assets/p1.webp?from-format=jpg 1x, /assets/p2.webp?from-format=png 2x",
    );
    picture.appendChild(source);
    document.body.appendChild(picture);
    await new Promise((r) => setTimeout(r, 20));
    expect(source.getAttribute("srcset")).toBe("/assets/p1.jpg 1x, /assets/p2.png 2x");

    cleanup();
  });
});
