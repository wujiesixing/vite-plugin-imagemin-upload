import { describe, expect, it } from "vitest";

import { transformModernCss } from "../src/cssPlugin";

describe("cssPlugin (transformModernCss)", () => {
  it("fast-skips CSS without to-format markers", async () => {
    const css = ".a{color:red;background:url(/foo.jpg)}";
    expect(await transformModernCss(css)).toBe(css);
  });

  it("transforms webp rules for jpg, png, and gif while stripping to-format and keeping user params", async () => {
    const css = `
.img1[data-v-123] {
  background-image: url("https://cdn.example.com/a.gif?v=2&to-format=webp#top");
  width: 100px;
}
`;
    const out = await transformModernCss(css);
    expect(out).not.toContain("to-format=");
    expect(out).toContain(
      '.img1[data-v-123] {\n  background-image: url("https://cdn.example.com/a.gif?v=2#top");'
    );
    expect(out).toContain("body.webp .img1[data-v-123]");
    expect(out).toContain('url("https://cdn.example.com/a.webp?v=2#top")');
  });

  it("emits cascade order base -> body.webp -> body.avif when both avif and webp are enabled", async () => {
    const css = `.hero { background-image: url("/assets/hero-1.png?to-format=avif,webp"); }`;
    const out = await transformModernCss(css);

    const baseIdx = out.indexOf('url("/assets/hero-1.png")');
    const webpIdx = out.indexOf("body.webp .hero");
    const avifIdx = out.indexOf("body.avif .hero");

    expect(baseIdx).toBeGreaterThan(-1);
    expect(webpIdx).toBeGreaterThan(baseIdx);
    expect(avifIdx).toBeGreaterThan(webpIdx);
    expect(out).toContain('url("/assets/hero-1.webp")');
    expect(out).toContain('url("/assets/hero-1.avif")');
  });

  it("preserves background shorthand properties in base rule and overrides background-image only", async () => {
    const css = `.card { background: #fff url("/assets/bg.jpg?to-format=webp") no-repeat center; }`;
    const out = await transformModernCss(css);

    expect(out).toContain(
      '.card { background: #fff url("/assets/bg.jpg") no-repeat center; }'
    );
    expect(out).toContain(
      'body.webp .card { background-image: url("/assets/bg.webp"); }'
    );
  });

  it("scopes body, html, comma-separated selectors, and @media rules properly", async () => {
    const css = `
@media (min-width: 768px) {
  body .a, html .b {
    background-image: url("/x.jpg?to-format=webp");
  }
}
`;
    const out = await transformModernCss(css);
    expect(out).toContain("body.webp .a");
    expect(out).toContain("html body.webp .b");
    expect(out).toContain("@media (min-width: 768px)");
  });

  it("does not falsely skip user classes containing .webp and preserves multi-layer gradient backgrounds", async () => {
    const css = `
.webp-banner {
  background: linear-gradient(rgba(0,0,0,.5), rgba(0,0,0,.5)), url("/hero.jpg?to-format=webp") center/cover;
}
`;
    const out = await transformModernCss(css);
    expect(out).not.toContain("to-format=");
    expect(out).toContain("body.webp .webp-banner");
    expect(out).toContain(
      'background: linear-gradient(rgba(0,0,0,.5), rgba(0,0,0,.5)), url("/hero.webp") center/cover;'
    );
  });
});
