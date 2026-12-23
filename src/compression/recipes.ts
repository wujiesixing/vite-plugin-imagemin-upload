import { extname } from "node:path";
import { getEnabledModernFormats } from "../options/rules";
import type { ImageminPluginMap, ModernFormat } from "../types";
import { hashObject, replaceExtension } from "../utils";
import { encoderVersions } from "./encoders";

export interface Recipe {
  format: "primary" | ModernFormat;
  options: ImageminPluginMap;
  hash: string;
}

export interface VariantPlan extends Recipe {
  filename: string;
}

/** Only the settings and binaries participating in this particular encoding matter. */
export class RecipeBook {
  private readonly raw: ImageminPluginMap = {};
  private readonly maps = new WeakMap<ImageminPluginMap, Map<string, Recipe[]>>();

  constructor(private readonly version: string) {}

  variants(filename: string, plugins: ImageminPluginMap | false): VariantPlan[] {
    const map = plugins || this.raw;
    const ext = extname(filename).toLowerCase();
    let byExt = this.maps.get(map);
    if (!byExt) this.maps.set(map, (byExt = new Map()));
    let recipes = byExt.get(ext);
    if (!recipes) {
      const formats = getEnabledModernFormats(map, filename);
      const primary = { ...map };
      if (ext !== ".webp") delete primary.webp;
      delete primary.gif2webp;
      delete primary.avif;
      const recipe = (format: Recipe["format"], options: ImageminPluginMap): Recipe => ({
        format,
        options,
        hash: hashObject({
          ext,
          format,
          options,
          encoders: encoderVersions(options),
          version: this.version,
        }),
      });
      recipes = [recipe("primary", primary)];
      for (const format of formats) {
        const encoder = format === "webp" && ext === ".gif" ? "gif2webp" : format;
        recipes.push(recipe(format, { [encoder]: map[encoder] }));
      }
      byExt.set(ext, recipes);
    }
    return recipes.map((recipe) => ({
      ...recipe,
      filename: recipe.format === "primary" ? filename : replaceExtension(filename, recipe.format),
    }));
  }
}
