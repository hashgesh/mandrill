import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ConfigSchema, configLayers, loadConfig, updateConfigFile, USER_ONLY, type Json } from "./config.js";
import { readCertificates } from "./network.js";
import { TOPICS, TOPIC_WORDS } from "./topics.js";
import { allThemes } from "./theme-store.js";
import { userConfigFile, type MandrillPaths } from "./paths.js";

/**
 * Every setting there is, for the settings screens of the TUI and the desktop app and for `mandrill config`. What a
 * setting may hold comes from the schema (config.ts); here are only the words for it. Providers and their keys have
 * a screen of their own (provider-edit.ts).
 */

export type Kind = "yes" | "choice" | "number" | "text" | "model" | "file" | "list";
export type Scope = "user" | "project";
export type Value = string | number | boolean | string[];

export interface SettingView {
  path: string;
  section: string;
  label: string;
  help: string;
  kind: Kind;
  options?: string[];
  min?: number;
  max?: number;
  /** What it is when nobody sets it; null = nothing. */
  usual: Value | null;
  /** What counts now, and who said so. "picked": /model, /effort or /permissions, in this project. */
  value: Value | null;
  from: "usual" | "user" | "project" | "picked";
  user: Value | null;
  project: Value | null;
  /** Never read from a project's file. */
  userOnly: boolean;
}

const TURNS = "Steps it may take before it is stopped";
const OWN_MODEL = "Empty = the model for every agent";

/** Section, then each of its settings: path, name, what it does. In the order they are shown. */
const WORDS: [string, [string, string, string][]][] = [
  ["General", [
    ["model", "Model", "What the agents use, unless one has its own below"],
    ["effort", "Effort", "How much they think: more is slower and costs more · auto: as the work needs; small jobs always think little"],
  ]],
  ["Connection", [
    ["network.mode", "Internet", "auto: goes over to the offline model when the internet does not answer · offline: never tries it"],
    ["network.offlineModel", "Offline model", "A model on this computer or network that does the work without internet, e.g. ollama/qwen3-coder"],
    ["network.caFile", "Certificate file", "Certificates (PEM) to trust besides the usual ones, as a company's network may need"],
    ["network.systemCertificates", "Trust this computer's certificates", "Also trust what the system's own store trusts"],
    ["network.proxy", "Proxy", "The address to go through, e.g. http://proxy.example.com:8080"],
  ]],
  ["Work", [
    ["work.model", "Model", OWN_MODEL],
    ["work.gates", "Checks", "Commands that must pass after each change, in order, e.g. npm test"],
    ["work.review", "Review", "Howler looks at each change after the checks"],
    ["work.maxRepairs", "Repairs", "Times Macaque may fix a change that failed a check"],
    ["work.format", "Format", "Commands run on the changed files before the checks; {files} stands for them"],
    ["work.writes", "Files it may change", "Patterns, e.g. src/**"],
    ["work.gateTimeoutSec", "Time for a check", "Seconds"],
    ["work.agentGateRuns", "Checks it may run itself", "Times in one piece of work; 0 = none"],
    ["work.maxTurns", "Steps", TURNS],
    ["work.largeFileBytes", "Large file", "Bytes from which a file is read in parts"],
    ["work.maxRangeLines", "Lines in a part", "Of a large file"],
    ["work.contextBytes", "Files given up front", "Bytes of a plan node's files put into its prompt; 0 = none"],
  ]],
  ["Commands", [
    ["work.shell.mode", "Commands agents run", "ask: you are asked about those no rule covers · auto: a model sorts them by the topics below · allow: all run · off: none"],
    ["work.shell.level", "How much runs unasked", "In auto mode. strict: you are asked about most · balanced: tests, builds and declared packages run · relaxed: only what reaches others or the system is asked about"],
    ...TOPICS.map((t): [string, string, string] => [`work.shell.topics.${t}`, TOPIC_WORDS[t].label, `${TOPIC_WORDS[t].help} · usual: as the level says · vervet: it decides`]),
    ["work.shell.guide", "In your own words", "In auto mode, each line with its topic first, e.g. services: docker compose up is fine"],
    ["work.shell.model", "Model that looks at them", "In auto mode. Empty = the model for every agent"],
    ["work.shell.allow", "Run without asking", "A command, or its start and *, e.g. npm run lint *"],
    ["work.shell.ask", "Always ask", "Whatever else allows it"],
    ["work.shell.deny", "Never run", "Goes before every other rule"],
    ["work.shell.timeoutSec", "Time for a command", "Seconds"],
  ]],
  ["Review", [
    ["review.model", "Model", OWN_MODEL],
    ["review.failOn", "Fails on", "This and worse"],
    ["review.maxDiffBytes", "Largest change", "Bytes; a larger one is refused, not cut"],
    ["review.useIndex", "Use the index", "Give Howler a map of the repository"],
    ["review.indexMapBytes", "Size of that map", "Bytes"],
    ["review.maxTurns", "Steps", TURNS],
  ]],
  ["Plans", [
    ["plan.model", "Model", OWN_MODEL],
    ["plan.reviewRounds", "Review rounds", "Before a plan is offered to you; 0 = none"],
    ["plan.maxNodes", "Parts at most", "Of one plan"],
    ["plan.mapBytes", "Size of the repository map", "Bytes"],
    ["plan.maxTurns", "Steps", TURNS],
  ]],
  ["Running a plan", [
    ["run.concurrency", "Parts at once", "Each in a worktree of its own"],
    ["run.setup", "Set up a worktree", "Commands run once in each, e.g. npm ci"],
    ["run.shareDirs", "Shared folders", "Linked into each worktree instead, e.g. node_modules"],
    ["run.finalReview", "Final review", "The whole plan against its goal"],
    ["run.finalRepairs", "Repairs after it", "Times; 0 = none"],
    ["run.keepFailedWorktrees", "Keep failed worktrees", "To look at"],
  ]],
  ["Agents for a plan", [
    ["crew.enabled", "Agents made for the plan", "Mandrill writes one for each part; off = Capuchin does them all"],
    ["crew.model", "Mandrill's model", OWN_MODEL],
    ["crew.models", "Models it may give them", "Empty = the one for work"],
    ["crew.rescues", "Tries with another agent", "When a part is stuck; 0 = none"],
    ["crew.maxKept", "Agents kept", "For later plans; 0 = none"],
    ["crew.maxTurns", "Steps", TURNS],
  ]],
  ["Exploring", [
    ["explore.model", "Model", OWN_MODEL],
    ["explore.maxNewNodes", "Parts one may add", ""],
    ["explore.maxTotalNodes", "Parts in all", "However a plan grows"],
    ["explore.maxDepth", "Depth", "How far exploring may lead to more of it"],
    ["explore.maxTurns", "Steps", TURNS],
  ]],
  ["Conversation", [
    ["chat.model", "Model", "Mandrill, whom you talk with. Empty = the model for every agent"],
    ["chat.recap", "Recap", "Where things stand, in a line or two, when you come back after three minutes away; /recap asks for it"],
    ["ask.model", "Model of mandrill ask", "Bonobo, who answers there. Empty = the model for every agent"],
    ["ask.mapBytes", "Size of the repository map", "Bytes, for mandrill ask"],
    ["ask.maxTurns", "Steps", TURNS],
  ]],
  ["Look", [
    ["theme", "Theme", "The colours of the terminal and the desktop app; /theme shows each as you move through them"],
  ]],
  ["Status line", [
    ["statusLine.enabled", "Show it", "The line under the input"],
    ["statusLine.command", "Command", "Prints it, as in Claude Code, e.g. npx -y ccstatusline@latest. Empty = Mandrill's own line"],
    ["statusLine.padding", "Space beside it", "Columns"],
    ["statusLine.refreshInterval", "Again after", "Seconds, for a clock or the like; 0 = only when something happens"],
  ]],
  ["Memory", [
    ["memory.enabled", "Remember", "What was done in the project, for later work"],
    ["memory.model", "Model", OWN_MODEL],
    ["memory.maxChars", "Given at once", "Characters at most"],
    ["memory.describeTurns", "Steps to describe the project", ""],
  ]],
  ["Index", [
    ["index.model", "Model", OWN_MODEL],
    ["index.exclude", "Left out", "Patterns of files never read; secret-looking ones never are"],
    ["index.maxFileBytes", "Largest file", "Bytes; larger ones are left out"],
    ["index.batchBytes", "Read at once", "Bytes"],
    ["index.concurrency", "At the same time", "Agents"],
  ]],
  ["Skills", [
    ["skills.enabled", "Use skills", ""],
    ["skills.off", "Not these", "By name, or a whole plugin"],
  ]],
  ["Smart routing", [
    ["routing.work", "Implementation", "Ordered worker candidates for do and run"],
    ["routing.docs", "Documentation", "Candidates for documentation and typo tasks in do"],
    ["routing.complex", "Complex changes", "Candidates for migration, refactoring and architecture tasks in do"],
    ["routing.plan", "Planning", "Ordered models for planning"],
    ["routing.review", "Review", "Ordered models for reviewing changes"],
    ["routing.index", "Indexing", "Ordered models for file summaries"],
    ["routing.memory", "Project memory", "Ordered models for Chimp"],
    ["routing.ask", "Questions", "Ordered models for Bonobo"],
  ]],
];

interface Leaf {
  type?: string;
  enum?: string[];
  default?: Value;
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
  properties?: Record<string, Leaf>;
}
let schema: Leaf | null = null;
const at = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Json)[k] : undefined), o);
function leafAt(path: string): Leaf | undefined {
  schema ??= z.toJSONSchema(ConfigSchema, { io: "input", unrepresentable: "any" }) as Leaf;
  return path.split(".").reduce<Leaf | undefined>((l, k) => l?.properties?.[k], schema);
}

/** Every path of the schema that holds a value; a test sees that each has its words. */
export function settingPaths(): string[] {
  leafAt("model");
  const walk = (l: Leaf, under: string): string[] => Object.entries(l.properties ?? {}).flatMap(([k, v]) => (v.properties ? walk(v, `${under}${k}.`) : [`${under}${k}`]));
  return walk(schema!, "").filter((p) => p !== "providers");
}
export const wordedPaths = (): string[] => WORDS.flatMap(([, s]) => s.map(([p]) => p));

function kindOf(path: string, leaf: Leaf): Kind {
  if (path === "network.caFile") return "file";
  if (/(?:^|\.)(?:model|offlineModel)$/.test(path)) return "model";
  return leaf.enum || path === "theme" ? "choice" : leaf.type === "boolean" ? "yes" : leaf.type === "integer" || leaf.type === "number" ? "number" : leaf.type === "array" ? "list" : "text";
}

const isUserOnly = (path: string) => path === "work.shell.guide" || USER_ONLY.includes(path.split(".")[0]!);
const orNull = (v: unknown): Value | null => (v === undefined ? null : (v as Value));

/** The settings as they are for this folder. Throws when a config file cannot be read, naming it. */
export function settingViews(paths: MandrillPaths): SettingView[] {
  const { user, project, together } = configLayers(paths.config);
  const now = loadConfig(paths.config);
  return WORDS.flatMap(([section, settings]) =>
    settings.map(([path, label, help]): SettingView => {
      const leaf = leafAt(path)!;
      const userOnly = isUserOnly(path);
      const mine = at(user, path);
      const theirs = userOnly || paths.plain ? undefined : at(project, path);
      const value = at(now, path);
      const usual = leaf.default;
      const from = !isDeepStrictEqual(value, at(together, path)) ? "picked" : theirs !== undefined && !isDeepStrictEqual(theirs, usual) && isDeepStrictEqual(theirs, value) ? "project" : mine !== undefined ? "user" : "usual";
      return {
        path, section, label, help, kind: kindOf(path, leaf),
        ...(leaf.enum ? { options: leaf.enum } : path === "theme" ? { options: allThemes().map((t) => t.id) } : {}),
        // Schemas of whole numbers name the largest safe one as a bound, which is none.
        ...(leaf.exclusiveMinimum !== undefined ? { min: leaf.exclusiveMinimum + 1 } : leaf.minimum !== undefined && leaf.minimum > Number.MIN_SAFE_INTEGER ? { min: leaf.minimum } : {}),
        ...(leaf.maximum !== undefined && leaf.maximum < Number.MAX_SAFE_INTEGER ? { max: leaf.maximum } : {}),
        usual: orNull(usual), value: orNull(value), from, user: orNull(mine), project: orNull(theirs), userOnly,
      };
    }),
  );
}

/** A value as it was typed: "true", "3", or for a list one item a line. */
export function readTyped(kind: Kind, text: string): Value | null {
  const t = text.trim();
  if (kind === "list") return text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!t) return null;
  if (kind === "number") return /^\d+$/.test(t) ? Number(t) : t; // the schema says what is wrong with it
  if (kind === "yes") return /^(?:true|yes|on)$/i.test(t) ? true : /^(?:false|no|off)$/i.test(t) ? false : t;
  return t;
}

function put(config: Json, keys: string[], value: Value | null): Json {
  const [key, ...rest] = keys as [string, ...string[]];
  const { [key]: old, ...others } = config;
  if (!rest.length) return value === null ? others : { ...config, [key]: value };
  const inner = put(typeof old === "object" && old !== null ? (old as Json) : {}, rest, value);
  return Object.keys(inner).length ? { ...config, [key]: inner } : others;
}

/** Sets one, or with null takes back what was set. Throws what is wrong with it; returns what the user should know besides, or "". */
export function saveSetting(paths: MandrillPaths, scope: Scope, path: string, value: Value | null): string {
  if (!wordedPaths().includes(path)) throw new Error(`There is no setting ${path}.`);
  const kind = kindOf(path, leafAt(path)!);
  if (scope === "project" && isUserOnly(path)) throw new Error(`${path.startsWith("network.") ? "How this computer reaches the internet" : path === "work.shell.guide" ? "What agents may do in your own words" : path === "theme" ? "The theme" : "The status line"} is set for you, never by a project.`);
  if (scope === "project" && paths.plain) throw new Error("This folder is no project; set it for yourself.");
  if (path === "theme" && value !== null && !allThemes().some((t) => t.id === value)) throw new Error(`There is no theme ${String(value)}; there are ${allThemes().map((t) => t.id).join(", ")}.`);
  if (path === "network.caFile" && value !== null) readCertificates(String(value));
  updateConfigFile(scope === "user" ? userConfigFile() : paths.config, (c) => put(c, path.split("."), value));
  if (value === null) return "";
  const now = settingViews(paths).find((s) => s.path === path)!;
  if (isDeepStrictEqual(now.value, value) || (kind === "list" && Array.isArray(value) && Array.isArray(now.value) && value.every((v) => (now.value as string[]).includes(v)))) return "";
  if (now.from === "picked") return `Saved, but in this project ${path === "model" || path === "effort" ? `/${path}` : "/permissions"} picked something else, which counts.`;
  return scope === "user" ? "Saved for your other projects; this one has a value of its own." : "Saved, but your own setting for every project counts: a project cannot loosen it or set it back to the usual value.";
}

export const showValue = (v: Value | null): string => (v === null ? "" : Array.isArray(v) ? v.join(" · ") : v === true ? "yes" : v === false ? "no" : String(v));
