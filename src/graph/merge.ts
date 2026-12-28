import type { MandrillPaths } from "../core/paths.js";
import { dirtyPaths } from "../work/run.js";
import { changesApart } from "./apart.js";
import { branchExists, git, GitError, identityArgs } from "./git.js";
import { GraphStoreError, loadGraph, loadState } from "./store.js";
import { summarize } from "./troop.js";

export interface MergeResult {
  /** The plan branch, deleted once merged. */
  branch: string;
  /** The branch it was merged into: the one checked out. */
  into: string;
  /** The merge commit. */
  commit: string;
}

/** The branch checked out in the user's own repository, or null when HEAD is detached. */
export function currentBranch(root: string): string | null {
  const r = git(root, ["symbolic-ref", "--short", "-q", "HEAD"], { ok: [0, 1] });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Merges a finished plan's branch (mandrill/<plan>), or a change made beside other work, into the branch checked out,
 * as one merge commit, then deletes that branch. Only a plan whose nodes all passed, and whose final
 * review did not fail, is merged; a conflict leaves everything as it was.
 */
export function mergePlan(paths: MandrillPaths, planId: string): MergeResult {
  const { root } = paths;
  const branch = `mandrill/${planId}`;
  const change = changesApart(paths).find((c) => c.id === planId);
  if (change) {
    const { status, node } = change.record;
    if (status !== "passed") throw new GraphStoreError(`The last work on ${branch} did not pass (${status}). Go on with it (mandrill do --on ${planId} "…"), or merge it by hand: git merge ${branch}`);
    return mergeBranch(root, branch, `mandrill: merge ${planId}\n\n${node.goal.split("\n")[0]}`);
  }
  const graph = loadGraph(paths, planId);
  if (!branchExists(root, branch)) throw new GraphStoreError(`Plan ${planId} has no branch ${branch}: it was merged already, or never run.`);
  const state = loadState(paths, planId);
  if (!state || !summarize(state).done) throw new GraphStoreError(`Plan ${planId} is not finished: run it until every node passes, then merge.`);
  if (state.finalReview && !state.finalReview.passed) {
    throw new GraphStoreError(`Plan ${planId} failed its final review; look at it (git log ${state.baseCommit.slice(0, 9)}..${branch}) before merging by hand.`);
  }
  return mergeBranch(root, branch, `mandrill: merge plan ${planId}\n\n${graph.goal.split("\n")[0]}`);
}

function mergeBranch(root: string, branch: string, message: string): MergeResult {
  const into = currentBranch(root);
  if (!into) throw new GitError("HEAD is not on a branch; check out the branch to merge into.");
  if (into === branch) throw new GitError(`${branch} itself is checked out; check out the branch to merge it into.`);
  const dirty = dirtyPaths(root);
  if (dirty.length) throw new GitError(`${dirty.length} uncommitted change(s) (${dirty.slice(0, 3).join(", ")}); commit or stash them first.`);

  const res = git(root, [...identityArgs(root), "merge", "--no-ff", "--no-verify", "-q", "-m", message, branch], { ok: [0, 1] });
  if (res.status !== 0) {
    const conflicts = git(root, ["diff", "--name-only", "--diff-filter=U"], { ok: [0, 1] }).stdout.trim().split("\n").filter(Boolean);
    git(root, ["merge", "--abort"], { ok: [0, 128] });
    throw new GitError(
      `Merging ${branch} into ${into} conflicts${conflicts.length ? ` in ${conflicts.join(", ")}` : ""}; nothing was changed. Merge by hand: git merge ${branch}`,
    );
  }
  git(root, ["branch", "-q", "-d", branch]); // merged, so -d is safe
  return { branch, into, commit: git(root, ["rev-parse", "HEAD"]).stdout.trim() };
}
