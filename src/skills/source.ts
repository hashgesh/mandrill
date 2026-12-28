import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { offlineChosen } from "../core/network.js";

/** Where skills and marketplaces are got from: a folder here, or a repository read with git. */

export class SkillError extends Error {}

export const NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/** "owner/repo" is GitHub's; else an address git reads over https or ssh. Git's other transports can run programs. */
function gitAddress(source: string): string | null {
  if (/^\w[\w-]*\/[\w.-]*\w$/.test(source)) return `https://github.com/${source}`;
  return /^(?:https:\/\/|ssh:\/\/|[\w.-]+@[\w.-]+:)[^\s]+$/.test(source) ? source : null;
}

export const sourceName = (source: string): string => source.replace(/[\\/]+$/, "").replace(/\.git$/, "").split(/[\\/:]/).at(-1)!.toLowerCase();

function clone(address: string, into: string, { ref, sha }: { ref?: string; sha?: string } = {}): string {
  if (offlineChosen()) throw new SkillError(`Mandrill is set to work offline, so it does not get ${address}. A folder on this computer still works.`);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[]) => spawnSync("git", args, { encoding: "utf8", env, windowsHide: true, timeout: 300_000 });
  let res = git(["clone", "--quiet", "--depth", "1", ...(ref && !sha ? [`--branch=${ref}`] : []), "--", address, into]);
  if (res.status === 0 && sha) {
    res = git(["-C", into, "fetch", "--quiet", "--depth", "1", "origin", sha]);
    if (res.status === 0) res = git(["-C", into, "checkout", "--quiet", "--detach", sha]);
  }
  if (res.status !== 0) throw new SkillError(`Could not get ${address}: ${(res.stderr || res.error?.message || "git failed").trim()}`);
  return git(["-C", into, "rev-parse", "HEAD"]).stdout.trim();
}

/** A folder of this computer that `source` names, or null. */
export function folderAt(source: string, cwd = process.cwd()): string | null {
  const folder = path.resolve(cwd, source.replace(/^~(?=$|[\\/])/, () => homedir()));
  return existsSync(folder) && statSync(folder).isDirectory() ? folder : null;
}

/** Hands `use` a source's files: the folder itself, or a copy got with git that is gone afterwards. "#branch" at the end of an address picks one. */
export function withSource<T>(source: string, use: (dir: string, from: { address: string; commit: string | null }) => T, at: { ref?: string; sha?: string; /** Never a folder: a marketplace got from elsewhere says it. */ remote?: boolean } = {}): T {
  const folder = at.remote ? null : folderAt(source);
  if (folder) return use(folder, { address: folder, commit: null });
  const [plain, branch] = source.split("#", 2) as [string, string?];
  const address = gitAddress(plain);
  if (!address) throw new SkillError(`"${source}" is neither a folder here nor a repository. Give owner/repo, an https or ssh address, or a folder.`);
  const work = mkdtempSync(path.join(tmpdir(), "mandrill-skills-"));
  try {
    const into = path.join(work, sourceName(plain));
    const commit = clone(address, into, { ref: branch || at.ref, sha: at.sha });
    return use(into, { address: branch ? `${address}#${branch}` : address, commit });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
