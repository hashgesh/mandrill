import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MandrillConfig } from "../core/config.js";
import { userConfigDir, type MandrillPaths } from "../core/paths.js";
import { findPlugin } from "./market.js";
import { NAME, SkillError, sourceName, withSource } from "./source.js";

/**
 * Skills: a SKILL.md with a name, what it is for, and how to do it, as Claude Code and OpenCode have them. They come
 * from repositories and folders the user added, and from the project itself; none come with Mandrill. Of a Claude Code
 * plugin only its skills are taken: hooks, servers and commands in it would run things nobody was asked about.
 */

export interface Skill {
  /** "<plugin>:<name>", as Claude Code names them. */
  id: string;
  name: string;
  description: string;
  /** user = added by this user, project = in .mandrill/skills. */
  from: "user" | "project";
  dir: string;
}

/** What was added with `mandrill skill add`. */
export interface SkillSource {
  name: string;
  from: string;
  commit: string | null;
}

const FILE = "SKILL.md";
const MAX_DEPTH = 6;
const MAX_FILE_BYTES = 100_000;
const SKIP = new Set([".git", "node_modules"]);

/** Skills in no plugin of their own are called by the source's name; of "<plugin>@<marketplace>" by the plugin's. */
const idName = (source: string) => source.split("@")[0]!;

const userSkills = () => path.join(userConfigDir(), "skills");
const projectSkills = (paths: Pick<MandrillPaths, "dir">) => path.join(paths.dir, "skills");

/** The name and description at the top of a SKILL.md, and what follows. Knows the YAML that these files use, not all of it. */
export function parseSkill(text: string): { name?: string; description?: string; body: string } {
  const m = /^\uFEFF?---\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n|$)([^]*)$/.exec(text);
  if (!m) return { body: text };
  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of m[1]!.split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1]!;
      const value = field[2]!.trim();
      fields[key] = /^[|>][+-]?$/.test(value) ? "" : value;
    } else if (key && /^\s+\S/.test(line)) fields[key] = `${fields[key]} ${line.trim()}`.trim(); // a folded value goes on
  }
  const plain = (v: string | undefined) => (v && /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v);
  return { name: plain(fields.name), description: plain(fields.description), body: m[2]!.trim() };
}

/** Folders under `root` that hold a SKILL.md. Links are not followed: they could lead anywhere. */
function skillDirs(root: string, dir = root, depth = 0): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.some((e) => e.isFile() && e.name === FILE)) return [dir];
  if (depth >= MAX_DEPTH) return [];
  return entries.filter((e) => e.isDirectory() && !SKIP.has(e.name)).flatMap((e) => skillDirs(root, path.join(dir, e.name), depth + 1));
}

const pluginFile = (dir: string) => path.join(dir, ".claude-plugin", "plugin.json");

/** The plugin a skill is part of: the nearest folder above it that says it is one. */
function pluginOf(root: string, dir: string): { dir: string; name: string } | null {
  for (let at = dir; at.startsWith(root); at = path.dirname(at)) {
    try {
      const { name } = JSON.parse(readFileSync(pluginFile(at), "utf8")) as { name?: unknown };
      if (typeof name === "string" && NAME.test(name)) return { dir: at, name };
    } catch {
      // Not here.
    }
    if (at === root) break;
  }
  return null;
}

function skillsIn(root: string, from: Skill["from"], otherwise: string): Skill[] {
  return skillDirs(root).flatMap((dir) => {
    try {
      const { name, description } = parseSkill(readFileSync(path.join(dir, FILE), "utf8"));
      const own = name && NAME.test(name) ? name : path.basename(dir);
      if (!description || !NAME.test(own)) return []; // without one nobody could tell when it is meant
      return [{ id: `${pluginOf(root, dir)?.name ?? otherwise}:${own}`, name: own, description: description.replace(/\s+/g, " "), from, dir }];
    } catch {
      return [];
    }
  });
}

const sourcesIn = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
  } catch {
    return [];
  }
};

/**
 * Every skill there is to use. By name alone the user's come first: the project's came with a clone and
 * never stand in for them.
 */
export function loadSkills(paths: Pick<MandrillPaths, "dir">, config: Pick<MandrillConfig, "skills">): Skill[] {
  if (!config.skills.enabled) return [];
  const all = [
    ...sourcesIn(userSkills()).flatMap((s) => skillsIn(path.join(userSkills(), s), "user", idName(s))),
    ...skillsIn(projectSkills(paths), "project", "project").map((s) => ({ ...s, id: `project:${s.name}` })),
  ];
  const off = new Set(config.skills.off);
  const seen = new Set<string>();
  return all.filter((s) => !seen.has(s.id) && seen.add(s.id) && ![s.id, s.name, s.id.split(":")[0]!].some((n) => off.has(n)));
}

/** A skill by its id, or by its name alone. */
export const findSkill = (skills: Skill[], name: string): Skill | undefined => skills.find((s) => s.id === name) ?? skills.find((s) => s.name === name);

/** What a skill says to do; with `file`, another text file in its folder. */
export function readSkill(skill: Skill, file?: string): string {
  if (!file) {
    const others = readdirSync(skill.dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(skill.dir, path.join(e.parentPath, e.name))).filter((f) => f !== FILE);
    const { body } = parseSkill(readFileSync(path.join(skill.dir, FILE), "utf8"));
    return others.length ? `${body}\n\nOther files of this skill, in ${skill.dir}:\n${others.map((f) => `- ${f}`).join("\n")}` : body;
  }
  const root = realpathSync(skill.dir);
  const abs = path.resolve(root, file);
  if (!existsSync(abs)) throw new SkillError(`${skill.id} has no file ${file}.`);
  const rel = path.relative(root, realpathSync(abs));
  if (!rel || rel.split(path.sep)[0] === ".." || path.isAbsolute(rel)) throw new SkillError(`${file} is not in the folder of ${skill.id}.`);
  const stat = lstatSync(path.join(root, rel));
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new SkillError(`${file} is not a file that can be read (at most ${MAX_FILE_BYTES / 1000} KB).`);
  return readFileSync(path.join(root, rel), "utf8");
}

// ---- adding and removing ----------------------------------------------------------

const LICENSE = /^licen[cs]e(\.\w+)?$/i;

/** Copies the skills under `from`, each with what is in its folder, and the names of the plugins they are part of. */
function copySkills(from: string, to: string, { only, license: licenseIn = from }: { only?: string[]; license?: string }): number {
  // A marketplace may name the skills that are the plugin's; the folder then holds others'.
  const named = only?.map((p) => path.resolve(from, p));
  const dirs = skillDirs(from).filter((d) => !named || named.some((n) => d === n || d.startsWith(n + path.sep)));
  const place = (p: string) => path.join(to, path.relative(from, p));
  for (const dir of dirs) {
    cpSync(dir, dir === from ? path.join(to, sourceName(from)) : place(dir), { recursive: true, filter: (f) => !lstatSync(f).isSymbolicLink() && !SKIP.has(path.basename(f)) });
    const plugin = pluginOf(from, dir);
    if (plugin && plugin.dir !== dir) cpSync(pluginFile(plugin.dir), pluginFile(place(plugin.dir)));
  }
  const holder = [from, licenseIn].find((d) => readdirSync(d).some((f) => LICENSE.test(f)));
  const license = holder && readdirSync(holder).find((f) => LICENSE.test(f));
  if (dirs.length && license && lstatSync(path.join(holder, license)).isFile()) cpSync(path.join(holder, license), path.join(to, license));
  return dirs.length;
}

/** Puts the skills under `from` in `<parent>/<what.name>`, in place of what was there from the same source. */
function putSkills(from: string, parent: string, what: SkillSource, o: { only?: string[]; license?: string } = {}): { source: SkillSource; skills: Skill[] } {
  mkdirSync(parent, { recursive: true });
  const fresh = mkdtempSync(path.join(parent, ".new-"));
  try {
    if (!copySkills(from, fresh, o)) throw new SkillError(`There is no ${FILE} in ${what.from}.`);
    if (!skillsIn(fresh, "user", idName(what.name)).length) throw new SkillError(`No ${FILE} in ${what.from} says what it is for (a "description" at its top).`);
    writeFileSync(path.join(fresh, "source.json"), JSON.stringify({ from: what.from, commit: what.commit }, null, 2) + "\n");
    const target = path.join(parent, what.name);
    const before = readSource(parent, what.name);
    if (existsSync(target) && before.from !== what.from) throw new SkillError(`There are skills called ${what.name} already, from ${before.from}. Remove those first: mandrill skill remove ${what.name}`);
    rmSync(target, { recursive: true, force: true });
    renameSync(fresh, target);
    return { source: what, skills: skillsIn(target, "user", idName(what.name)) };
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
}

/** Adds the skills of a repository or folder, under its name. */
export function installSkills(source: string, parent: string): { source: SkillSource; skills: Skill[] } {
  return withSource(source, (dir, { address, commit }) => {
    const name = sourceName(address.split("#")[0]!);
    if (!NAME.test(name)) throw new SkillError(`"${name}" cannot name a set of skills.`);
    return putSkills(dir, parent, { name, from: address, commit });
  });
}

/** Adds the skills of one plugin of a marketplace (market.ts), as "<plugin>@<marketplace>". */
export function installPlugin(name: string, project: Pick<MandrillPaths, "dir"> | null = null): { source: SkillSource; skills: Skill[] } {
  const { market, plugin } = findPlugin(name);
  const { source } = plugin;
  const inMarket = typeof source === "string";
  if (inMarket && /^https:.*\.json$/.test(market.from)) throw new SkillError(`${plugin.name} is in the marketplace's own repository, but ${market.name} was added by the address of its file. Add the repository instead.`);
  return withSource(
    inMarket ? market.from : source.from,
    (dir, { address, commit }) => {
      const at = inMarket ? path.join(market.root, source) : (source.path ?? ".");
      const from = path.resolve(dir, at);
      const rel = existsSync(from) ? path.relative(realpathSync(dir), realpathSync(from)) : null;
      if (rel === null || !statSync(from).isDirectory()) throw new SkillError(`${plugin.name} should be at ${at} in ${address}, but there is no such folder.`);
      if (rel.split(path.sep)[0] === ".." || path.isAbsolute(rel)) throw new SkillError(`${plugin.name} points outside ${address}.`);
      return putSkills(realpathSync(from), placeOf(project), { name: `${plugin.name}@${market.name}`, from: `${address}${rel ? ` (${rel.split(path.sep).join("/")})` : ""}`, commit }, { only: plugin.skills, license: dir });
    },
    inMarket ? {} : { ref: source.ref, sha: source.sha, remote: true },
  );
}

function readSource(parent: string, name: string): SkillSource {
  try {
    const s = JSON.parse(readFileSync(path.join(parent, name, "source.json"), "utf8")) as Partial<SkillSource>;
    return { name, from: String(s.from), commit: typeof s.commit === "string" ? s.commit : null };
  } catch {
    return { name, from: "an unknown place", commit: null };
  }
}

/** For this user in every project, or with `project` for whoever works on this one. */
const placeOf = (project: Pick<MandrillPaths, "dir"> | null) => (project ? projectSkills(project) : userSkills());

export const addSkills = (source: string, project: Pick<MandrillPaths, "dir"> | null = null) => installSkills(source, placeOf(project));
export const addedSources = (project: Pick<MandrillPaths, "dir"> | null = null): SkillSource[] => sourcesIn(placeOf(project)).map((n) => readSource(placeOf(project), n));

export function removeSkills(name: string, project: Pick<MandrillPaths, "dir"> | null = null): void {
  const known = sourcesIn(placeOf(project));
  const plugins = known.filter((k) => k.startsWith(`${name}@`));
  if (!known.includes(name) && plugins.length === 1) name = plugins[0]!;
  if (!known.includes(name)) throw new SkillError(`No skills were added as "${name}".${known.length ? ` Added are ${known.join(", ")}.` : ""}`);
  rmSync(path.join(placeOf(project), name), { recursive: true, force: true });
}
