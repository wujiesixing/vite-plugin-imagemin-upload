import { describe, expect, it } from "vitest";

import parseResourceQuery from "../src/parseResourceQuery";

describe("parseResourceQuery", () => {
  it("fast-paths filenames without query params", () => {
    const res = parseResourceQuery("assets/1-abc.jpg");
    expect(res).toEqual({
      filepath: "assets/1-abc.jpg",
      cleanedFilename: "assets/1-abc.jpg",
      query: {},
    });
  });

  it("parses plugin query params and preserves user query & hash", () => {
    const res = parseResourceQuery(
      "assets/1-abc.jpg?a=2&quality=65&no-webp&avif=true&progressive=false#hero",
    );
    expect(res.filepath).toBe("assets/1-abc.jpg");
    expect(res.cleanedFilename).toBe("assets/1-abc.jpg?a=2#hero");
    expect(res.query).toEqual({
      quality: 65,
      webp: false,
      avif: true,
      progressive: false,
    });
  });

  it("handles boolean shorthands and no-compress", () => {
    const res = parseResourceQuery("/a/3.png?avif&interlaced=0&no-compress");
    expect(res.filepath).toBe("a/3.png");
    expect(res.cleanedFilename).toBe("/a/3.png");
    expect(res.query).toEqual({
      avif: true,
      interlaced: false,
      compress: false,
    });
  });

  it("preserves the spelling of flags, repeated keys and fragments", () => {
    const file = "logo.png?flag&q=a%20b&no-webp&q=c%2Fd#top?avif";
    expect(parseResourceQuery(file)).toEqual({
      filepath: "logo.png",
      cleanedFilename: "logo.png?flag&q=a%20b&q=c%2Fd#top?avif",
      query: { webp: false },
    });
    expect(parseResourceQuery("a.jpg#tab?no-webp").query).toEqual({});
  });

  it("ignores out-of-range or NaN quality values", () => {
    expect(parseResourceQuery("a.jpg?quality=abc").query.quality).toBeUndefined();
    expect(parseResourceQuery("a.jpg?quality=0").query.quality).toBeUndefined();
    expect(parseResourceQuery("a.jpg?quality=101").query.quality).toBeUndefined();
    expect(parseResourceQuery("a.jpg?quality=100").query.quality).toBe(100);
  });
});
