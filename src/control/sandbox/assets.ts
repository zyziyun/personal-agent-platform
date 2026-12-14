import fs from "node:fs";
import path from "node:path";

/**
 * Files seeded into the sandbox (skills, tool scripts, configs) live as plain
 * files under ./assets, laid out like their places in the sandbox, so they read
 * as Markdown, Python or TOML instead of as TypeScript strings. The build copies
 * the directory next to the compiled module (scripts/copy-server-assets.mjs).
 */
const ASSETS = path.join(import.meta.dirname, "assets");

/** One asset's text, with each `{{name}}` in `vars` filled in; a name the asset lacks is a bug. */
export function seedAsset(name: string, vars: Record<string, string> = {}): string {
  let text = fs.readFileSync(path.join(ASSETS, name), "utf8");
  for (const [key, value] of Object.entries(vars)) {
    const marker = `{{${key}}}`;
    if (!text.includes(marker)) throw new Error(`seed asset ${name} has no ${marker}`);
    text = text.replaceAll(marker, value);
  }
  return text;
}

/** Every file of an asset directory by name, in name order. */
export function seedAssetDir(dir: string): Record<string, string> {
  const full = path.join(ASSETS, dir);
  return Object.fromEntries(
    fs
      .readdirSync(full)
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(full, name), "utf8")]),
  );
}
