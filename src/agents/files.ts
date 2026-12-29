import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, type Dirent } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import picomatch from "picomatch";
import { z } from "zod";

/**
 * Read, Grep, Glob, Edit and Write for agents that do not run on the Agent SDK (src/agents/openai.ts). Their
 * names and inputs are the SDK's, so the tool policy (policy.ts) judges both alike. They check nothing about
 * access themselves: every call has passed the policy first.
 */

/** A tool as an agent's model sees it. `run` returns the result's text, or throws with what to tell the model. */
export interface AgentTool {
  name: string;
  description: string;
  input: z.ZodType<Record<string, unknown>>;
  run: (input: Record<string, unknown>) => Promise<string>;
}

const exec = promisify(execFile);
const MAX_LINES = 2000;
const MAX_LINE = 2000;
const MAX_MATCHES = 250;
/** Entries looked at when git does not list them. */
const MAX_WALK = 50_000;

const define = <S extends z.ZodObject>(name: string, description: string, input: S, run: (i: z.infer<S>) => Promise<string> | string): AgentTool => ({
  name,
  description,
  input,
  run: async (i) => run(i as z.infer<S>),
});

const count = z.number().int().min(0).optional();

/** The file tools of one agent session, working in `cwd`. */
export function fileTools(cwd: string, signal?: AbortSignal): AgentTool[] {
  const root = realpathSync(cwd);
  const seen = new Set<string>();
  const resolve = (p: string) => {
    const abs = path.resolve(root, p);
    return existsSync(abs) ? realpathSync(abs) : abs;
  };
  const git = async (args: string[]) => {
    const { stdout } = await exec("git", ["-c", "core.quotePath=false", ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 30_000, signal });
    return stdout;
  };
  let repo: Promise<boolean> | undefined;
  const inRepo = () => (repo ??= git(["rev-parse", "--is-inside-work-tree"]).then(() => true, () => false));
  /** A folder's files without git; packages are left out, as they are where git ignores them. */
  const walk = (under: string) => {
    const files: string[] = [];
    const open = [under];
    for (let seen = 0; open.length && seen < MAX_WALK; ) {
      const dir = open.pop()!;
      let entries: Dirent[];
      try {
        entries = readdirSync(path.join(root, dir), { withFileTypes: true });
      } catch {
        continue; // not ours to read
      }
      seen += entries.length;
      for (const e of entries) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (!e.isDirectory()) files.push(rel);
        else if (e.name !== ".git" && e.name !== "node_modules") open.push(rel);
      }
    }
    return files;
  };
  const text = (abs: string, p: string) => {
    if (!existsSync(abs)) throw new Error(`${p} does not exist.`);
    if (!statSync(abs).isFile()) throw new Error(`${p} is not a file.`);
    const body = readFileSync(abs);
    if (body.includes(0)) throw new Error(`${p} is a binary file.`);
    return body.toString("utf8");
  };
  /** Which files the globs name, "a" or "!a" each, the last that fits deciding, as ripgrep has it. */
  const globs = (given = ""): ((f: string) => boolean) => {
    const all = given.split(/\s+/).flatMap((g) => g.split(/,(?![^{]*\})/)).filter(Boolean).map((g) => {
      const not = g.startsWith("!");
      const glob = (not ? g.slice(1) : g).replace(/^\//, "");
      return { not, fits: picomatch(glob, { dot: true, basename: !glob.includes("/") }) };
    });
    const some = all.some((g) => !g.not);
    return (f) => {
      const last = all.findLast((g) => g.fits(f));
      return last ? !last.not : !some;
    };
  };
  const capped = (lines: string[], max: number) => (lines.length > max ? [...lines.slice(0, max), `(${lines.length - max} more; narrow the search)`] : lines).join("\n");

  return [
    define(
      "Read",
      "Reads a text file; lines come numbered, as <number><tab><line>. offset is the first line (from 1), limit the number of lines.",
      z.object({ file_path: z.string(), offset: count, limit: count }),
      ({ file_path, offset, limit }) => {
        const abs = resolve(file_path);
        const body = text(abs, file_path);
        seen.add(abs);
        if (body === "") return "(empty file)";
        const lines = body.replace(/\n$/, "").split("\n");
        const from = Math.max(offset ?? 1, 1);
        const part = lines.slice(from - 1, from - 1 + Math.min(limit || MAX_LINES, MAX_LINES));
        if (!part.length) return `(${file_path} has only ${lines.length} lines)`;
        const rest = lines.length - (from - 1 + part.length);
        return part.map((l, i) => `${from + i}\t${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}… (line cut)` : l}`).join("\n") + (rest > 0 ? `\n(${rest} more lines)` : "");
      },
    ),
    define(
      "Glob",
      'Lists the repository\'s files whose path, relative to `path` (default: the repository root), matches a glob such as "src/**/*.ts". Ignored files are left out.',
      z.object({ pattern: z.string(), path: z.string().optional() }),
      async ({ pattern, path: under }) => {
        const dir = path.relative(root, resolve(under ?? ".")).split(path.sep).join("/");
        const match = picomatch(pattern, { dot: true });
        const files = (await inRepo()) ? (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0") : walk(dir);
        const hits = [...new Set(files)].filter((f) => f && (!dir || f.startsWith(`${dir}/`)) && match(dir ? f.slice(dir.length + 1) : f) && existsSync(path.join(root, f)));
        return hits.length ? capped(hits.sort(), MAX_MATCHES) : "No files match.";
      },
    ),
    define(
      "Grep",
      'Searches file contents with a regular expression. In a directory (default: the whole repository) it lists the files that match; output_mode "content" shows the matching lines, of all files at once.',
      z.object({
        pattern: z.string(),
        path: z.string().optional(),
        glob: z.string().optional().describe('Only files matching this, e.g. "*.ts"; "!*.ts" leaves them out; several with spaces between'),
        output_mode: z.enum(["files_with_matches", "content", "count"]).optional(),
        "-i": z.boolean().optional().describe("Ignore case"),
        "-n": z.boolean().optional().describe("Line numbers with content; on by default"),
        "-A": count.describe("Lines shown after each match"),
        "-B": count.describe("Lines shown before each match"),
        "-C": count.describe("Lines shown around each match"),
        head_limit: count,
      }),
      async (i) => {
        const abs = resolve(i.path ?? ".");
        if (!existsSync(abs)) throw new Error(`${i.path} does not exist.`);
        const file = statSync(abs).isFile();
        const mode = i.output_mode ?? "files_with_matches";
        const context = mode === "content" ? (["-A", "-B", "-C"] as const).flatMap((k) => (i[k] ? [`${k}${i[k]}`] : [])) : [];
        const flags = [
          // One file is searched even when git ignores it; a directory only in what git would show.
          file || !(await inRepo()) ? "--no-index" : "--untracked",
          "-I",
          ...(i["-i"] ? ["-i"] : []),
          ...(mode === "files_with_matches" ? ["-l"] : mode === "count" ? ["-c"] : i["-n"] === false ? [] : ["-n"]),
          ...(file && mode === "content" ? ["-h"] : []),
          ...context,
        ];
        const under = path.relative(root, abs) || ".";
        const search = async (dialect: string) => {
          if (file) return git(["grep", dialect, ...flags, "-e", i.pattern, "--", under]);
          // First which files have it, then the lines of those that are asked for.
          const [scope, , ...how] = flags;
          const wanted = globs(i.glob);
          const hits = (await git(["grep", dialect, scope!, "-I", "-l", "-z", ...(i["-i"] ? ["-i"] : []), "-e", i.pattern, "--", under])).split("\0").filter((f) => f && wanted(f));
          if (!hits.length || mode === "files_with_matches") return hits.join("\n");
          return git(["grep", dialect, "--no-index", "-I", "-H", ...how.filter((f) => f !== "-H"), "-e", i.pattern, "--", ...hits.slice(0, i.head_limit || MAX_MATCHES).map((f) => `:(literal)${f}`)]);
        };
        let out: string;
        try {
          // Not every git is built with Perl-style expressions.
          out = await search("-P").catch((err: Error & { stderr?: string }) => (/Perl-compatible/.test(err.stderr ?? "") ? search("-E") : Promise.reject(err)));
        } catch (err) {
          const e = err as Error & { code?: unknown; stderr?: string };
          if (e.code === 1 && !e.stderr) return "No matches.";
          throw new Error(`Grep failed: ${e.stderr?.trim() || e.message}`);
        }
        const lines = out.split("\n").filter((l, n, all) => l || n < all.length - 1);
        return lines.length ? capped(lines.map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l)), i.head_limit || MAX_MATCHES) : "No matches.";
      },
    ),
    define(
      "Edit",
      "Replaces old_string with new_string in a file. old_string must be the file's exact text, without the line numbers Read adds, and occur once; with replace_all every occurrence is replaced.",
      z.object({ file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
      ({ file_path, old_string, new_string, replace_all }) => {
        const abs = resolve(file_path);
        const body = text(abs, file_path);
        if (old_string === "") throw new Error("old_string is empty. Use Write to create a file.");
        if (old_string === new_string) throw new Error("old_string and new_string are the same.");
        // Models write \n; a file with Windows line ends keeps them.
        const crlf = !body.includes(old_string) && body.includes("\r\n");
        const native = (s: string) => (crlf ? s.replace(/\r?\n/g, "\r\n") : s);
        const parts = body.split(native(old_string));
        if (parts.length === 1) throw new Error(`old_string was not found in ${file_path}. Read the file again and copy the text exactly.`);
        if (parts.length > 2 && !replace_all) throw new Error(`old_string occurs ${parts.length - 1} times in ${file_path}. Include more of the lines around it, or set replace_all.`);
        writeFileSync(abs, parts.join(native(new_string)));
        seen.add(abs);
        return `Edited ${file_path}.`;
      },
    ),
    define(
      "Write",
      "Creates a file, or replaces all of an existing one, which must have been read first. Prefer Edit for a change to an existing file.",
      z.object({ file_path: z.string(), content: z.string() }),
      ({ file_path, content }) => {
        const abs = resolve(file_path);
        if (existsSync(abs)) {
          if (!statSync(abs).isFile()) throw new Error(`${file_path} is not a file.`);
          if (!seen.has(abs)) throw new Error(`${file_path} exists. Read it first, or change it with Edit.`);
        } else if (lstatSync(abs, { throwIfNoEntry: false })) {
          // Writing through a link whose target is missing would create that target, wherever it is.
          throw new Error(`${file_path} is a broken symbolic link.`);
        }
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, content);
        seen.add(abs);
        return `Wrote ${file_path}.`;
      },
    ),
  ];
}
