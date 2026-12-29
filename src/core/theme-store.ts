import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { userConfigFile } from "./paths.js";
import { THEMES, themeOf, USUAL_THEME, type Theme } from "./theme.js";

/** The user's own themes: a JSON file each beside their config, to give to others as it is. */

const LARGEST = 64_000;
export const themesDir = (): string => path.join(path.dirname(userConfigFile()), "themes");
export const themeFile = (id: string): string => path.join(themesDir(), `${id}.json`);

function readTheme(file: string, id: string): Theme {
  if (statSync(file).size > LARGEST) throw new Error("It is too large for a theme.");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("It is not JSON.");
  }
  return themeOf(raw, id);
}

/** Ours, then the user's by name; a file that is none is left out. */
export function allThemes(): Theme[] {
  let files: string[] = [];
  try {
    files = readdirSync(themesDir()).filter((f) => f.endsWith(".json"));
  } catch {
    // none yet
  }
  const own = files.flatMap((f) => {
    const id = f.slice(0, -".json".length);
    if (THEMES.some((t) => t.id === id)) return [];
    try {
      return [readTheme(path.join(themesDir(), f), id)];
    } catch {
      return [];
    }
  });
  return [...THEMES, ...own.sort((a, b) => a.name.localeCompare(b.name))];
}
/** The one called so; the usual one when it is gone. */
export const findTheme = (id: string): Theme => allThemes().find((t) => t.id === id) ?? THEMES.find((t) => t.id === USUAL_THEME)!;

const isOwn = (id: string) => allThemes().some((t) => t.own && t.id === id);
/** Keeps one of the user's own; under a name of its own when it is new. */
export function saveTheme(given: { id?: string; name: string; colors: unknown }): Theme {
  const theme = themeOf(given, given.id && isOwn(given.id) ? given.id : freeId(given.name));
  mkdirSync(themesDir(), { recursive: true });
  writeFileSync(themeFile(theme.id), JSON.stringify({ name: theme.name, colors: theme.colors }, null, 2) + "\n");
  return theme;
}
function freeId(name: string): string {
  const plain = name.replaceAll("ı", "i").normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "theme";
  const taken = new Set(allThemes().map((t) => t.id));
  let id = plain;
  for (let n = 2; taken.has(id); n++) id = `${plain}-${n}`;
  return id;
}
/** Takes in a theme from a file anywhere. */
export function addTheme(file: string): Theme {
  let theme: Theme;
  try {
    theme = readTheme(file, path.basename(file, ".json"));
  } catch (err) {
    throw new Error(`${file} is no theme. ${(err as NodeJS.ErrnoException).code === "ENOENT" ? "There is no such file." : (err as Error).message}`);
  }
  return saveTheme({ name: theme.name, colors: theme.colors });
}
export function removeTheme(id: string): void {
  if (!isOwn(id)) throw new Error("Only a theme of your own can be removed.");
  rmSync(themeFile(id));
}

/** The one the settings name; the usual one when they cannot be read, which is told where they are used. */
export function currentTheme(config: string): Theme {
  try {
    return findTheme(loadConfig(config).theme);
  } catch {
    return findTheme(USUAL_THEME);
  }
}
