import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { during } from "../agents/working.js";
import type { MandrillConfig } from "../core/config.js";
import type { CommandRunner } from "../work/gates.js";
import { git, identityArgs, revParse } from "./git.js";

/** What a fresh worktree needs before agents work in it, and committing what they did there. */

/** Links the shared directories in and runs the setup commands. Returns why it failed, or null. */
export async function prepareWorktree(root: string, dir: string, config: MandrillConfig, command: CommandRunner, opts: { signal?: AbortSignal; onEvent?: (e: string) => void; shareDirs?: string[] } = {}): Promise<string | null> {
  for (const d of opts.shareDirs ?? config.run.shareDirs) {
    const src = path.join(root, d);
    const dest = path.join(dir, d);
    if (existsSync(src) && !existsSync(dest)) {
      mkdirSync(path.dirname(dest), { recursive: true });
      // Windows lets only some users make symbolic links, and everyone junctions.
      symlinkSync(src, dest, process.platform === "win32" ? "junction" : "dir");
    }
  }
  for (const cmd of config.run.setup) {
    opts.onEvent?.(`setup: ${cmd}`);
    const res = await during(`setting up: ${cmd}`, () => command(cmd, dir, config.work.gateTimeoutSec * 1000, opts.signal));
    if (opts.signal?.aborted) return "Interrupted.";
    if (!res.passed) return `Setup command "${cmd}" ${res.timedOut ? "timed out" : `exited with ${res.exitCode}`}.`;
  }
  return null;
}

/** Commits these files, as they are in `dir`. Returns the commit, or null when nothing differs from the last one. */
export function commitFiles(dir: string, files: string[], message: string): string | null {
  // A path an agent created and a later attempt deleted is neither on disk nor tracked; skip it.
  const stageable = files.filter((f) => existsSync(path.join(dir, f)) || git(dir, ["cat-file", "-e", `HEAD:${f}`], { ok: [0, 1, 128] }).status === 0);
  if (stageable.length) git(dir, ["add", "-A", "--", ...stageable.map((f) => `:(literal)${f}`)]);
  if (git(dir, ["diff", "--cached", "--quiet"], { ok: [0, 1] }).status === 0) return null;
  git(dir, [...identityArgs(dir), "commit", "-q", "--no-verify", "-m", message]);
  return revParse(dir, "HEAD");
}
