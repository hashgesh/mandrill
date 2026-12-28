import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

/** Mandrill's own generated state. Never part of a reviewed or worked-on change. */
export const STATE_DIRS = [".mandrill/reviews/", ".mandrill/graphs/", ".mandrill/cache/", ".mandrill/index/", ".mandrill/ledger/", ".mandrill/memory/", ".mandrill/agents/"];

export function isStatePath(rel: string): boolean {
  return STATE_DIRS.some((d) => rel.startsWith(d));
}

/** What this user set for every project: config, providers' keys, added skills. */
export const userConfigDir = (): string => path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "mandrill");

/** This user's own config, under every project's: the same settings as .mandrill/config.json. */
export const userConfigFile = (): string => path.join(userConfigDir(), "config.json");

/** What is this user's and not the repository's: sessions, prompt history, commands allowed for good. */
export function sessionsDir(root: string): string {
  const state = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  const id = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 8);
  return path.join(state, "mandrill", "sessions", `${path.basename(root) || "root"}-${id}`);
}
