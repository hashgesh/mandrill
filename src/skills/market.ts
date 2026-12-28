import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { offlineChosen } from "../core/network.js";
import { userConfigDir } from "../core/paths.js";
import { folderAt, NAME, SkillError, withSource } from "./source.js";

/**
 * Marketplaces of plugins, as Claude Code has them: a .claude-plugin/marketplace.json that names plugins and says where
 * each one is. This user adds them, from a repository, the address of that file, or a folder. Adding one only reads its
 * list; `installPlugin` (store.ts) then gets the skills of one plugin.
 */

const FILE = path.join(".claude-plugin", "marketplace.json");
const MAX_BYTES = 2_000_000;

/** Where a plugin is: a folder in the marketplace, or a source `withSource` reads. */
export type PluginSource = string | { from: string; path?: string; ref?: string; sha?: string };

export interface Plugin {
  name: string;
  description: string;
  /** null = a kind of source Mandrill does not get. */
  source: PluginSource | null;
  /** The folders of its skills, when the marketplace names them. */
  skills?: string[];
}

export interface Market {
  name: string;
  from: string;
  /** Folder that the plugins' places are given from, in the marketplace. */
  root: string;
  plugins: Plugin[];
}

const At = { ref: z.string().optional(), sha: z.string().regex(/^[0-9a-f]{40}$/i).optional() };
const SourceSchema = z.union([
  z.string().regex(/^\.\.?(?:[\\/]|$)|^\w/).transform((s): PluginSource => s),
  z.object({ source: z.literal("github"), repo: z.string(), ...At }).transform((s): PluginSource => ({ from: s.repo, ref: s.ref, sha: s.sha })),
  z.object({ source: z.literal("url"), url: z.string(), ...At }).transform((s): PluginSource => ({ from: s.url, ref: s.ref, sha: s.sha })),
  z.object({ source: z.literal("git-subdir"), url: z.string(), path: z.string(), ...At }).transform((s): PluginSource => ({ from: s.url, path: s.path, ref: s.ref, sha: s.sha })),
  z.object({ source: z.string() }).transform(() => null), // npm and what comes later
]);
const PluginSchema = z.object({
  name: z.string().regex(NAME),
  description: z.string().default(""),
  source: SourceSchema,
  skills: z.union([z.string().transform((s) => [s]), z.array(z.string())]).optional(),
});
const MarketSchema = z.object({ name: z.string().regex(NAME), metadata: z.object({ pluginRoot: z.string().optional() }).optional(), plugins: z.array(z.unknown()) });

function parseMarket(text: string, from: string): Market {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new SkillError(`The marketplace.json of ${from} is not JSON: ${(err as Error).message}`);
  }
  const m = MarketSchema.safeParse(json);
  if (!m.success) throw new SkillError(`The marketplace.json of ${from} needs a "name" (letters, digits, - _ .) and a list of "plugins".`);
  const plugins = m.data.plugins.flatMap((p) => {
    const { success, data } = PluginSchema.safeParse(p);
    // It is printed in a terminal.
    return success ? [{ ...data, description: data.description.replace(/[\s\p{Cc}]+/gu, " ").trim() }] : [];
  });
  return { name: m.data.name, from, root: m.data.metadata?.pluginRoot ?? ".", plugins };
}

function readMarket(dir: string, from: string): Market {
  const file = path.join(dir, FILE);
  if (!existsSync(file)) throw new SkillError(`${from} is no marketplace: it has no .claude-plugin/marketplace.json. mandrill skill add ${from} adds its skills, if it has some.`);
  return parseMarket(readFileSync(file, "utf8"), from);
}

const marketsDir = () => path.join(userConfigDir(), "marketplaces");
const listFile = (name: string) => path.join(marketsDir(), `${name}.json`);

/** The marketplaces added. One in a folder is read there, so that a change to it counts at once. */
export function loadMarkets(): Market[] {
  let files: string[];
  try {
    files = readdirSync(marketsDir()).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return files.flatMap((f) => {
    try {
      const { from, list } = JSON.parse(readFileSync(path.join(marketsDir(), f), "utf8")) as { from: string; list: string };
      const folder = path.isAbsolute(from) ? folderAt(from) : null;
      const kept = () => parseMarket(list, from);
      try {
        const now = folder ? readMarket(folder, from) : kept();
        return [`${now.name}.json` === f ? now : kept()]; // renamed since: known by its old name until it is added again
      } catch {
        return [kept()];
      }
    } catch {
      return [];
    }
  });
}

/** Adds a marketplace, or reads one again that was added from there. */
export async function addMarket(source: string): Promise<Market> {
  // Claude Code takes the file's own path too.
  const file = path.resolve(source.replace(/^~(?=[\\/])/, () => homedir()));
  const place = path.basename(file) === "marketplace.json" && existsSync(file) ? path.dirname(path.basename(path.dirname(file)) === ".claude-plugin" ? path.dirname(file) : file) : source;
  let market: Market;
  let text: string;
  if (/^https:\/\/\S+\.json$/.test(place)) {
    text = await download(place);
    market = parseMarket(text, place);
  } else
    [market, text] = withSource(place, (dir, { address }) => {
      const read = readMarket(dir, address);
      return [read, readFileSync(path.join(dir, FILE), "utf8")];
    });
  const known = loadMarkets().find((m) => m.name.toLowerCase() === market.name.toLowerCase());
  if (known && known.from !== market.from) throw new SkillError(`There is a marketplace ${known.name} already, from ${known.from}. Remove that one first: mandrill skill marketplace remove ${known.name}`);
  mkdirSync(marketsDir(), { recursive: true });
  writeFileSync(listFile(market.name), JSON.stringify({ from: market.from, list: text }, null, 2) + "\n");
  return market;
}

async function download(url: string): Promise<string> {
  if (offlineChosen()) throw new SkillError(`Mandrill is set to work offline, so it does not get ${url}.`);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new SkillError(`Could not get ${url}: ${(err as Error).message}`);
  }
  if (!res.url.startsWith("https:")) throw new SkillError(`${url} leads to an address without https.`);
  if (!res.ok) throw new SkillError(`Could not get ${url}: ${res.status} ${res.statusText}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new SkillError(`${url} is too large for a marketplace.json.`);
  return text;
}

export function removeMarket(name: string): void {
  const markets = loadMarkets();
  if (!markets.some((m) => m.name === name)) throw new SkillError(`There is no marketplace ${name}.${markets.length ? ` Added are ${markets.map((m) => m.name).join(", ")}.` : ""}`);
  rmSync(listFile(name), { force: true });
}

/** A plugin by "<name>@<marketplace>", or by its name when one marketplace alone has it. */
export function findPlugin(name: string): { market: Market; plugin: Plugin & { source: PluginSource } } {
  const [wanted, where] = name.split("@", 2) as [string, string?];
  const markets = loadMarkets();
  if (!markets.length) throw new SkillError("No marketplaces were added yet: mandrill skill marketplace add <owner/repo or folder>");
  if (where && !markets.some((m) => m.name === where)) throw new SkillError(`There is no marketplace ${where}. Added are ${markets.map((m) => m.name).join(", ")}.`);
  const found = markets.filter((m) => !where || m.name === where).flatMap((market) => market.plugins.filter((p) => p.name === wanted).map((plugin) => ({ market, plugin })));
  if (!found.length) throw new SkillError(`There is no plugin ${wanted} in ${where ?? "the marketplaces added"}. mandrill skill marketplace shows what there is.`);
  if (found.length > 1) throw new SkillError(`${wanted} is in more than one marketplace. Say which: ${found.map((f) => `${f.plugin.name}@${f.market.name}`).join(", ")}.`);
  const { market, plugin } = found[0]!;
  if (!plugin.source) throw new SkillError(`${wanted} is given as a package, which Mandrill does not get; only plugins in git repositories and folders.`);
  return { market, plugin: { ...plugin, source: plugin.source } };
}
