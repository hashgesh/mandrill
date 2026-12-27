import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import path from "node:path";
import { isStatePath } from "mandrill-cli/dist/core/paths.js";
import { identityArgs } from "mandrill-cli/dist/graph/git.js";
import type { ChangedFile, Changes } from "./shared.js";

/** What changed, read from git: the uncommitted changes, or what a plan's branch adds. Off the main thread's way, since diffs can be long. */

/** More of a file than this is not shown; the rest is counted. */
const MAX_LINES = 1500;
const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 300;

function git(root: string, args: string[], input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || stdout.trim() || err.message)) : resolve(stdout),
    );
    child.stdin!.on("error", () => {}); // it may end before it reads
    child.stdin!.end(input);
  });
}

const STATUS: Record<string, ChangedFile["status"]> = { A: "added", D: "deleted", R: "renamed", C: "added" };

function cut(patch: string): Pick<ChangedFile, "patch" | "more"> {
  const lines = patch.replace(/\n$/, "").split("\n");
  return { patch: lines.slice(0, MAX_LINES).join("\n"), more: Math.max(0, lines.length - MAX_LINES) };
}

/** `git diff --raw --numstat -p -z`: each file's status, then each one's counts, then the patches, all in the same order. */
export function parseDiff(out: string): ChangedFile[] {
  let at = 0;
  const next = () => {
    const end = out.indexOf("\0", at);
    const field = out.slice(at, end < 0 ? out.length : end);
    at = end < 0 ? out.length : end + 1;
    return field;
  };
  const files: ChangedFile[] = [];
  while (out[at] === ":") {
    const kind = next().split(" ").at(-1)![0]!;
    const first = next();
    const moved = kind === "R" || kind === "C";
    // An unmerged file comes again with its changes.
    if (kind !== "U") files.push({ path: moved ? next() : first, ...(moved ? { from: first } : {}), status: STATUS[kind] ?? "changed", added: 0, removed: 0, patch: "", more: 0 });
  }
  for (const f of files) {
    const [added, removed] = next().split("\t");
    if (f.from !== undefined) next(), next();
    if (added === "-") f.patch = null;
    else Object.assign(f, { added: Number(added), removed: Number(removed) });
  }
  // Every line of a file's content starts with a space, + or -, so only headers match.
  const patches = `\n${out.slice(at).replace(/^\0+/, "")}`.split("\ndiff --git ").slice(1);
  files.forEach((f, i) => {
    const patch = patches[i] ?? "";
    const hunks = patch.indexOf("\n@@ ");
    if (f.patch !== null && hunks >= 0) Object.assign(f, cut(patch.slice(hunks + 1)));
  });
  return files;
}

/** A file git does not know yet, as wholly added. */
async function untracked(root: string, rel: string): Promise<ChangedFile> {
  const file: ChangedFile = { path: rel, status: "added", added: 0, removed: 0, patch: null, more: 0 };
  const whole = (text: string) => {
    const lines = text.replace(/\n$/, "").split("\n");
    return text ? { ...file, added: lines.length, ...cut([`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n")) } : { ...file, patch: "" };
  };
  try {
    const abs = path.join(root, rel);
    const stat = await lstat(abs);
    if (stat.isSymbolicLink()) return whole(await readlink(abs)); // where it points, never what is there
    if (!stat.isFile() || stat.size > MAX_BYTES) return file;
    const handle = await open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const bytes = await handle.readFile();
      return bytes.includes(0) ? file : whole(bytes.toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return file; // gone since it was listed
  }
}

const newFiles = async (root: string) => (await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter((f) => f && !f.endsWith("/") && !isStatePath(f)); // a folder here is another repository

/** HEAD, or nothing at all before the first commit. */
const head = (root: string) => git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => "HEAD", async () => (await git(root, ["hash-object", "-t", "tree", "--stdin"])).trim());

const DIFF = ["diff", "--raw", "--numstat", "-p", "-z", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative"];

/** With `range`, what a plan's branch adds to where it started. */
export async function changesIn(root: string, range?: { base: string; branch: string }): Promise<Changes> {
  const tracked = parseDiff(await git(root, [...DIFF, ...(range ? [`${range.base}..refs/heads/${range.branch}`] : [await head(root)]), "--"])).filter((f) => !isStatePath(f.path));
  const fresh = range ? [] : await newFiles(root);
  const files = [...tracked.slice(0, MAX_FILES), ...(await Promise.all(fresh.slice(0, Math.max(0, MAX_FILES - tracked.length)).map((f) => untracked(root, f))))];
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : 1)), hidden: tracked.length + fresh.length - files.length };
}

/** How many files have uncommitted changes. */
export async function countChanges(root: string): Promise<number> {
  const changed = (await git(root, ["diff", "--name-only", "-z", "--no-ext-diff", "--no-relative", await head(root), "--"])).split("\0").filter((f) => f && !isStatePath(f));
  return changed.length + (await newFiles(root)).length;
}

/** Commits the files given, whole, and leaves everything else as it is. Returns the commit's short name. */
export async function commit(root: string, message: string, files: string[]): Promise<string> {
  if (!message.trim()) throw new Error("A commit needs a message.");
  if (!files.length) throw new Error("There is nothing to commit.");
  // Their names go in as they are, never as patterns.
  const only = ["--pathspec-from-file=-", "--pathspec-file-nul"];
  const there = await Promise.all(files.map((f) => lstat(path.join(root, f)).then(() => true, () => false)));
  // Git must know the new ones; one that is gone may be out of the index too, where add would not find it.
  const here = files.filter((_, i) => there[i]);
  if (here.length) await git(root, ["--literal-pathspecs", "add", ...only], here.join("\0"));
  await git(root, ["--literal-pathspecs", ...identityArgs(root), "commit", "-q", "-m", message.trim(), "--only", ...only], files.join("\0"));
  return (await git(root, ["rev-parse", "--short", "HEAD"])).trim();
}
