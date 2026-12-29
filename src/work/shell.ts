import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { addRules, readPermissions, setTopic, type PermissionRules, type ShellMode } from "../core/permissions.js";
import type { Topic } from "../core/topics.js";
import { looksOf, type Looks } from "./looks.js";

export { permissionsFile } from "../core/permissions.js";
import type { WriteGuard } from "./contract.js";

/**
 * The shell Capuchin and Macaque get, in the manner of Claude Code: the node's own gates and plain reads
 * run at once, everything else asks the user, who may allow it once or from now on. Code decides here,
 * before a command runs; what it changed is measured afterwards (src/work/run.ts). It is not a sandbox:
 * a command the user allows can do what the user can.
 */

export type Verdict =
  | { kind: "allow" }
  /** `rules`: what "don't ask again" would allow; null when the command can only be allowed once. */
  | {
      kind: "ask";
      rules: string[] | null;
      /** Only the user can answer it, not Vervet. */
      always?: true;
    }
  | { kind: "refuse"; reason: string };

export interface ShellRules {
  mode: Exclude<ShellMode, "off">;
  /** "npm test" allows that command, "npm test *" also with anything after it. */
  allow: string[];
  /** Commands the user is asked about even where something else allows them. Deny goes before ask, ask before allow. */
  ask?: string[];
  deny: string[];
  /** The node's gate commands: Mandrill runs these anyway. */
  gates: string[];
  /** Whether `rel` is a file a command left outside the contract, as it left it: removing it again needs no question. */
  undoable?: (rel: string) => boolean;
  /** The user runs a skill, which may be about git: its changes are put to them, each time and whatever the mode, not refused. */
  asksGit?: boolean;
}

interface Segment {
  words: string[];
  /** Holds something the shell expands (a glob, ~), so the words are not what the command gets. */
  expands: boolean;
}

/** The commands of a line, or null when only a shell could tell (substitutions, redirections, blocks, …). */
export function segmentsOf(line: string): Segment[] | null {
  const out: Segment[] = [];
  let seg: Segment = { words: [], expands: false };
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) seg.words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    const any = seg.words.length > 0;
    if (any) out.push(seg);
    seg = { words: [], expands: false };
    return any;
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    const rest = line.slice(i);
    // The redirections that write no file.
    const quiet = word === null ? /^(?:[12]?>&[12]|[12&]?>\s*\/dev\/null)(?=[\s;|&]|$)/.exec(rest) : null;
    const joint = /^(?:&&|\|\||;|\|(?!&))/.exec(rest);
    if (quiet) i += quiet[0].length;
    else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + line.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const m = /^"([^"$`\\]*)"/.exec(rest);
      if (!m) return null;
      word = (word ?? "") + m[1];
      i += m[0].length;
    } else if (joint) {
      if (!endSegment()) return null;
      i += joint[0].length;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else if (/[\n\r$`\\<>&(){}#!]/.test(c)) return null;
    else {
      if (/[*?[~]/.test(c)) seg.expands = true;
      word = (word ?? "") + c;
      i++;
    }
  }
  endSegment();
  return out.length ? out : null;
}

const matches = (rule: string, words: string[]): boolean => {
  const want = rule.trim().split(/\s+/);
  const prefix = want.at(-1) === "*" && want.length > 1;
  if (prefix) want.pop();
  return (prefix ? words.length >= want.length : words.length === want.length) && want.every((w, i) => w === words[i]);
};

/** git commands that change nothing. Every other one is Mandrill's: branches, commits and the index are how it tells changes apart. */
const GIT_READS = ["status", "diff", "log", "show", "blame", "ls-files", "grep", "rev-parse", "cat-file", "describe", "merge-base", "shortlog"];
const GIT_CHANGES = /\bgit\s+(?:-\S+\s+)*(?:add|am|apply|branch|checkout|cherry-pick|clean|commit|config|fetch|gc|merge|mv|pull|push|rebase|remote|reset|restore|revert|rm|stash|switch|tag|update-ref|worktree)\b/;
const GIT_REASON = "Mandrill keeps the branch, the index and the commits; an agent may only look at them (git status, diff, log, …)";

/** Tools whose first words say what will run, whatever follows. */
const BY_FIRST_WORD = ["pytest", "vitest", "jest", "tsc", "eslint", "prettier", "biome", "ruff", "mypy", "black", "flake8", "rspec", "phpunit"];
const BY_SUBCOMMAND = ["npm", "pnpm", "yarn", "bun", "npx", "cargo", "go", "dotnet", "mvn", "gradle", "./gradlew"];
/** After these anything at all can follow, so only the exact command is offered. */
const RUNS_ANYTHING = ["exec", "x", "dlx", "node", "tsx", "ts-node", "bash", "sh", "env", "-c"];

/** What "don't ask again" allows for one command: the tool and what it runs, with any arguments; else this command only. */
export function ruleFor(words: string[]): string | null {
  const [tool = "", sub, third] = words;
  const word = (w: string | undefined): w is string => !!w && !w.startsWith("-") && !RUNS_ANYTHING.includes(w) && !/\s/.test(w);
  if (BY_FIRST_WORD.includes(tool)) return `${tool} *`;
  if (BY_SUBCOMMAND.includes(tool) && word(sub)) {
    if (sub !== "run" && sub !== "run-script") return `${tool} ${sub} *`;
    if (tool === "go" || tool === "cargo") return exact(words);
    if (word(third)) return `${tool} ${sub} ${third} *`;
  }
  if (/^python3?$/.test(tool) && sub === "-m" && word(third) && BY_FIRST_WORD.includes(third)) return `${tool} -m ${third} *`;
  if (tool === "git" && sub && GIT_READS.includes(sub)) return `git ${sub} *`;
  return exact(words);
}

const exact = (words: string[]): string | null => (words.some((w) => !w || /\s/.test(w)) || words.at(-1) === "*" ? null : words.join(" "));

/** Commands that only show files, with the flags known to do no more. */
const READERS: Record<string, RegExp> = {
  cat: /^-[bEnsTv]+$/,
  head: /^-(?:[qv]|[nc]?\d*)$/,
  tail: /^-(?:[qv]|[nc]?\d*)$/,
  wc: /^-[clmwL]+$/,
  ls: /^-[1aAdFghlRrSt]+$/,
  grep: /^-(?:[cEFhHilnovwx]+|[ABCm]\d*)$/,
};

/** Whether a command only shows what the agent could Read anyway. */
function onlyReads(guard: WriteGuard, { words, expands }: Segment): boolean {
  const [tool = "", ...args] = words;
  if (expands && tool !== "grep") return false;
  if (tool === "pwd") return args.length === 0;
  if (tool === "git") {
    const [sub, ...flags] = args;
    if (sub !== "status" && flags.some((f) => /^(?:-[OpuSGLcm]|--(?:output|ext-diff|textconv|no-index|patch|open-files|cc$))/.test(f))) return false;
    if (sub === "status" || sub === "log") return true;
    return sub === "diff" && guard.secretsUnder("").length === 0;
  }
  const flag = Object.hasOwn(READERS, tool) ? READERS[tool] : undefined;
  if (!flag) return false;
  if (args.some((a) => a.startsWith("-") && !flag.test(a))) return false;
  const files = args.filter((a) => !a.startsWith("-") && !/^\+?\d+$/.test(a));
  if (tool === "grep") files.shift(); // the pattern
  if (tool === "grep" && files.some((f) => /[*?[~]/.test(f))) return false;
  return files.every((f) => {
    const c = guard.checkRead(f);
    return c.ok && (tool === "ls" || statSync(path.resolve(guard.root, f), { throwIfNoEntry: false })?.isFile() === true);
  });
}

/** `git restore <files>`, `git checkout -- <files>` or `rm <files>` of nothing but what a command left behind. */
function onlyUndoes({ words, expands }: Segment, undoable: ShellRules["undoable"]): boolean {
  if (expands || !undoable) return false;
  const line = words.join(" ");
  const head = /^(?:git restore |git checkout -- |rm (?:-f )?)/.exec(line)?.[0];
  if (!head) return false;
  const files = words.slice(head.trim().split(" ").length);
  return files.length > 0 && files.every((f) => undoable(path.posix.normalize(f)));
}

export function judgeCommand(command: string, guard: WriteGuard, rules: ShellRules): Verdict {
  const refuse = (reason: string): Verdict => ({ kind: "refuse", reason });
  const line = command.trim();
  if (!line) return refuse("the command is empty");
  if (rules.gates.includes(line)) return { kind: "allow" };

  const segments = segmentsOf(line);
  const inUndo = (s: Segment) => onlyUndoes(s, rules.undoable);
  if (segments ? segments.some((s) => /^(?:sudo|doas|su)$/.test(s.words[0]!)) : /(?:^|[\s;|&(])(?:sudo|doas|su)(?:\s|$)/.test(line)) return refuse("commands do not run as another user");
  const hit = (rule: string) => (segments ? segments.some((s) => matches(rule, s.words)) : line.includes(rule.trim().replace(/\s\*$/, "")));
  const denied = rules.deny.find(hit);
  if (denied) return refuse(`"${denied}" is refused by a deny rule`);
  // Files no agent may read are not to be read this way either.
  for (const token of line.split(/[\s;|&<>()"'=`:$]+/).filter(Boolean)) {
    const c = guard.checkRead(token);
    if (!c.ok && !c.outside && (token.includes(".git/") || /\bgit\b/.test(line) || existsSync(path.resolve(guard.root, token)))) {
      if (path.posix.normalize(token) !== ".git") return refuse(c.reason);
    }
  }
  if (segments) {
    const bad = segments.find((s) => s.words[0] === "git" && !GIT_READS.includes(s.words[1] ?? "") && !inUndo(s));
    if (bad) return rules.asksGit ? { kind: "ask", rules: null, always: true } : refuse(GIT_REASON);
  } else if (GIT_CHANGES.test(line)) return rules.asksGit ? { kind: "ask", rules: null, always: true } : refuse(GIT_REASON);

  if (rules.ask?.some(hit)) return { kind: "ask", rules: null, always: true };
  if (rules.mode === "allow" || rules.allow.some((r) => r.trim() === line && !r.trim().endsWith(" *"))) return { kind: "allow" };
  if (!segments) return { kind: "ask", rules: line.length <= 200 && !/[\n\r]/.test(line) && !line.endsWith(" *") ? [line] : null };
  const open = segments.filter((s) => !(rules.gates.some((g) => matches(g.replace(/\s\*$/, ""), s.words)) || rules.allow.some((r) => matches(r, s.words)) || onlyReads(guard, s) || inUndo(s)));
  if (!open.length) return { kind: "allow" };
  const offered = open.map((s) => ruleFor(s.words));
  return { kind: "ask", rules: offered.every((r) => r !== null) ? [...new Set(offered as string[])] : null };
}

const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIALS?|AUTH)(?:_|$)|APIKEY|^GIT_CONFIG_(?:COUNT|KEY|VALUE|PARAMETERS)/i;

/** What a command an agent chose gets of the environment: nothing named like a key, token or password. Git's settings can hold tokens too, and go together: git refuses a part of them. */
export function shellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
}

/** What the user is asked. */
export interface PermissionQuestion {
  agent: string;
  command: string;
  /** The agent's own words for what the command is for. */
  why?: string;
  rules: string[] | null;
  /** What it is about, when all of that may be allowed from now on. */
  topic?: Topic;
}
/** remember: this command from now on, or "topic" for all that is about the same. */
export type PermissionAnswer = { allow: true; remember?: true | "topic" } | { allow: false; note?: string };
export type Asker = (q: PermissionQuestion, signal?: AbortSignal) => Promise<PermissionAnswer>;

/** The user's word on commands: the rules they gave for this project, and a way to ask when somebody is there. */
export interface Permissions {
  rules(): string[];
  /** All they set for this project, as it is now. */
  own(): PermissionRules;
  /** What Vervet said of commands here. */
  looks: Looks;
  /** Whether somebody can be asked. */
  asks: boolean;
  /** Asks one question at a time; `settled` is tried again first, since the last answer may cover this one. */
  request(q: PermissionQuestion, settled: () => boolean, signal?: AbortSignal): Promise<PermissionAnswer>;
}

export function permissions(root: string, ask: Asker | null): Permissions {
  const rules = () => readPermissions(root).allow;
  let last: Promise<unknown> = Promise.resolve();
  return {
    rules,
    own: () => readPermissions(root),
    looks: looksOf(root),
    asks: ask !== null,
    request(q, settled, signal) {
      const turn = last.then(async (): Promise<PermissionAnswer> => {
        signal?.throwIfAborted();
        if (settled()) return { allow: true };
        if (!ask) return { allow: false };
        const a = await ask(q, signal);
        if (a.allow && a.remember === "topic" && q.topic) setTopic(root, q.topic, "allow");
        else if (a.allow && a.remember === true && q.rules) addRules(root, "allow", q.rules);
        return a;
      });
      last = turn.catch(() => {});
      return turn;
    },
  };
}
