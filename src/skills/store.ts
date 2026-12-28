import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MandrillConfig } from "../core/config.js";
import { userConfigDir, type MandrillPaths } from "../core/paths.js";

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

export class SkillError extends Error {}

const FILE = "SKILL.md";
const MAX_DEPTH = 6;
const MAX_FILE_BYTES = 100_000;
const SKIP = new Set([".git", "node_modules"]);
const NAME = /^[a-z0-9][a-z0-9._-]*$/i;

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
    ...sourcesIn(userSkills()).flatMap((s) => skillsIn(path.join(userSkills(), s), "user", s)),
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

/** "owner/repo" is GitHub's; else an address git reads over https or ssh. Git's other transports can run programs. */
function gitAddress(source: string): string | null {
  if (/^\w[\w-]*\/[\w.-]*\w$/.test(source)) return `https://github.com/${source}`;
  return /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)[^\s]+$/.test(source) ? source : null;
}

const sourceName = (source: string): string => source.replace(/[\\/]+$/, "").replace(/\.git$/, "").split(/[\\/:]/).at(-1)!.toLowerCase();

function clone(address: string, into: string): string {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8", env, windowsHide: true, timeout: 300_000 });
  const res = git(["clone", "--quiet", "--depth", "1", "--", address, into]);
  if (res.status !== 0) throw new SkillError(`Could not get ${address}: ${(res.stderr || res.error?.message || "git failed").trim()}`);
  return git(["-C", into, "rev-parse", "HEAD"]).stdout.trim();
}

/** Copies the skills under `from`, each with what is in its folder, and the names of the plugins they are part of. */
function copySkills(from: string, to: string): number {
  const dirs = skillDirs(from);
  const place = (p: string) => path.join(to, path.relative(from, p));
  for (const dir of dirs) {
    cpSync(dir, dir === from ? path.join(to, sourceName(from)) : place(dir), { recursive: true, filter: (f) => !lstatSync(f).isSymbolicLink() && !SKIP.has(path.basename(f)) });
    const plugin = pluginOf(from, dir);
    if (plugin && plugin.dir !== dir) cpSync(pluginFile(plugin.dir), pluginFile(place(plugin.dir)));
  }
  const license = readdirSync(from).find((f) => /^licen[cs]e(\.\w+)?$/i.test(f));
  if (dirs.length && license && lstatSync(path.join(from, license)).isFile()) cpSync(path.join(from, license), path.join(to, license));
  return dirs.length;
}

/** Puts the skills of a repository or folder in `<parent>/<its name>`, in place of what was there from it. */
export function installSkills(source: string, parent: string, cwd = process.cwd()): { source: SkillSource; skills: Skill[] } {
  const folder = path.resolve(cwd, source.replace(/^~(?=[\\/])/, () => process.env.HOME ?? process.env.USERPROFILE ?? "~"));
  const local = existsSync(folder) && lstatSync(folder).isDirectory();
  const address = local ? null : gitAddress(source);
  if (!local && !address) throw new SkillError(`"${source}" is neither a folder here nor a repository. Give owner/repo, an https or ssh address, or a folder.`);
  const name = sourceName(local ? folder : source);
  if (!NAME.test(name)) throw new SkillError(`"${name}" cannot name a set of skills.`);
  const work = mkdtempSync(path.join(tmpdir(), "mandrill-skills-"));
  mkdirSync(parent, { recursive: true });
  const fresh = mkdtempSync(path.join(parent, ".new-"));
  try {
    const commit = address ? clone(address, path.join(work, name)) : null;
    if (!copySkills(local ? folder : path.join(work, name), fresh)) throw new SkillError(`There is no ${FILE} in ${source}.`);
    const what: SkillSource = { name, from: address ?? folder, commit };
    if (!skillsIn(fresh, "user", name).length) throw new SkillError(`No ${FILE} in ${source} says what it is for (a "description" at its top).`);
    writeFileSync(path.join(fresh, "source.json"), JSON.stringify({ from: what.from, commit }, null, 2) + "\n");
    const target = path.join(parent, name);
    const before = readSource(parent, name);
    if (existsSync(target) && before.from !== what.from) throw new SkillError(`There are skills called ${name} already, from ${before.from}. Remove those first: mandrill skill remove ${name}`);
    rmSync(target, { recursive: true, force: true });
    renameSync(fresh, target);
    return { source: what, skills: skillsIn(target, "user", name) };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(fresh, { recursive: true, force: true });
  }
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
  if (!known.includes(name)) throw new SkillError(`No skills were added as "${name}".${known.length ? ` Added are ${known.join(", ")}.` : ""}`);
  rmSync(path.join(placeOf(project), name), { recursive: true, force: true });
}
