import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { WriteGuard } from "./contract.js";

/**
 * Which commands only look at the project, as code can tell from their words alone. They run unasked, so what stands here
 * must be sure: every flag is one known to write nothing and start nothing, and no secret-looking file can come out.
 */

const WINDOWS = process.platform === "win32";

type Args = { flags: string[]; rest: string[] };
interface Reader {
  /** Every flag must match. */
  flag: RegExp;
  /** Flags that take the next word as their value. */
  takes?: RegExp;
  /** What the other words may be; "names": only names or facts of files come out, not what they hold. */
  rest: "files" | "names" | "words" | "none" | ((a: Args, may: May) => boolean);
}
interface May {
  /** The file's content may be shown. */
  show: (f: string) => boolean;
  /** It may be looked for, listed or counted. */
  name: (f: string) => boolean;
  /** Everything below the folder may be shown; "all": with what git ignores. */
  below: (dir: string, what: "all" | "visible") => boolean;
}

const files = (list: string[], may: May) => list.every(may.show);
/** A search: the pattern, unless -e gave it, then files or folders. */
const search = (all: "all" | "visible", recursive: (flags: string[]) => boolean) => ({ flags, rest }: Args, may: May): boolean => {
  const where = flags.some((f) => /^(?:-e|--regexp)/.test(f)) ? rest : rest.slice(1);
  if (!recursive(flags)) return files(where, may);
  return (where.length ? where : ["."]).every((f) => may.show(f) || may.below(f, all));
};

const GLOB = /[*?[~]/;
/** More files than this are not looked at one by one. */
const MAX_MATCHES = 2_000;
/**
 * All a glob of * and ? may stand for below `at`, hidden files too, though the shell leaves those out: rather too many
 * than one too few. Null when that cannot be told.
 */
function matchesOf(glob: string, at: string): string[] | null {
  if (/[[~\\]|^\/|(?:^|\/)\.\.(?:\/|$)/.test(glob)) return null;
  let found = [""];
  for (const part of glob.split("/").filter((p) => p && p !== ".")) {
    const like = GLOB.test(part) && new RegExp(`^${part.replace(/[.+^${}()|\]]/g, "\\$&").replace(/\*/g, "[^]*").replace(/\?/g, "[^]{1,2}")}$`);
    found = found.flatMap((dir) => {
      if (!like) return existsSync(path.join(at, dir, part)) ? [path.join(dir, part)] : [];
      try {
        return readdirSync(path.join(at, dir)).filter((n) => like.test(n)).map((n) => path.join(dir, n));
      } catch {
        return []; // no folder
      }
    });
    if (found.length > MAX_MATCHES) return null;
  }
  return found;
}
const NUMBER = /^\+?\d+$/;
const READERS: Record<string, Reader> = {
  cat: { flag: /^-[bEnsTv]+$/, rest: "files" },
  nl: { flag: /^-(?:ba|[bnsw]\S*)$/, rest: "files" },
  head: { flag: /^-(?:[qv]|[nc]?\d*)$/, takes: /^-[nc]$/, rest: "files" },
  tail: { flag: /^-(?:[qv]|[nc]?\+?\d*)$/, takes: /^-[nc]$/, rest: "files" },
  wc: { flag: /^-[clmwL]+$/, rest: "names" },
  ls: { flag: /^-[1aAdFghlRrSt]+$/, rest: "names" },
  tree: { flag: /^-(?:[adfsCF]+|[LIP])$|^--(?:dirsfirst|noreport|gitignore)$/, takes: /^-[LIP]$/, rest: "names" },
  du: { flag: /^-(?:[achs]+|d\d*)$|^--max-depth=\d+$/, takes: /^-d$/, rest: "names" },
  stat: { flag: /^-[Lt]$/, rest: "names" },
  file: { flag: /^-[bi]+$/, rest: "names" },
  realpath: { flag: /^$/, rest: "names" },
  basename: { flag: /^$/, rest: "words" },
  dirname: { flag: /^$/, rest: "words" },
  grep: {
    flag: /^-(?:[cEFhHilnoqrsvwxP]+|[ABCm]\d*|e)$|^--(?:(?:include|exclude|exclude-dir|color|colour)(?:=.*)?|line-number|ignore-case|recursive|count|files-with-matches)$/,
    takes: /^-(?:[ABCme])$|^--(?:include|exclude|exclude-dir)$/,
    rest: search("all", (flags) => flags.some((f) => f === "--recursive" || /^-[A-Za-z]*r/.test(f))),
  },
  rg: {
    flag: /^-(?:[cFhHilNnosSvwxUP]+|[ABCm]\d*|[gte])$|^--(?:(?:glob|type|color|max-count|context)(?:=.*)?|files|files-with-matches|line-number|no-heading|ignore-case|smart-case|count)$/,
    takes: /^-[ABCmgte]$|^--(?:glob|type|color|max-count|context)$/,
    rest: ({ flags, rest }, may) => (flags.includes("--files") ? rest.every(may.name) : search("visible", () => true)({ flags, rest }, may)),
  },
  find: {
    flag: /^-(?:name|iname|path|ipath|wholename|type|maxdepth|mindepth|not|o|or|a|and|size|mtime|mmin|newer|empty|print|prune)$/,
    takes: /^-(?:name|iname|path|ipath|wholename|type|maxdepth|mindepth|size|mtime|mmin|newer)$/,
    rest: "names",
  },
  // Only lines by their number: a script of sed's can write files and run commands.
  sed: { flag: /^-n$/, rest: ({ flags, rest: [script = "", ...where] }, may) => flags.length > 0 && /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?p;?)+$/.test(script) && files(where, may) },
  sort: { flag: /^-(?:[bdfghiMnrsuV]+|[kt]\S*)$/, takes: /^-[kt]$/, rest: "files" },
  uniq: { flag: /^-[cdiu]+$/, rest: "none" }, // a second file would be written to
  cut: { flag: /^-(?:[dfcb]\S*|s)$/, takes: /^-[dfcb]$/, rest: "files" },
  tr: { flag: /^-[cds]+$/, rest: "words" },
  diff: { flag: /^-(?:[abBiNqruwy]+|U\d+)$/, rest: "files" },
  jq: { flag: /^-[rcSe]+$/, rest: ({ rest: [filter = "", ...where] }, may) => /^[\w.[\]"|, :-]+$/.test(filter) && !/\b(?:env|input\w*)\b/.test(filter) && files(where, may) },
  // Without -l it shows the files themselves, and with -w it changes them.
  gofmt: { flag: /^-(?:l|s)$/, rest: ({ flags, rest }, may) => flags.includes("-l") && rest.length > 0 && rest.every(may.name) },
  test: { flag: /^-[defLrswxzn]$/, rest: "names" },
  echo: { flag: /^-[neE]+$|^-{2,}$/, rest: "words" },
  printf: { flag: /^$/, rest: "words" },
  which: { flag: /^-a$/, rest: "words" },
  type: { flag: /^$/, rest: "words" },
  true: { flag: /^$/, rest: "none" },
  false: { flag: /^$/, rest: "none" },
  pwd: { flag: /^$/, rest: "none" },
};
/** Programs of the same name on Windows do other things, or wait for what is typed. */
const ELSEWHERE_ON_WINDOWS = ["find", "sort", "type", "tree"];

/** Whether the command only shows what the agent could Read anyway. `bases`: the folders it may stand in. */
export function onlyReads(guard: WriteGuard, { words, expands }: { words: string[]; expands: boolean }, bases: string[] = [guard.root]): boolean {
  const [tool = "", ...args] = words;
  // cmd.exe fills in %NAME% and reads ^ itself.
  if (WINDOWS && (ELSEWHERE_ON_WINDOWS.includes(tool) || words.some((w) => /[%^]/.test(w)))) return false;
  if (tool === "git") return gitReads(guard, args);
  if (args.length === 1 && /^(?:--version|-[vV])$/.test(args[0]!) && /^(?:node|npm|npx|pnpm|yarn|bun|deno|python3?|pip3?|go|cargo|rustc|java|ruby|php|git|docker|gh|tsc|make)$/.test(tool)) return true;
  if (tool === "go" && args.length === 1 && args[0] === "version") return true;
  const reader = Object.hasOwn(READERS, tool) ? READERS[tool]! : null;
  if (!reader) return false;

  const flags: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-") rest.push(a);
    else if (!reader.flag.test(a)) return false;
    else {
      flags.push(a);
      if (reader.takes?.test(a) && expands && reader.rest !== "names" && GLOB.test(args[i + 1] ?? "")) return false;
      if (reader.takes?.test(a)) i++;
    }
  }
  const at = bases.at(-1)!;
  const allowed = (f: string) => bases.every((b) => guard.checkRead(path.resolve(b, f)).ok);
  // What a glob stands for is known to the shell alone: below a folder of the project, and only names come out of it.
  const fixed = (f: string) => {
    if (/^~|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(f) && GLOB.test(f)) return null;
    const cut = f.search(/[*?[]/);
    return cut < 0 ? f : f.slice(0, cut).replace(/[^\\/]*$/, "") || ".";
  };
  const is = (f: string, what: "isFile" | "isDirectory") => statSync(path.resolve(at, f), { throwIfNoEntry: false })?.[what]() === true;
  const may: May = {
    show: (f) => {
      if (!GLOB.test(f)) return allowed(f) && is(f, "isFile");
      // Each file it stands for must be one that may be shown, and none may pass for a flag. cmd.exe leaves globs to the program.
      const all = WINDOWS || bases.length > 1 ? null : matchesOf(f, at);
      return !!all && all.every((m) => !m.startsWith("-") && allowed(m) && is(m, "isFile"));
    },
    name: (f) => {
      const base = fixed(f);
      return base !== null && !base.startsWith("~") && allowed(base);
    },
    below: (dir, what) => !GLOB.test(dir) && allowed(dir) && is(dir, "isDirectory") && bases.every((b) => !existsSync(path.resolve(b, dir)) || guard.clean(path.resolve(b, dir), what)),
  };
  // The shell may put any file there, also where a pattern should stand.
  if (expands && typeof reader.rest === "function" && rest.some((w) => GLOB.test(w))) return false;
  switch (reader.rest) {
    case "none":
      return rest.length === 0;
    case "words":
      return true;
    case "names":
      return rest.every(may.name);
    case "files":
      return files(rest.filter((f) => !NUMBER.test(f) || existsSync(path.resolve(at, f))), may);
    default:
      return reader.rest({ flags, rest }, may);
  }
}

function gitReads(guard: WriteGuard, args: string[]): boolean {
  const [sub, ...flags] = args[0] === "--no-pager" ? args.slice(1) : args;
  if (sub !== "status" && flags.some((f) => /^(?:-[OpuSGLcm]|--(?:output|ext-diff|textconv|no-index|patch|open-files|cc$))/.test(f))) return false;
  if (sub === "status" || sub === "log") return true;
  if (["rev-parse", "ls-files", "merge-base", "describe"].includes(sub ?? "")) return true;
  if (sub === "branch") return flags.every((f) => /^(?:--show-current|-a|-r|-v+|--list)$/.test(f));
  if (sub === "diff" && flags.some((f) => /^--(?:stat|shortstat|numstat|name-only|name-status)$/.test(f))) return true; // no file's content
  return sub === "diff" && guard.clean(guard.root, "tracked");
}
