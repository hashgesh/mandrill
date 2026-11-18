import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { isStatePath } from "../core/paths.js";
import type { WriteGuard } from "./contract.js";

/**
 * Marmoset — the context compiler, done by code. Puts the files a node said it
 * needs (`reads`) into the worker's prompt up front, so the worker does not
 * spend turns reading them one by one. Only readable files go in (the same
 * check as the Read tool: no secrets, no git internals); large files and those
 * past the budget are named instead, for the worker to read in ranges.
 */
export function compileContext(guard: WriteGuard, globs: string[], opts: { maxFileBytes: number; budgetBytes: number }): string | undefined {
  if (!globs.length || opts.budgetBytes <= 0) return undefined;
  const res = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: guard.root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) return undefined;
  // A literal path is a stronger signal than a broad glob; when the budget runs out,
  // pack the files the node named most specifically instead of the alphabetically first.
  const matchers = globs.map((g) => ({ test: picomatch(g, { dot: true }), weight: g.replace(/[*?[\]{}()!+@]/g, "").length }));
  const weight = (rel: string) => Math.max(...matchers.filter((m) => m.test(rel)).map((m) => m.weight));
  const files = [...new Set(res.stdout.split("\0").filter(Boolean))]
    .filter((f) => matchers.some((m) => m.test(f)) && !isStatePath(f) && guard.checkRead(f).ok)
    .sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1));

  const parts: string[] = [];
  const named: string[] = [];
  let used = 0;
  for (const rel of files) {
    let size: number;
    try {
      const st = statSync(path.join(guard.root, rel));
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue; // deleted in the worktree
    }
    if (size > opts.maxFileBytes) {
      named.push(`${rel} (${Math.round(size / 1000)} KB, read in ranges)`);
      continue;
    }
    if (used + size > opts.budgetBytes) {
      named.push(rel);
      continue;
    }
    const text = readFileSync(path.join(guard.root, rel), "utf8");
    if (text.includes("\0")) continue; // binary
    used += size;
    parts.push(`<file path=${JSON.stringify(rel)}>\n${text}${text.endsWith("\n") ? "" : "\n"}</file>`);
  }
  if (!parts.length && !named.length) return undefined;
  if (named.length) parts.push(`Also relevant, not included here (read them as needed): ${named.join(", ")}`);
  return parts.join("\n");
}
