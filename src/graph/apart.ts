import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MandrillConfig } from "../core/config.js";
import { holderOf, sayHolder, takeLock } from "../core/lock.js";
import type { MandrillPaths } from "../core/paths.js";
import { finishedDo, type FinishedWork } from "../memory/remember.js";
import { dirtyPaths, newRunId, runWork, WorkInputError, type RunRecord, type WorkAgents, type WorkOptions } from "../work/run.js";
import { addWorktree, branchExists, git, headCommit, removeWorktree, worktreesRoot } from "./git.js";
import { graphDir } from "./store.js";
import { commitFiles, prepareWorktree } from "./worktree.js";

/**
 * `mandrill do` beside other work: in a worktree on a branch of its own, mandrill/<id>, instead of the user's checkout.
 * What it changed is committed there, passed or not, so that --on <id> can go on with it; mandrill merge <id> brings
 * a passed one in. No worktree is left behind.
 */

const branchOf = (id: string) => `mandrill/${id}`;
const treesOf = (root: string) => path.join(worktreesRoot(root), "_do");

function readRecord(paths: MandrillPaths, id: string): RunRecord | null {
  try {
    return JSON.parse(readFileSync(path.join(graphDir(paths, id), "run.json"), "utf8")) as RunRecord;
  } catch {
    return null; // a plan, a draft, or none
  }
}

/** Every change on a branch of its own that is still there, newest first, with the last run on it. */
export function changesApart(paths: MandrillPaths): { id: string; record: RunRecord }[] {
  if (!existsSync(paths.graphs)) return [];
  const last = new Map<string, RunRecord>();
  for (const d of readdirSync(paths.graphs)) {
    const r = readRecord(paths, d);
    if (r?.apart && (last.get(r.apart.id)?.createdAt ?? "") < r.createdAt) last.set(r.apart.id, r);
  }
  return [...last]
    .filter(([id]) => branchExists(paths.root, branchOf(id)))
    .map(([id, record]) => ({ id, record }))
    .sort((a, b) => (a.record.createdAt < b.record.createdAt ? 1 : -1));
}

/** Worktrees of runs that were killed: nobody works in them any more. */
function sweep(paths: MandrillPaths): void {
  const trees = treesOf(paths.root);
  for (const id of existsSync(trees) ? readdirSync(trees) : []) {
    // Only this checkout's: another worktree of the repository has locks of its own.
    if (!readRecord(paths, id)?.apart || holderOf(paths, id)) continue;
    removeWorktree(paths.root, path.join(trees, id));
    git(paths.root, ["branch", "-q", "-d", branchOf(id)], { ok: [0, 1] }); // -d keeps one that has commits
  }
}

export async function runApart(
  paths: MandrillPaths,
  config: MandrillConfig,
  agents: WorkAgents,
  opts: WorkOptions,
  /** Goes on with the change of this id. */
  on?: string,
): Promise<{ record: RunRecord; recordPath: string; finished: () => FinishedWork }> {
  const { root } = paths;
  const runId = newRunId(new Date());
  const id = on ?? runId;
  const branch = branchOf(id);
  if (on !== undefined && !changesApart(paths).some((c) => c.id === on)) throw new WorkInputError(`There is no change ${on} on a branch of its own; mandrill status lists them.`);
  const lock = takeLock(paths, id, "mandrill do");
  if ("holder" in lock) throw new WorkInputError(`Another Mandrill is working on ${branch}: ${sayHolder(lock.holder)}.`);
  const dir = path.join(treesOf(root), id);
  let made = false;
  try {
    sweep(paths);
    if (existsSync(dir)) removeWorktree(root, dir);
    mkdirSync(path.dirname(dir), { recursive: true });
    addWorktree(root, dir, { branch, ...(on === undefined ? { create: headCommit(root) } : {}) });
    made = true;
    opts.onEvent?.(`Working on branch ${branch}, ${on === undefined ? "from your last commit" : "on top of what is there"}.`);
    // Someone who only uses `do` never had to say what a worktree needs; without its packages every gate would fail.
    const shareDirs = config.run.shareDirs.length || config.run.setup.length ? undefined : ["node_modules"];
    const problem = await prepareWorktree(root, dir, config, agents.command, { signal: opts.signal, onEvent: opts.onEvent, shareDirs });
    if (problem) throw new WorkInputError(problem);

    const recordPath = path.join(graphDir(paths, runId), "run.json");
    const there = { ...paths, root: dir };
    const before = new Set(dirtyPaths(dir)); // the links, what the setup made
    const keep = (record: RunRecord) => {
      // Of an agent that broke off the record does not know the files; git does.
      const files = record.status === "passed" ? record.files : [...new Set([...record.files, ...dirtyPaths(dir).filter((f) => !before.has(f))])];
      const commit = commitFiles(dir, files, `mandrill: ${opts.goal.trim().split("\n")[0]!.slice(0, 100)}\n\nRun ${runId}${record.status === "passed" ? "" : `, which did not pass (${record.status})`}.`);
      if (commit || on !== undefined) record.apart = { id, branch };
      writeFileSync(recordPath, JSON.stringify(record, null, 2) + "\n");
    };
    try {
      const { record } = await runWork(there, config, agents, { ...opts, allowDirty: true, runId, recordPath });
      const work = finishedDo(there, record); // reads the files, which go with the worktree
      keep(record);
      return { record, recordPath, finished: () => work };
    } catch (err) {
      // The agent broke off; what it had done is kept, as it would be in the checkout.
      const record = readRecord(paths, runId);
      if (record) {
        keep(record);
        if (record.apart) opts.onEvent?.(`What was done so far is on ${branch}.`);
      }
      throw err;
    }
  } finally {
    if (made) {
      removeWorktree(root, dir);
      // Nothing was changed, so there is nothing to keep.
      if (on === undefined && !readRecord(paths, runId)?.apart) git(root, ["branch", "-q", "-D", branch], { ok: [0, 1] });
    }
    lock.release();
  }
}
