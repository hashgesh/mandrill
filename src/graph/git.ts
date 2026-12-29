import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export class GitError extends Error {}

export function git(cwd: string, args: string[], opts: { ok?: number[] } = {}): { stdout: string; stderr: string; status: number } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw new GitError(`git ${args.join(" ")}: ${res.error.message}`);
  const status = res.status ?? -1;
  if (!(opts.ok ?? [0]).includes(status)) {
    throw new GitError(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim() || `exit ${status}`}`);
  }
  return { stdout: res.stdout, stderr: res.stderr, status };
}

/** Asks git without holding up the screen meanwhile; null when it says no or cannot answer. */
const askGit = (cwd: string, args: string[]) => new Promise<string | null>((done) => execFile("git", args, { cwd, encoding: "utf8", windowsHide: true }, (err, stdout) => done(err ? null : stdout.trim())));
/** The branch checked out; null when there is none. */
export const branchNow = (cwd: string): Promise<string | null> => askGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
export const hasBranch = async (cwd: string, branch: string): Promise<boolean> => (await askGit(cwd, ["show-ref", "--verify", `refs/heads/${branch}`])) !== null;

export const revParse = (cwd: string, ref: string) => git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).stdout.trim();

/** HEAD's commit; a plain error in a repository with no commits yet (right after git init). */
export function headCommit(cwd: string): string {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { ok: [0, 1] });
  if (r.status !== 0) {
    throw new GitError('The repository has no commits yet, and Mandrill works from the last commit. Commit first, e.g. git add -A && git commit -m "initial".');
  }
  return r.stdout.trim();
}

export function branchExists(cwd: string, branch: string): boolean {
  return git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { ok: [0, 1] }).status === 0;
}

/**
 * Where Mandrill keeps a repository's worktrees: outside the repository, in the
 * user's cache ($XDG_CACHE_HOME or ~/.cache), one directory per repository.
 *
 * Not inside the checkout, where test runners and linters run from the root
 * would pick them up, and not inside .git: tools such as Jest skip every path
 * that contains "/.git/", so no test would be found in a worktree there.
 */
export function worktreesRoot(repoRoot: string): string {
  const common = git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const cache = process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  const name = path.basename(path.dirname(common)) || "repo";
  const id = createHash("sha256").update(common).digest("hex").slice(0, 8);
  return path.join(cache, "mandrill", "worktrees", `${name}-${id}`);
}

export function addWorktree(repoRoot: string, dir: string, opts: { branch: string; create?: string }): void {
  const args = opts.create ? ["worktree", "add", "-q", "-b", opts.branch, dir, opts.create] : ["worktree", "add", "-q", dir, opts.branch];
  git(repoRoot, args);
}

/** Takes the links out of a directory, never what they lead to. */
export function unlinkAll(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      try {
        unlinkSync(at);
      } catch {
        rmdirSync(at); // a junction; this too leaves alone what it leads to
      }
    } else if (e.isDirectory()) unlinkAll(at);
  }
}

export function removeWorktree(repoRoot: string, dir: string): void {
  // Git may go through a junction, and would then empty the user's own node_modules.
  if (process.platform === "win32" && existsSync(dir)) unlinkAll(dir);
  git(repoRoot, ["worktree", "remove", "--force", dir], { ok: [0, 128] });
  git(repoRoot, ["worktree", "prune"]);
}

/** Removes any worktree that has `branch` checked out, wherever it is (e.g. left by an older Mandrill). */
export function removeWorktreesOf(repoRoot: string, branch: string): void {
  const list = git(repoRoot, ["worktree", "list", "--porcelain"]).stdout;
  for (const block of list.split("\n\n")) {
    const dir = /^worktree (.+)$/m.exec(block)?.[1];
    if (dir && block.includes(`\nbranch refs/heads/${branch}`)) removeWorktree(repoRoot, dir);
  }
}

export function deleteBranch(repoRoot: string, branch: string): void {
  if (branchExists(repoRoot, branch)) git(repoRoot, ["branch", "-q", "-D", branch]);
}

/** `-c` flags giving commits an author when the user has none configured. */
export function identityArgs(cwd: string): string[] {
  const email = git(cwd, ["config", "user.email"], { ok: [0, 1] }).stdout.trim();
  return email ? [] : ["-c", "user.name=Mandrill", "-c", "user.email=mandrill@localhost"];
}
