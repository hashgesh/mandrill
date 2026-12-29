import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Layout of the `.mandrill/` state directory (see VISION.md → "Durum düzeni"). */
export interface MandrillPaths {
  root: string;
  dir: string;
  config: string;
  reviewRules: string;
  reviews: string;
  index: string;
  graphs: string;
  cache: string;
  ledger: string;
  /** The project memory; committed, unlike the other generated directories. */
  memory: string;
  /** The agents the project keeps; committed too. */
  agents: string;
  gitignore: string;
  /** A folder that is no git repository: no plans, gates or commits, and what Mandrill writes stays out of it. */
  plain?: true;
}

export function mandrillPaths(root: string): MandrillPaths {
  const dir = path.join(root, ".mandrill");
  return {
    root,
    dir,
    config: path.join(dir, "config.json"),
    reviewRules: path.join(dir, "review-rules.md"),
    reviews: path.join(dir, "reviews"),
    index: path.join(dir, "index"),
    graphs: path.join(dir, "graphs"),
    cache: path.join(dir, "cache"),
    ledger: path.join(dir, "ledger"),
    memory: path.join(dir, "memory"),
    agents: path.join(dir, "agents"),
    gitignore: path.join(dir, ".gitignore"),
  };
}

/** Returns the git work-tree root containing `cwd`, or null outside a repository. */
export function findRepoRoot(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** Where git's own files for a folder lie, as far as a look at the disk tells: findRepoRoot's answer changes only with it. */
export function repoMarker(folder: string): string | null {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    const git = statSync(path.join(dir, ".git"), { throwIfNoEntry: false });
    if (git && (git.isFile() || existsSync(path.join(dir, ".git", "HEAD")))) return dir;
    if (dir === path.dirname(dir)) return null;
  }
}

/** Tells one content of a file from the next without reading it; null when there is none. */
export function fileStamp(file: string): string | null {
  const s = statSync(file, { throwIfNoEntry: false });
  return s ? `${s.mtimeMs} ${s.size} ${s.ino}` : null;
}

/** Mandrill's own generated state. Never part of a reviewed or worked-on change. */
export const STATE_DIRS = [".mandrill/reviews/", ".mandrill/graphs/", ".mandrill/cache/", ".mandrill/index/", ".mandrill/ledger/", ".mandrill/memory/", ".mandrill/agents/"];

export function isStatePath(rel: string): boolean {
  return STATE_DIRS.some((d) => rel.startsWith(d));
}

/** What this user set for every project: config, providers' keys, added skills. */
export const userConfigDir = (): string => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "mandrill");

/** This user's own config, under every project's: the same settings as .mandrill/config.json. */
export const userConfigFile = (): string => path.join(userConfigDir(), "config.json");

export const userStateDir = (): string => path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "mandrill");

/** What is this user's and not the repository's: sessions, prompt history, commands allowed for good. */
export function sessionsDir(root: string): string {
  const id = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 8);
  return path.join(userStateDir(), "sessions", `${path.basename(root) || "root"}-${id}`);
}

/** Where work in this folder keeps things: its repository's .mandrill/, or for a folder that is in none the user's own state. */
export function workPaths(folder: string): MandrillPaths {
  const repo = findRepoRoot(folder);
  if (repo) return mandrillPaths(repo);
  // As a process started in it sees it, so that both mean the same folder.
  const paths = mandrillPaths(existsSync(folder) ? realpathSync(folder) : path.resolve(folder));
  const at = (name: string) => path.join(sessionsDir(paths.root), "work", name);
  return { ...paths, plain: true, reviews: at("reviews"), index: at("index"), graphs: at("graphs"), cache: at("cache"), ledger: at("ledger"), memory: at("memory"), agents: at("agents") };
}

/** Whether a folder is in a repository that git will not open: one of another user, or no git here. */
export function lockedRepo(folder: string): boolean {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git", "HEAD"))) return findRepoRoot(folder) === null;
    if (dir === path.dirname(dir)) return false;
  }
}

/** What files in a folder without git were before a run changed them. */
export const beforeDir = (root: string, runId: string): string => path.join(sessionsDir(root), "before", runId);
