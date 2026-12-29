import { AsyncLocalStorage } from "node:async_hooks";
import { currentCtx, type AgentName } from "../obs/ledger.js";
import type { Working } from "../tui/agents.js";

/**
 * Who is at work right now, and on what. Told by the code that starts and ends the work, never read from
 * what it prints: runQuery (sdk.ts) for every agent, `during` for the commands Mandrill runs itself.
 */

const JOB: Record<AgentName, string> = {
  bonobo: "answering",
  howler: "reviewing the change",
  tarsier: "summarizing files",
  chimp: "updating the project memory",
  mandrill: "staffing the plan",
  silverback: "planning",
  orangutan: "reviewing the plan",
  baboon: "reviewing the plan",
  gibbon: "exploring",
  capuchin: "making the change",
  macaque: "repairing",
  vervet: "checking a command",
  team: "leading the team",
};

const jobs = new AsyncLocalStorage<{ agent: AgentName; job: string }>();
/** Says what `agent` is called for within `fn`, where that is not its usual job. */
export const asJob = <T>(agent: AgentName, job: string, fn: () => T): T => jobs.run({ agent, job }, fn);

const now = new Set<Working>();
let sink: ((working: Working[]) => void) | null = null;
export function traceWorking(to: typeof sink): void {
  sink = to;
}
const tell = () => sink?.([...now].map((w) => ({ ...w })));

function begin(name: string | null, job: string) {
  const { nodeId } = currentCtx();
  const me: Working = { name, job, ...(nodeId ? { node: nodeId } : {}) };
  now.add(me);
  tell();
  return {
    /** What it does this moment; none = its job. */
    at(tool?: string) {
      if (tool === me.tool) return;
      me.tool = tool;
      tell();
    },
    /** The tool has answered. What it read or edited is still what it is about; a command that ended is not running. */
    answered() {
      if (me.tool?.startsWith("running ")) this.at();
    },
    end() {
      if (now.delete(me)) tell();
    },
  };
}
export type AtWork = ReturnType<typeof begin>;

export function beginAgent(agent: AgentName, name: string): AtWork {
  const given = jobs.getStore();
  return begin(name, given?.agent === agent ? given.job : JOB[agent]);
}

const current = new AsyncLocalStorage<AtWork>();
/** `fn` is this agent's work, its tools' too. */
export const working = <T>(work: AtWork, fn: () => T): T => current.run(work, fn);
/** The agent's command may not run yet: Vervet looks at it, or the user is asked. */
export async function asking<T>(command: string, fn: () => Promise<T>): Promise<T> {
  const work = current.getStore();
  work?.at(`asking to run ${command.split("\n")[0]}`);
  try {
    return await fn();
  } finally {
    work?.at(`running ${command.split("\n")[0]}`);
  }
}

/** Work no agent does, such as a gate. */
export async function during<T>(job: string, fn: () => Promise<T>): Promise<T> {
  const w = begin(null, job);
  try {
    return await fn();
  } finally {
    w.end();
  }
}

const VERB: Record<string, string> = { Read: "reading", Edit: "editing", Write: "writing", Grep: "searching for", Glob: "looking for", Bash: "running" };
const PLAIN: Record<string, string> = { run_gates: "running the checks", recall: "looking in the project memory", skill: "reading a skill" };

/** A tool call in words, from its line (toolLine): "Read src/a.ts" → "reading src/a.ts". */
export function toolWords(line: string): string {
  const [tool = "", ...rest] = line.split(" ");
  return rest.length && VERB[tool] ? `${VERB[tool]} ${rest.join(" ")}` : (PLAIN[tool] ?? `using ${tool}`);
}
