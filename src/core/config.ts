import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { SEVERITIES } from "../review/findings.js";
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

export const ConfigSchema = z.object({
  /** Model used by agents unless an agent overrides it: a Claude model, or "<provider>/<model id>" (src/core/providers.ts). */
  model: z.string().default("claude-opus-5-5"),
  /** Model providers beside the built-in ones, and prices. */
  providers: ProvidersSchema.default({}),
  /** Bonobo, who reads what is typed in the TUI: answers questions, and says which command a request is for. */
  ask: z
    .object({
      model: z.string().optional(),
      effort: z.enum(EFFORT_LEVELS).default("low"),
      maxTurns: z.number().int().positive().default(30),
      /** Size cap for the repository map it gets; smaller than the planner's, since it goes with every message. */
      mapBytes: z.number().int().positive().default(20_000),
    })
    .prefault({}),
  review: z
    .object({
      model: z.string().optional(),
      effort: z.enum(EFFORT_LEVELS).default("high"),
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
      effort: z.enum(EFFORT_LEVELS).default("low"),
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
      effort: z.enum(EFFORT_LEVELS).default("high"),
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
       * the user about any other command, "allow" runs them all, "off" gives no shell. Rules: "npm test", or "npm test *"
       * for any arguments. What the user allows for good is kept outside the repository.
       */
      shell: z
        .object({
          mode: z.enum(["ask", "allow", "off"]).default("ask"),
          allow: z.array(z.string().trim().min(1)).default([]),
          deny: z.array(z.string().trim().min(1)).default([]),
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
      effort: z.enum(EFFORT_LEVELS).default("high"),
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
      effort: z.enum(EFFORT_LEVELS).default("high"),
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
      effort: z.enum(EFFORT_LEVELS).default("low"),
      /** Upper bound on the memory put into one prompt or returned by one recall. */
      maxChars: z.number().int().positive().default(16_000),
      /** Turns Chimp may take to read the repository in mandrill describe. */
      describeTurns: z.number().int().positive().default(40),
    })
    .prefault({}),
  explore: z
    .object({
      model: z.string().optional(),
      effort: z.enum(EFFORT_LEVELS).default("high"),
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
  const problems = providerProblems(c.providers);
  if (c.explore.maxTotalNodes < c.plan.maxNodes) {
    problems.push(
      `explore.maxTotalNodes (${c.explore.maxTotalNodes}) is below plan.maxNodes (${c.plan.maxNodes}); a full-size plan could then never be expanded.`,
    );
  }
  return problems;
}

export class ConfigError extends Error {}

/** Set by the TUI's /model: replaces the default model for this process; per-agent models in the config still win. */
export const MODEL_ENV = "MANDRILL_MODEL";
const withEnvModel = (c: MandrillConfig): MandrillConfig => (process.env[MODEL_ENV] ? { ...c, model: process.env[MODEL_ENV] } : c);

/** The config sections whose agents each command may call. */
const AGENTS_OF = {
  ask: ["ask"],
  describe: ["memory"],
  review: ["review"],
  index: ["index"],
  do: ["work", "review", "memory"],
  plan: ["plan", "crew"],
  run: ["work", "review", "crew", "explore", "memory"],
} as const;

/** Throws when a model this command may use cannot be reached, before any agent has run and cost something. */
export function checkModels(c: MandrillConfig, command: keyof typeof AGENTS_OF): void {
  const used = AGENTS_OF[command].filter((s) => !((s === "crew" || s === "memory") && !c[s].enabled));
  const problems = modelProblems(used.flatMap((s) => [c[s].model ?? c.model, ...(s === "crew" ? c.crew.models : [])]));
  if (problems.length) throw new ConfigError(problems.join("\n"));
}

export function loadConfig(file: string): MandrillConfig {
  configureProviders({});
  if (!existsSync(file)) return withEnvModel(ConfigSchema.parse({}));
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`${file} is invalid:\n${z.prettifyError(parsed.error)}`);
  }
  const problems = crossFieldProblems(parsed.data);
  if (problems.length) throw new ConfigError(`${file} is invalid:\n${problems.map((p) => `  ✖ ${p}`).join("\n")}`);
  configureProviders(parsed.data.providers);
  return withEnvModel(parsed.data);
}
