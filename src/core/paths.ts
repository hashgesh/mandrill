import { execFileSync } from "node:child_process";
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
export const STATE_DIRS = [".mandrill/reviews/", ".mandrill/graphs/", ".mandrill/cache/", ".mandrill/index/", ".mandrill/ledger/"];

export function isStatePath(rel: string): boolean {
  return STATE_DIRS.some((d) => rel.startsWith(d));
}
