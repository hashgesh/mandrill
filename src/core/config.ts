import { Routing } from "./routing.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SEVERITIES } from "../review/findings.js";
import { sessionsDir, userConfigFile } from "./paths.js";
import { USUAL_THEME } from "./theme.js";
import { readPermissions, SHELL_MODES, type ShellMode } from "./permissions.js";
import { DECISIONS, GUIDE_LINE, LEVELS, tightened, TOPICS, type Level, type Policy, type Topic } from "./topics.js";
import { configureNetwork, modelNow, NetworkSchema, networkProblems, offlineProblems, settleNetwork } from "./network.js";
import { configureProviders, modelProblems, providerProblems, ProvidersSchema } from "./providers.js";

export const DEFAULT_INDEX_EXCLUDE = [
  ".mandrill/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/*.min.*",
  "**/*.map",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/*.lock",
];

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];
export const EFFORTS = ["auto", ...EFFORT_LEVELS] as const;

export const ConfigSchema = z.object({
  routing: Routing.optional(),
  /** Model used by agents unless an agent overrides it: a Claude model, or "<provider>/<model id>" (src/core/providers.ts). */
  model: z.string().default("claude-opus-5-5"),
  /** How much agents think, set with /effort. auto: as each kind of work needs (effortOf). */
  effort: z.enum(EFFORTS).default("auto"),
  /** Model providers beside the built-in ones, and prices. */
  providers: ProvidersSchema.default({}),
  /** The colours of the TUI and the desktop app: one of ours or a file of the user's (theme-store.ts); the user's own config only. */
  theme: z.string().default(USUAL_THEME),
  /** Certificates, proxy, and work without the internet; the user's own config only. */
  network: NetworkSchema.prefault({}),
  /** The line under the input; the user's own config only, as it is a command that runs by itself. */
  statusLine: z
    .object({
      enabled: z.boolean().default(true),
      /** Prints it, from the JSON that Claude Code gives its status line's command. Without one Mandrill prints its own. */
      command: z.string().optional(),
      /** Columns left free on both sides. */
      padding: z.number().int().min(0).max(20).default(0),
      /** Seconds after which it is printed again although nothing happened; 0 = not. */
      refreshInterval: z.number().int().min(0).max(3600).default(0),
    })
    .prefault({}),
  /** Bonobo, who answers `mandrill ask`, or says which command a request is for. */
  /** Mandrill, whom the user talks with. */
  chat: z
    .object({
      model: z.string().optional(),
      /** Says where things stand to a user who comes back after a while. */
      recap: z.boolean().default(true),
    })
    .prefault({}),
  ask: z
    .object({
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(30),
      /** Size cap for the repository map it gets; smaller than the planner's, since it goes with every message. */
      mapBytes: z.number().int().positive().default(20_000),
    })
    .prefault({}),
  review: z
    .object({
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(30),
      /** Findings at or above this severity fail the gate. */
      failOn: z.enum(SEVERITIES).default("major"),
      /** Diffs larger than this are refused instead of being truncated. */
      maxDiffBytes: z.number().int().positive().default(400_000),
      /** Give Howler a repository map built from Tarsier's index, when one exists. */
      useIndex: z.boolean().default(true),
      /** Size cap for that map; files nearest the change are kept first. */
      indexMapBytes: z.number().int().positive().default(40_000),
    })
    .prefault({}),
  index: z
    .object({
      model: z.string().optional(),
      /**
       * Globs (repository-relative) never sent to the model. Setting this replaces these
       * defaults; secret-looking files (SECRET_EXCLUDE in src/index/files.ts) are always excluded.
       */
      exclude: z.array(z.string()).default(DEFAULT_INDEX_EXCLUDE),
      /** Larger files are skipped, not truncated. */
      maxFileBytes: z.number().int().positive().default(100_000),
      /** Files are packed into batches of about this many bytes per agent call. */
      batchBytes: z.number().int().positive().default(60_000),
      /** Batches summarized in parallel. */
      concurrency: z.number().int().positive().max(16).default(4),
    })
    .prefault({}),
  work: z
    .object({
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(80),
      /** Macaque attempts after the first failed gate run. */
      maxRepairs: z.number().int().min(0).max(10).default(2),
      /** Default writes contract for `mandrill do` (globs). */
      writes: z.array(z.string()).min(1).default(["**"]),
      /** Shell commands that must exit 0, e.g. ["npm test"]. Run in order, before the review gate. */
      gates: z.array(z.string()).default([]),
      /**
       * Commands run on the files an agent changed, before the gates, e.g. ["npx prettier --write --ignore-unknown {files}"].
       * {files} is required: a formatter let loose on the repository would change files outside the writes contract.
       */
      format: z.array(z.string().includes("{files}", { error: "a format command must contain {files}" })).default([]),
      gateTimeoutSec: z.number().int().positive().default(900),
      /** Times Capuchin and Macaque may run the command gates themselves (run_gates tool), per agent session; 0 = no tool. */
      agentGateRuns: z.number().int().min(0).max(10).default(0),
      /**
       * The shell Capuchin and Macaque have (src/work/shell.ts). The node's gates and plain reads always run; "ask" asks
       * the user about any other command, "auto" has Vervet look at it first and asks about what it is not sure of,
       * "allow" runs them all, "off" gives no shell. Deny goes before ask, and ask before allow. Rules: "npm test", or "npm test *"
       * for any arguments. What the user allows for good is kept outside the repository.
       */
      shell: z
        .object({
          mode: z.enum(SHELL_MODES).default("ask"),
          /** Vervet's model in auto mode. */
          model: z.string().optional(),
          allow: z.array(z.string().trim().min(1)).default([]),
          ask: z.array(z.string().trim().min(1)).default([]),
          deny: z.array(z.string().trim().min(1)).default([]),
          /** In auto mode: how much runs unasked (src/core/topics.ts), a topic set by itself, and the user's own words on some. */
          level: z.enum(LEVELS).default("balanced"),
          topics: z.object(Object.fromEntries(TOPICS.map((t) => [t, z.enum(["usual", ...DECISIONS]).default("usual")])) as Record<Topic, z.ZodDefault<z.ZodEnum<{ usual: "usual"; deny: "deny"; ask: "ask"; vervet: "vervet"; allow: "allow" }>>>).prefault({}),
          guide: z.array(z.string().trim().regex(GUIDE_LINE, { error: `each line starts with what it is about, e.g. "services: docker compose up is fine" (${TOPICS.join(", ")})` })).default([]),
          /** Longest a command may take; an agent may ask for less. */
          timeoutSec: z.number().int().positive().default(300),
        })
        .prefault({}),
      /** Run Howler as the last gate. */
      review: z.boolean().default(true),
      /** Files larger than this (bytes) are read in ranges of at most maxRangeLines lines. */
      largeFileBytes: z.number().int().positive().default(32_000),
      maxRangeLines: z.number().int().positive().default(400),
      /** Bytes of a plan node's `reads` files put into the worker's prompt up front (src/work/context.ts); 0 = none. */
      contextBytes: z.number().int().min(0).default(0),
    })
    .prefault({}),
  plan: z
    .object({
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(40),
      maxNodes: z.number().int().positive().max(50).default(8),
      /** Size cap for the repository map Silverback gets. */
      mapBytes: z.number().int().positive().default(60_000),
      /** Orangutan + Baboon review rounds before a plan is offered; 0 offers it unreviewed. */
      reviewRounds: z.number().int().min(0).max(5).default(3),
    })
    .prefault({}),
  /** Mandrill's staffing: a specialist agent for each work node of a plan. */
  crew: z
    .object({
      /** false = Capuchin does every node, and a stuck one gets no other agent. */
      enabled: z.boolean().default(true),
      /** Mandrill's own model. */
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(30),
      /** Models Mandrill may give an agent instead of the work model; empty = none. */
      models: z.array(z.string()).default([]),
      /** Times a node whose repairs ran out is tried again with an agent Mandrill rethought; 0 = none. */
      rescues: z.number().int().min(0).max(3).default(1),
      /** Agents the project may keep for later plans; 0 = none. */
      maxKept: z.number().int().min(0).max(50).default(12),
    })
    .prefault({}),
  /** Chimp's project memory, .mandrill/memory/. */
  memory: z
    .object({
      /** false = nothing is remembered, and agents are not given what was. */
      enabled: z.boolean().default(true),
      model: z.string().optional(),
      /** Upper bound on the memory put into one prompt or returned by one recall. */
      maxChars: z.number().int().positive().default(16_000),
      /** Turns Chimp may take to read the repository in mandrill describe. */
      describeTurns: z.number().int().positive().default(40),
    })
    .prefault({}),
  /** SKILL.md files agents may look into and the user may run (src/skills/). */
  skills: z
    .object({
      enabled: z.boolean().default(true),
      /** Skills not to use: "plugin:name", a name, or a whole plugin. */
      off: z.array(z.string()).default([]),
    })
    .prefault({}),
  explore: z
    .object({
      model: z.string().optional(),
      maxTurns: z.number().int().positive().default(40),
      /** Nodes one explore node may add. */
      maxNewNodes: z.number().int().positive().max(20).default(6),
      /** Upper bound on the plan's size, however it grows. */
      maxTotalNodes: z.number().int().positive().max(100).default(20),
      /** Nesting of explore nodes: 2 lets a planned explore node add one more level of explore nodes. */
      maxDepth: z.number().int().min(1).max(4).default(2),
    })
    .prefault({}),
  run: z
    .object({
      /** Nodes run at the same time (each in its own git worktree). */
      concurrency: z.number().int().positive().max(8).default(2),
      /** Commands run once in each node's fresh worktree before the agent starts, e.g. ["npm ci"]. */
      setup: z.array(z.string()).default([]),
      /** Directories symlinked from the main checkout into each worktree instead of set up again, e.g. ["node_modules"]. */
      shareDirs: z.array(z.string()).default([]),
      /** Leave a failed node's worktree in place for inspection (it is replaced on the next run). */
      keepFailedWorktrees: z.boolean().default(true),
      /** After every node passes, review the whole plan branch against the original goal. */
      finalReview: z.boolean().default(true),
      /** When that review fails: repair nodes added to fix its findings, each followed by the review again; 0 = none. */
      finalRepairs: z.number().int().min(0).max(3).default(1),
    })
    .prefault({}),
});

export type MandrillConfig = z.infer<typeof ConfigSchema>;

/** Cross-field rules that the per-field schema cannot express. */
function crossFieldProblems(c: MandrillConfig): string[] {
  const problems = [...providerProblems(c.providers), ...networkProblems(c.network)];
  if (c.explore.maxTotalNodes < c.plan.maxNodes) {
    problems.push(
      `explore.maxTotalNodes (${c.explore.maxTotalNodes}) is below plan.maxNodes (${c.plan.maxNodes}); a full-size plan could then never be expanded.`,
    );
  }
  return problems;
}

/**
 * How much an agent thinks. Small jobs, such as notes and summaries of files, never take more than "low". On auto
 * the rest takes `own`, what Mandrill chose for an agent it wrote, or else "high"; a level the user set goes before both.
 */
export const effortOf = (c: MandrillConfig, work: "main" | "small" = "main", own?: Effort): Effort =>
  work === "small" ? "low" : c.effort !== "auto" ? c.effort : (own ?? "high");

export class ConfigError extends Error {}

/** Set by the TUI's /model: replaces the default model for this process; per-agent models in the config still win. */
export const MODEL_ENV = "MANDRILL_MODEL";

export type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` on `base`, setting by setting; a list is one setting. */
function layered(base: Json, over: Json): Json {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObject(v) && isObject(out[k]) ? layered(out[k], v) : v;
  return out;
}

/**
 * What a file sets beyond Mandrill's defaults. mandrill init used to write every default into the project's file, and
 * those nobody chose: they must not stand over what the user set for all projects.
 */
function chosen(file: Json, defaults: Json): Json {
  return Object.fromEntries(
    Object.entries(file).flatMap(([k, v]): [string, unknown][] => {
      const d = defaults[k];
      if (isObject(v) && isObject(d)) return [[k, chosen(v, d)]];
      return isDeepStrictEqual(v, d) ? [] : [[k, v]];
    }),
  );
}

/** The project's settings on the user's. The project may be someone else's, so it loosens nothing the user made strict. */
/**
 * Never taken from a project: who picks the certificates and the proxy can read what is sent, and the status line's
 * command runs without anyone being asked. How the screens look is the user's own taste.
 */
export const USER_ONLY = ["network", "statusLine", "theme"];

function together(user: Json, project: Json): Json {
  const all = layered(user, chosen(project, ConfigSchema.parse({})));
  for (const k of USER_ONLY) {
    if (user[k] === undefined) delete all[k];
    else all[k] = user[k];
  }
  // A provider of the user's keeps its address: its key goes there.
  if (isObject(all.providers) && isObject(user.providers)) all.providers = { ...all.providers, ...user.providers };
  const shell = (c: Json): Json => (isObject(c.work) && isObject(c.work.shell) ? c.work.shell : {});
  const [mine, theirs] = [shell(user), shell(all)];
  for (const k of ["ask", "deny"]) if (Array.isArray(mine[k])) theirs[k] = [...new Set([...mine[k], ...(Array.isArray(theirs[k]) ? theirs[k] : [])])];
  // What agents may do unasked: a project may only make it less, and its words are not the user's.
  if (project.work !== undefined) {
    const asked = shell(project) as Partial<Pick<Policy, "level" | "topics">>;
    if (theirs.guide !== undefined) theirs.guide = mine.guide ?? [];
    if (asked.level || asked.topics) Object.assign(theirs, tightened({ level: (mine.level as Level) ?? "balanced", topics: (mine.topics as Policy["topics"]) ?? {} }, asked));
  }
  const strict = (m: unknown) => SHELL_MODES.indexOf(m as ShellMode);
  if (typeof mine.mode === "string" && strict(mine.mode) < strict(theirs.mode)) theirs.mode = mine.mode;
  return all;
}

/** What was picked with /model and /effort in this project; kept outside the repository, as it is this user's choice. */
function picked(root: string): { model?: string; effort?: MandrillConfig["effort"] } {
  try {
    const { model, effort } = JSON.parse(readFileSync(path.join(sessionsDir(root), "settings.json"), "utf8")) as { model?: unknown; effort?: unknown };
    const level = EFFORTS.find((e) => e === effort);
    return { ...(typeof model === "string" && model ? { model } : {}), ...(level ? { effort: level } : {}) };
  } catch {
    return {};
  }
}

/** Makes a model or an effort the user's own default, for the projects that choose none. */
export const saveUserDefault = (set: { model: string } | { effort: MandrillConfig["effort"] }): void => updateUserConfig((c) => ({ ...c, ...set }));

/** Changes a config file, which stays as it is when it cannot be read or the change would break it. */
export function updateConfigFile(file: string, change: (config: Json) => Json): void {
  const next = change(readConfig(file));
  const parsed = ConfigSchema.safeParse(next);
  if (!parsed.success) throw new ConfigError(z.prettifyError(parsed.error));
  const problems = crossFieldProblems(parsed.data);
  if (problems.length) throw new ConfigError(problems.join("\n"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
}

/** Changes the user's own config, which stays as it is when it cannot be read or the change would break it. */
export function updateUserConfig(change: (config: Json) => Json): void {
  updateConfigFile(userConfigFile(), change);
}

/** What each file sets, and the two together without what this process or project picked. */
export function configLayers(file: string): { user: Json; project: Json; together: MandrillConfig } {
  const user = readConfig(userConfigFile());
  const project = readConfig(file);
  return { user, project, together: ConfigSchema.parse(together(user, project)) };
}

/** The config sections whose agents each command may call. */
const AGENTS_OF = {
  ask: ["ask"],
  chat: ["chat"],
  describe: ["memory"],
  review: ["review"],
  index: ["index"],
  do: ["work", "review", "memory"],
  plan: ["plan", "crew"],
  run: ["work", "review", "crew", "explore", "memory"],
  skill: ["work"],
} as const;

/** Throws when a model this command may use cannot be reached, before any agent has run and cost something. */
export function checkModels(c: MandrillConfig, command: keyof typeof AGENTS_OF): void {
  const used = modelsFor(c, command);
  const problems = [...offlineProblems(used), ...modelProblems(used.map(modelNow))];
  if (problems.length) throw new ConfigError(problems.join("\n"));
}

/** checkModels, once it is known whether the internet is there; `say` hears when another model stands in. */
export async function readyModels(c: MandrillConfig, command: keyof typeof AGENTS_OF, say: (line: string) => void): Promise<void> {
  await settleNetwork(modelsFor(c, command), say);
  checkModels(c, command);
}

function modelsFor(c: MandrillConfig, command: keyof typeof AGENTS_OF): string[] {
  const used = AGENTS_OF[command].filter((s) => !((s === "crew" || s === "memory") && !c[s].enabled));
  return used.flatMap((s) => [c[s].model ?? c.model, ...(s === "crew" ? c.crew.models : []), ...((s === "work" || s === "chat") && c.work.shell.mode === "auto" ? [c.work.shell.model ?? c.model] : [])]);
}

/** One file's settings as written, checked by themselves so that an error names the file it is in. */
function readConfig(file: string): Json {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); // Windows editors may put a mark first
  } catch (err) {
    throw new ConfigError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`${file} is invalid:\n${z.prettifyError(parsed.error)}`);
  }
  refuseProblems(file, parsed.data);
  return raw as Json;
}

function refuseProblems(where: string, config: MandrillConfig): void {
  const problems = crossFieldProblems(config);
  if (problems.length) throw new ConfigError(`${where} is invalid:\n${problems.map((p) => `  ✖ ${p}`).join("\n")}`);
}

/**
 * The settings for a project, whose own file is `file`: Mandrill's defaults, under the user's config, under the
 * project's. The model is MANDRILL_MODEL, else the one picked with /model there, else what those say; the effort goes the same way. Every way into Mandrill reads
 * them here, so the CLI, the TUI and the desktop app agree.
 */
export function loadConfig(file: string): MandrillConfig {
  configureProviders({});
  const user = readConfig(userConfigFile());
  const project = readConfig(file);
  const config = ConfigSchema.parse(together(user, project));
  refuseProblems(`${file} together with ${userConfigFile()}`, config);
  configureProviders(config.providers);
  configureNetwork(config.network);
  const root = path.dirname(path.dirname(file));
  // What the user said of commands in this project; the allowed ones are read anew for each command (permissions()).
  const own = readPermissions(root);
  const { shell } = config.work;
  config.work.shell = { ...shell, mode: own.mode ?? shell.mode, ...(own.model ? { model: own.model } : {}), level: own.level ?? shell.level, topics: { ...shell.topics, ...own.topics }, ask: [...new Set([...shell.ask, ...own.ask])], deny: [...new Set([...shell.deny, ...own.deny])] };
  const model = process.env[MODEL_ENV];
  return { ...config, ...picked(root), ...(model ? { model } : {}) };
}
