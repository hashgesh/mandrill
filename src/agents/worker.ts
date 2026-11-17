import { z } from "zod";
import type { EFFORT_LEVELS } from "../core/config.js";
import type { WriteGuard } from "../work/contract.js";
import { runQuery } from "./sdk.js";
import { AgentError } from "./errors.js";
import { enforcePolicy } from "./policy.js";

/**
 * Shared runtime for the agents that change code: Capuchin (work) and Macaque
 * (repair). Each run is a fresh, single-use session. Reading is free; every
 * Edit/Write goes through the node's WriteGuard, so the `writes` contract is
 * enforced by code (src/agents/policy.ts), not by the prompt. Reads are limited
 * to the repository, secret-looking files excluded. There is no shell: gates run tests.
 */

export type WorkerRole = "capuchin" | "macaque";

export interface WorkerRequest {
  role: WorkerRole;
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
  signal?: AbortSignal;
}

export const WorkerOutputSchema = z.object({
  summary: z.string().describe("What you changed and why, in a few sentences"),
  filesChanged: z.array(z.string()).describe("Repository-relative paths you created or modified"),
  notes: z.string().nullable().describe("Anything left undone, assumptions made, or risks; null if none"),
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

function workerJsonSchema(): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(WorkerOutputSchema) as Record<string, unknown>;
  return schema;
}

export const runWorker: WorkerRunner = async (req) => {
  const denied: string[] = [];
  const policy = enforcePolicy(req.guard, { allowWrites: true, largeFileBytes: req.largeFileBytes, maxRangeLines: req.maxRangeLines }, denied);
  const name = req.role === "capuchin" ? "Capuchin" : "Macaque";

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
      // The policy runs as a PreToolUse hook on every call, and answers permission checks.
      permissionMode: "default",
      hooks: policy.hooks,
      canUseTool: policy.canUseTool,
      settingSources: [],
      outputFormat: { type: "json_schema", schema: workerJsonSchema() },
    },
    req.signal,
  );
  const parsed = WorkerOutputSchema.safeParse(result.structured_output);
  if (!parsed.success) throw new AgentError(`${name} returned output that does not match the schema: ${parsed.error.message}`);
  return { output: parsed.data, denied, costUsd: result.total_cost_usd, turns: result.num_turns, durationMs: result.duration_ms };
};
