import { z } from "zod";
import type { EFFORT_LEVELS } from "../core/config.js";
import type { WriteGuard } from "../work/contract.js";
import type { CommandGateResult } from "../work/gates.js";
import { mandrillServer, runQuery, tool } from "./sdk.js";
import { AgentError } from "./errors.js";
import { enforcePolicy } from "./policy.js";
import { recallTool, type Recall } from "./recall.js";
import { skillTool } from "./skill.js";
import type { Skill } from "../skills/store.js";

/**
 * Shared runtime for the agents that change code: Capuchin (work) and Macaque
 * (repair). Each run is a fresh, single-use session. Reading is free; every
 * Edit/Write goes through the node's WriteGuard, so the `writes` contract is
 * enforced by code (src/agents/policy.ts), not by the prompt. Reads are limited
 * to the repository, secret-looking files excluded. Commands go through
 * src/work/shell.ts, which asks the user about any it does not know.
 */

export type WorkerRole = "capuchin" | "macaque";

export interface WorkerRequest {
  role: WorkerRole;
  /** The crew agent doing this work, when Mandrill assigned one. */
  as?: string;
  cwd: string;
  systemPrompt: string;
  prompt: string;
  guard: WriteGuard;
  model: string;
  effort: (typeof EFFORT_LEVELS)[number];
  maxTurns: number;
  /** Range-read limits for large files (defaults in policy.ts). */
  largeFileBytes?: number;
  maxRangeLines?: number;
  /** The run_gates tool; absent = the agent cannot run gates. */
  gateRuns?: GateRuns;
  /** The bash tool; absent = no shell. */
  shell?: Shell;
  /** The recall tool; absent = no project memory. */
  recall?: Recall;
  /** Skills it may look into. */
  skills?: Skill[];
  /** The summary is an answer to the user rather than a note on a change. */
  answers?: boolean;
  signal?: AbortSignal;
}

export interface GateRuns {
  /** The node's command gates, run in order. The agent never chooses a command. */
  commands: string[];
  /** Runs allowed per agent session. */
  limit: number;
  run: (command: string) => Promise<CommandGateResult>;
}

/** Runs a command if it may, and says what came of it. */
export type Shell = (command: string, opts: { why?: string; timeoutMs?: number }) => Promise<{ text: string; isError: boolean }>;

/** What run_gates does: the gates in order up to the first failure, at most `limit` times. */
export function gateRunHandler(g: GateRuns): () => Promise<{ text: string; isError: boolean }> {
  let used = 0;
  return async () => {
    if (used >= g.limit) return { text: `No gate runs left (${g.limit} per session). Finish; Mandrill runs the gates after you.`, isError: true };
    used++;
    const parts: string[] = [];
    for (const command of g.commands) {
      const r = await g.run(command);
      if (r.passed) {
        parts.push(`$ ${command}\npassed`);
        continue;
      }
      parts.push(`$ ${command}\n${r.timedOut ? "timed out" : `exited with ${r.exitCode}`}. Output (tail):\n${r.outputTail}`);
      break;
    }
    return { text: `${parts.join("\n\n")}\n\n(${g.limit - used} run(s) left)`, isError: false };
  };
}

export const WorkerOutputSchema = z.object({
  summary: z.string().describe("What you changed and why, in a few sentences"),
  filesChanged: z.array(z.string()).describe("Repository-relative paths you created or modified"),
  notes: z.string().nullable().describe("Anything left undone, assumptions made, or risks, such as a file no gate looks at; null if none. Not that you could not run the gates: Mandrill runs them"),
});
export type WorkerOutput = z.infer<typeof WorkerOutputSchema>;

export interface WorkerRun {
  output: WorkerOutput;
  /** Write attempts the contract refused. */
  denied: string[];
  costUsd: number;
  turns: number;
  durationMs: number;
}

export type WorkerRunner = (req: WorkerRequest) => Promise<WorkerRun>;

export const READ_TOOLS = ["Read", "Grep", "Glob"];
export const WRITE_TOOLS = ["Edit", "Write"];

const AnswerSchema = WorkerOutputSchema.extend({
  summary: z.string().describe("Your answer to the user, in Markdown: all they will see. Everything the skill says to present, or what you did, or the question that has to be answered first"),
});

function workerJsonSchema(answers = false): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(answers ? AnswerSchema : WorkerOutputSchema) as Record<string, unknown>;
  return schema;
}

export const runWorker: WorkerRunner = async (req) => {
  const denied: string[] = [];
  const policy = enforcePolicy(
    req.guard,
    { allowWrites: true, largeFileBytes: req.largeFileBytes, maxRangeLines: req.maxRangeLines, gateTool: !!req.gateRuns, shellTool: !!req.shell, recallTool: !!req.recall, skillTool: !!req.skills?.length },
    denied,
  );
  const handler = req.gateRuns && gateRunHandler(req.gateRuns);
  const shell = req.shell;
  const tools = [
    ...(shell
      ? [
          tool(
            "bash",
            "Runs a shell command in the repository root and returns the end of its output. Each call starts anew: no directory or variable carries over, and there is no input to type into.",
            {
              command: z.string().describe("The command"),
              description: z.string().optional().describe("What it is for, in a few words; the user reads this when asked to allow it"),
              timeout: z.number().int().positive().optional().describe("Milliseconds after which it is stopped"),
            },
            async ({ command, description, timeout }) => {
              const r = await shell(command, { why: description, timeoutMs: timeout });
              return { content: [{ type: "text" as const, text: r.text }], isError: r.isError };
            },
          ),
        ]
      : []),
    ...(handler
      ? [
          tool("run_gates", "Runs this task's gate commands in order, up to the first failure, and returns their output. Limited runs per session.", {}, async () => {
            const r = await handler();
            return { content: [{ type: "text", text: r.text }], isError: r.isError };
          }),
        ]
      : []),
    ...(req.recall ? [recallTool(req.recall)] : []),
    ...(req.skills?.length ? [skillTool(req.skills)] : []),
  ];
  const mcpServers = tools.length ? mandrillServer(tools) : undefined;
  const name = req.as ?? (req.role === "capuchin" ? "Capuchin" : "Macaque");

  const result = await runQuery(
    req.role,
    req.prompt,
    {
      cwd: req.cwd,
      model: req.model,
      effort: req.effort,
      maxTurns: req.maxTurns,
      systemPrompt: req.systemPrompt,
      tools: [...READ_TOOLS, ...WRITE_TOOLS],
      ...(mcpServers ? { mcpServers } : {}),
      // The policy runs as a PreToolUse hook on every call, and answers permission checks.
      permissionMode: "default",
      hooks: policy.hooks,
      canUseTool: policy.canUseTool,
      settingSources: [],
      outputFormat: { type: "json_schema", schema: workerJsonSchema(req.answers) },
    },
    req.signal,
    req.as,
  );
  const parsed = WorkerOutputSchema.safeParse(result.structured_output);
  if (!parsed.success) throw new AgentError(`${name} returned output that does not match the schema: ${parsed.error.message}`);
  return { output: parsed.data, denied, costUsd: result.total_cost_usd, turns: result.num_turns, durationMs: result.duration_ms };
};
