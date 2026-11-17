import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gibbon, type ExploreRunner } from "../src/agents/gibbon.js";
import { howler, type ReviewRunner } from "../src/agents/howler.js";
import { runQuery } from "../src/agents/sdk.js";
import { silverback, type PlanRunner } from "../src/agents/silverback.js";
import { runWorker, type WorkerRunner } from "../src/agents/worker.js";
import { ConfigSchema } from "../src/core/config.js";
import { initProject } from "../src/core/init.js";
import { mandrillPaths } from "../src/core/paths.js";
import { runGraph } from "../src/graph/execute.js";
import { runPlan } from "../src/graph/plan.js";
import { summarize } from "../src/graph/troop.js";
import { withCtx } from "../src/obs/ledger.js";
import { runCommandGate, type CommandRunner } from "../src/work/gates.js";
import type { BenchSystem } from "./harness.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

export interface MandrillAgents {
  planner: PlanRunner;
  worker: WorkerRunner;
  reviewer: ReviewRunner;
  explorer: ExploreRunner;
  command: CommandRunner;
}

const realAgents: MandrillAgents = { planner: silverback, worker: runWorker, reviewer: howler, explorer: gibbon, command: runCommandGate };

/**
 * Mandrill as a user would run it: `mandrill init`, then `plan` and `run`, with
 * the task's gates as the project's default gates. The plan branch is checked
 * out at the end so the hidden tests judge it.
 */
export function mandrillSystem(agents: MandrillAgents = realAgents): BenchSystem {
  return {
    name: "mandrill",
    description:
      "Mandrill plan + run: Silverback plans a graph, Troop schedules it deterministically, Capuchin works each node in its own worktree under a writes contract, gates (the task's commands, then Howler) check it, Macaque repairs; no agent has a shell.",
    async run({ task, dir, model, signal, log }) {
      const paths = mandrillPaths(dir);
      initProject(paths);
      const config = ConfigSchema.parse({ model, work: { gates: task.gates } });
      writeFileSync(paths.config, JSON.stringify(config, null, 2) + "\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "mandrill init");

      const graph = await withCtx({ command: "plan" }, () => runPlan(paths, config, agents.planner, { goal: task.goal, signal, onEvent: log }));
      log(`plan ${graph.id}: ${graph.nodes.length} node(s)`);
      const { state, branch, graph: final } = await withCtx({ command: "run" }, () =>
        runGraph(paths, config, graph, { worker: agents.worker, reviewer: agents.reviewer, explorer: agents.explorer, command: agents.command }, { signal, onEvent: log }),
      );
      git(dir, "checkout", "-q", branch);
      const sum = summarize(state);
      return { notes: `${sum.passed}/${final.nodes.length} nodes passed` };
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
