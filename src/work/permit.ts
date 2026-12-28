import { asking } from "../agents/working.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { LookRunner } from "../agents/vervet.js";
import type { ShellMode } from "../core/permissions.js";
import type { Permissions, Verdict } from "./shell.js";

/**
 * Whether an agent's command runs. First the rules (judgeCommand); what they leave open Vervet looks at in auto mode,
 * and the user is asked about the rest. Anything unclear or failed on the way ends with the user, or with a no.
 */

export interface PermitOptions {
  root: string;
  agent: string;
  command: string;
  why?: string;
  task: string;
  mode: ShellMode;
  model: string;
  permissions?: Permissions;
  look?: LookRunner;
  signal?: AbortSignal;
  onEvent?: (event: string) => void;
}

/** The scripts a package manager's command may run; what "npm run x" does stands only there. */
function scriptsFor(root: string, command: string): string | undefined {
  if (!/\b(?:npm|pnpm|yarn|bun)\b/.test(command)) return undefined;
  try {
    const { scripts } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: unknown };
    return scripts ? JSON.stringify(scripts).slice(0, 6000) : undefined;
  } catch {
    return undefined;
  }
}

/** Null when it may run, else why not, in words for the agent. */
export async function mayRun(judge: () => Verdict, o: PermitOptions): Promise<string | null> {
  const verdict = judge();
  if (verdict.kind === "allow") return null;
  if (verdict.kind === "refuse") return verdict.reason;
  return asking(o.command, () => ask(judge, verdict, o));
}

async function ask(judge: () => Verdict, verdict: Extract<Verdict, { kind: "ask" }>, o: PermitOptions): Promise<string | null> {
  let worry: string | undefined;
  if (o.mode === "auto" && o.look && !verdict.always) {
    const first = o.command.split("\n")[0]!.slice(0, 120);
    try {
      const { safe, reason } = await o.look({ cwd: o.root, command: o.command, why: o.why, task: o.task, scripts: scriptsFor(o.root, o.command), model: o.model, signal: o.signal });
      o.onEvent?.(`Vervet ${safe ? "lets it run" : "has a doubt"}: ${first} (${reason})`);
      if (safe) return null;
      worry = reason;
    } catch (err) {
      o.signal?.throwIfAborted();
      o.onEvent?.(`Vervet could not look at ${first}: ${(err as Error).message}`);
    }
  }
  if (!o.permissions?.asks) return `it needs the user's permission${worry ? ` (${worry})` : ""}, and nobody can be asked now. Go on without it.`;
  const why = [o.why, worry && `Vervet: ${worry}`].filter(Boolean).join(" · ") || undefined;
  // In auto mode only the rules may settle it while it waits; asking Vervet again would change nothing.
  const answer = await o.permissions.request({ agent: o.agent, command: o.command, why, rules: verdict.rules }, () => judge().kind === "allow", o.signal);
  if (answer.allow) return null;
  return answer.note ? `the user said no: ${answer.note}` : "the user said no. Go on without it.";
}
