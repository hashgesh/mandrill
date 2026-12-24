import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isStatePath } from "../core/paths.js";

export type DiffSource =
  | { kind: "worktree"; includeUntracked: boolean; paths?: string[] } // uncommitted changes vs HEAD, optionally only `paths`
  | { kind: "staged" } // index vs HEAD
  | { kind: "base"; ref: string } // merge-base(ref, HEAD)..HEAD
  | { kind: "patch"; file: string }; // a .diff/.patch file, or "-" for stdin

export interface CollectedDiff {
  source: DiffSource;
  label: string;
  text: string;
  files: string[];
}

/** Chimp's notes and the kept agents are committed with the project but are no part of a change under review. */
const NOT_MEMORY = ["--", ".", ":(exclude).mandrill/memory", ":(exclude).mandrill/agents"];

export class DiffError extends Error {}

function git(cwd: string, args: string[], okCodes: number[] = [0]): string {
  // quotepath=off: non-ASCII paths appear as-is in diff headers instead of octal-escaped.
  const res = spawnSync("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw new DiffError(`git ${args.join(" ")} failed: ${res.error.message}`);
  if (!okCodes.includes(res.status ?? -1)) {
    throw new DiffError(`git ${args.join(" ")} failed: ${res.stderr.trim() || `exit ${res.status}`}`);
  }
  return res.stdout;
}

/** Decodes a C-style quoted path as git writes it ("a/caf\303\251.txt"). */
function unquote(q: string): string {
  const bytes: number[] = [];
  const escapes: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < q.length; i++) {
    const ch = q[i] as string;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = q[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(q.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** Extracts the post-change paths from a unified diff, quoted headers included. */
export function changedFiles(diff: string): string[] {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    if (!line.startsWith("diff --git ")) continue;
    const quoted = /^diff --git (?:"a\/(?:[^"\\]|\\.)*"|a\/\S.*?) "b\/((?:[^"\\]|\\.)*)"$/.exec(line);
    if (quoted?.[1] !== undefined) {
      files.add(unquote(quoted[1]));
      continue;
    }
    const plain = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (plain?.[2]) files.add(plain[2]);
  }
  return [...files];
}

export function collectDiff(cwd: string, source: DiffSource): CollectedDiff {
  let text: string;
  let label: string;
  switch (source.kind) {
    case "worktree": {
      if (source.paths && source.paths.length === 0) {
        text = "";
        label = "uncommitted changes (none selected)";
        break;
      }
      const only = source.paths ? new Set(source.paths) : null;
      const pathspec = source.paths ? ["--", ...source.paths.map((p) => `:(literal)${p}`)] : NOT_MEMORY;
      text = git(cwd, ["diff", "HEAD", "--no-color", "--no-ext-diff", ...pathspec]);
      if (source.includeUntracked) {
        const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])
          .split("\0")
          .filter((f) => f && !isStatePath(f) && (!only || only.has(f))); // state: e.g. reports without .mandrill/.gitignore
        for (const file of untracked) {
          // --no-index exits 1 when the files differ, which is always the case here.
          text += git(cwd, ["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", file], [0, 1]);
        }
      }
      label = source.includeUntracked ? "uncommitted changes (incl. untracked)" : "uncommitted changes";
      break;
    }
    case "staged":
      text = git(cwd, ["diff", "--cached", "--no-color", "--no-ext-diff", ...NOT_MEMORY]);
      label = "staged changes";
      break;
    case "base":
      text = git(cwd, ["diff", `${source.ref}...HEAD`, "--no-color", "--no-ext-diff", ...NOT_MEMORY]);
      label = `${source.ref}...HEAD`;
      break;
    case "patch":
      try {
        text = readFileSync(source.file === "-" ? 0 : source.file, "utf8");
      } catch (err) {
        throw new DiffError(`cannot read patch ${source.file}: ${(err as Error).message}`);
      }
      label = source.file === "-" ? "patch from stdin" : `patch ${source.file}`;
      break;
  }
  return { source, label, text, files: changedFiles(text) };
}
