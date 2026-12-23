import { describe, expect, it } from "vitest";

import {
  cleanUrl,
  deepSortKeys,
  formatBytes,
  formatDuration,
  getRemoteKey,
  hashObject,
  imageTypeFromBuffer,
  isURL,
  joinURL,
  replaceExtension,
  toUint8Array,
} from "../src/utils";

describe("utils", () => {
  it("validates URLs correctly", () => {
    expect(isURL("https://cdn.example.com")).toBe(true);
    expect(isURL("http://cdn.example.com/a")).toBe(true);
    expect(isURL("//cdn.example.com")).toBe(true);
    expect(isURL("/relative/path")).toBe(false);
    expect(isURL("cdn.example.com")).toBe(false);
  });

  it("cleans query and hash from URLs", () => {
    expect(cleanUrl("assets/1.jpg?a=1#top")).toBe("assets/1.jpg");
    expect(cleanUrl("assets/1.jpg")).toBe("assets/1.jpg");
  });

  it("joins URLs cleanly without duplicate or leading slashes", () => {
    expect(joinURL("https://cdn.com/", "/dir/", "/img.jpg")).toBe(
      "https://cdn.com/dir/img.jpg"
    );
    expect(joinURL("", "dir", "img.jpg")).toBe("dir/img.jpg");
    expect(joinURL("dir/", undefined, null, "img.jpg")).toBe("dir/img.jpg");
  });

  it("replaces file extensions without touching folder dots", () => {
    expect(replaceExtension("assets/v1.0/hero-abc.jpg", ".webp")).toBe(
      "assets/v1.0/hero-abc.webp"
    );
    expect(replaceExtension("logo.PNG", "avif")).toBe("logo.avif");
  });

  it("computes consistent remote keys for flat and preserved paths", () => {
    expect(getRemoteKey("assets/1-abc.jpg?a=1", "app/images", false)).toBe(
      "app/images/1-abc.jpg"
    );
    expect(getRemoteKey("assets/1-abc.jpg?a=1", "app/images", true)).toBe(
      "app/images/assets/1-abc.jpg"
    );
    expect(getRemoteKey("assets\\1-abc.jpg", "", true)).toBe(
      "assets/1-abc.jpg"
    );
  });

  it("converts string and Uint8Array to Uint8Array", () => {
    const fromStr = toUint8Array("<svg></svg>");
    expect(fromStr).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(fromStr).toString("utf-8")).toBe("<svg></svg>");

    const raw = new Uint8Array([1, 2, 3]);
    expect(toUint8Array(raw)).toBe(raw);
  });

  it("produces deterministic hashes even with key reordering, RegExp, functions, and circular refs", () => {
    expect(hashObject({ b: 2, a: 1 })).toBe(hashObject({ a: 1, b: 2 }));
    expect(hashObject({ re: /\.png$/i })).not.toBe(
      hashObject({ re: /\.jpg$/i })
    );
    expect(hashObject({ fn: () => 1 })).not.toBe(hashObject({ fn: () => 2 }));

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(() => deepSortKeys(circular)).not.toThrow();
  });

  it("detects SVG including UTF-8 BOM and handles empty buffers", async () => {
    expect(await imageTypeFromBuffer(new Uint8Array())).toBeUndefined();
    const svgBuf = Buffer.from('\uFEFF<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(await imageTypeFromBuffer(svgBuf)).toEqual({
      ext: "svg",
      mime: "image/svg+xml",
    });
  });

  it("formats bytes and durations nicely", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.00 KB");
    expect(formatBytes(1024 * 1024 * 1.5)).toBe("1.50 MB");
    expect(formatDuration(250)).toBe("250ms");
    expect(formatDuration(1520)).toBe("1.52s");
  });
});
