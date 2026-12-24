import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gibbon, type ExploreRunner } from "../src/agents/gibbon.js";
import { mandrill, mandrillRescue, type RescueRunner, type StaffRunner } from "../src/agents/mandrill.js";
import { howler, type ReviewRunner } from "../src/agents/howler.js";
import { runQuery } from "../src/agents/sdk.js";
import { silverback, type PlanRunner } from "../src/agents/silverback.js";
import { tarsier, type SummarizeRunner } from "../src/agents/tarsier.js";
import { runWorker, type WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { initProject } from "../src/core/init.js";
import { mandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import { runPlan } from "../src/graph/plan.js";
import { runIndex } from "../src/index/indexer.js";
import { summarize } from "../src/graph/troop.js";
import { withCtx } from "../src/obs/ledger.js";
import { runCommandGate, type CommandRunner } from "../src/work/gates.js";
import { runWork } from "../src/work/run.js";
import type { BenchSystem } from "./harness.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

export interface MandrillAgents {
  planner: PlanRunner;
  worker: WorkerRunner;
  reviewer: ReviewRunner;
  explorer: ExploreRunner;
  command: CommandRunner;
  /** Mandrill's staffing; `--config '{"crew":{"enabled":false}}'` measures without it. */
  staffer?: StaffRunner;
  rescuer?: RescueRunner;
  /** Only used with `index: true`. */
  summarizer?: SummarizeRunner;
}

const realAgents: MandrillAgents = { planner: silverback, worker: runWorker, reviewer: howler, explorer: gibbon, command: runCommandGate, staffer: mandrill, rescuer: mandrillRescue, summarizer: tarsier };

export interface MandrillSystemOptions {
  /** Merged over the bench's config (model, the task's gates), e.g. {"review": {"model": "…"}}. */
  config?: Record<string, unknown>;
  /** Index the repository with Tarsier before planning, as `mandrill index` would. */
  index?: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` wins: nested objects merge, everything else (arrays included) replaces. */
export function mergeConfig(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObject(v) && isObject(out[k]) ? mergeConfig(out[k], v) : v;
  return out;
}

/**
 * Mandrill as a user would run it: `mandrill init`, then `plan` and `run`, with
 * the task's gates as the project's default gates. The plan branch is checked
 * out at the end so the hidden tests judge it.
 */
export function mandrillSystem(agents: MandrillAgents = realAgents, opts: MandrillSystemOptions = {}): BenchSystem {
  return {
    name: "mandrill",
    description:
      "Mandrill plan + run: Silverback plans a graph, Mandrill writes an agent for each work node, Troop schedules it deterministically, the agents work each node in its own worktree under a writes contract, gates (the task's commands, then Howler) check it, Macaque repairs; no agent has a shell.",
    async run({ task, dir, model, signal, log }) {
      const paths = mandrillPaths(dir);
      initProject(paths);
      const config = ConfigSchema.parse(
        mergeConfig({ model, work: { gates: task.gates }, run: { shareDirs: task.replay?.shareDirs ?? [] } }, opts.config ?? {}),
      );
      writeFileSync(paths.config, JSON.stringify(config, null, 2) + "\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "mandrill init");

      let indexed = "";
      if (opts.index) {
        const summarizer = agents.summarizer;
        if (!summarizer) throw new Error("index: true needs a summarizer");
        const r = await withCtx({ command: "index" }, () => runIndex(paths, config, summarizer, { cancelSignal: signal }));
        indexed = `indexed ${r.summarized.length} file(s)${r.failed.length ? `, ${r.failed.length} failed` : ""}; `;
        log(indexed);
      }

      if (task.mode === "do") {
        const { record } = await withCtx({ command: "do" }, () =>
          runWork(paths, config, { worker: agents.worker, reviewer: agents.reviewer, command: agents.command }, { goal: task.goal, writes: task.writes, signal, onEvent: log }),
        );
        return { notes: `${indexed}do ${record.status}, ${record.attempts.length} attempt(s)` };
      }

      const graph = await withCtx({ command: "plan" }, () => runPlan(paths, config, agents.planner, { goal: task.goal, staffer: agents.staffer, signal, onEvent: log }));
      log(`plan ${graph.id}: ${graph.nodes.length} node(s)`);
      const { state, branch, graph: final } = await withCtx({ command: "run" }, () =>
        runGraph(paths, config, graph, { worker: agents.worker, reviewer: agents.reviewer, explorer: agents.explorer, staffer: agents.staffer, rescuer: agents.rescuer, command: agents.command }, { signal, onEvent: log }),
      );
      git(dir, "checkout", "-q", branch);
      const sum = summarize(state);
      const review = state.finalReview ? `, final review ${state.finalReview.passed ? "passed" : "failed"}` : "";
      return { notes: `${indexed}${sum.passed}/${final.nodes.length} nodes passed${review}` };
    },
  };
}

export const TEAM_LEAD_PROMPT = `You are the lead of a software team working in the repository in your working directory. Your team: a planner, a developer and a reviewer, available as subagents through the Agent tool.

Run the team the usual way:
1. Ask the planner to study the code and write a step-by-step plan for the task.
2. Give the plan to the developer to implement, including tests.
3. Ask the reviewer to review the changes and run the project's checks.
4. Send the reviewer's feedback back to the developer, and repeat until the reviewer approves and every check passes.

Coordinate and decide; you may read files and run commands yourself to verify. Finish only when the task is done and the checks pass, then summarize what the team did.`;

/**
 * The comparison point: a conversational, role-based agent team in the style
 * most agent-team tools use. An LLM lead delegates to role subagents that all
 * share the working tree and a shell; there is no deterministic scheduler,
 * contract or gate, only the team's own judgement.
 */
export function teamSystem(): BenchSystem {
  const all = ["Read", "Grep", "Glob", "Edit", "Write", "Bash"];
  return {
    name: "team",
    description:
      "Role-based team (baseline): an LLM lead delegates to planner, developer and reviewer subagents through the Agent tool; everyone shares the working tree and has shell access; the team decides itself when it is done.",
    async run({ task, dir, model, signal }) {
      const prompt = [
        "<task>",
        task.goal,
        "</task>",
        "",
        `Project checks that must pass: ${task.gates.join("; ")}`,
        "Leave the finished work in the working tree.",
      ].join("\n");
      const result = await runQuery(
        "team",
        prompt,
        {
          cwd: dir,
          model,
          effort: "high",
          maxTurns: 200,
          systemPrompt: TEAM_LEAD_PROMPT,
          tools: ["Agent", ...all],
          allowedTools: ["Agent", ...all],
          permissionMode: "dontAsk",
          settingSources: [],
          agents: {
            planner: {
              description: "Studies the code and writes an implementation plan.",
              prompt: "You are the team's planner. Read the relevant code and return a concrete, step-by-step implementation plan. Do not change files.",
              tools: ["Read", "Grep", "Glob"],
              model,
            },
            developer: {
              description: "Implements plans and review feedback, with tests.",
              prompt: "You are the team's developer. Implement what you are given, completely, with tests, following the code's conventions. Run the project's checks before you report back.",
              tools: all,
              model,
            },
            reviewer: {
              description: "Reviews changes and runs the project's checks.",
              prompt: "You are the team's reviewer. Review the uncommitted changes (git diff) for correctness and missing tests, run the project's checks, and either approve or list concrete problems to fix. Do not change files.",
              tools: ["Read", "Grep", "Glob", "Bash"],
              model,
            },
          },
        },
        signal,
      );
      return { notes: `${result.num_turns} lead turns` };
    },
  };
}
