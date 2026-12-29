import { asking } from "../agents/working.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { LookRunner } from "../agents/vervet.js";
import type { MandrillConfig } from "../core/config.js";
import type { ShellMode } from "../core/permissions.js";
import { decide, plainKinds, type Policy, type Ruling } from "../core/topics.js";
import { sameAs } from "./looks.js";
import { segmentsOf, type Permissions, type Verdict } from "./shell.js";

/**
 * Whether an agent's command runs. First the rules (judgeCommand); what they leave open Vervet sorts into topics in auto
 * mode, and the user's settings say what becomes of those (src/core/topics.ts). Anything unclear or failed on the way ends
 * with the user, or with a no.
 */

export interface PermitOptions {
  root: string;
  agent: string;
  command: string;
  why?: string;
  task: string;
  mode: ShellMode;
  model: string;
  /** The config's level, topics and guide; what the user set for this project (permissions) goes over them. */
  shell?: Partial<Pick<MandrillConfig["work"]["shell"], "level" | "topics" | "guide">>;
  permissions?: Permissions;
  look?: LookRunner;
  signal?: AbortSignal;
  onEvent?: (event: string) => void;
}

/** What the project says of its scripts and packages; what "npm run x" does, and whether a package is a new one, stands only there. */
function packageFacts(root: string, command: string): { scripts?: string; declared?: string } {
  if (!/\b(?:npm|npx|pnpm|yarn|bun)\b/.test(command)) return {};
  try {
    const p = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<string, object | undefined>;
    const declared = ["dependencies", "devDependencies", "optionalDependencies"].flatMap((k) => Object.keys(p[k] ?? {}));
    return { ...(p.scripts ? { scripts: JSON.stringify(p.scripts).slice(0, 6000) } : {}), ...(declared.length ? { declared: declared.join(" ").slice(0, 6000) } : {}) };
  } catch {
    return {};
  }
}

/** Null when it may run, else why not, in words for the agent. */
export async function mayRun(judge: () => Verdict, o: PermitOptions): Promise<string | null> {
  const verdict = judge();
  if (verdict.kind === "allow") return null;
  if (verdict.kind === "refuse") return verdict.reason;
  return asking(o.command, () => ask(judge, verdict, o));
}

/** Read anew each time: an answer to the command before may have changed it. */
function policyNow(o: PermitOptions): Policy {
  const own = o.permissions?.own();
  return { level: own?.level ?? o.shell?.level ?? "balanced", topics: { ...o.shell?.topics, ...own?.topics }, guide: [...(o.shell?.guide ?? []), ...(own?.guide ?? [])] };
}

async function ask(judge: () => Verdict, verdict: Extract<Verdict, { kind: "ask" }>, o: PermitOptions): Promise<string | null> {
  let worry: string | undefined;
  let topic: Ruling["topic"] = null;
  let settled = () => judge().kind === "allow";
  let keep = (_answer: "yes" | "no") => {};
  if (o.mode === "auto" && o.look && !verdict.always) {
    const first = o.command.split("\n")[0]!.slice(0, 120);
    try {
      const facts = packageFacts(o.root, o.command);
      const known = plainKinds(o.command, segmentsOf(o.command)?.map((s) => s.words) ?? null);
      const policy = policyNow(o);
      const looks = o.permissions?.looks;
      const key = sameAs(o.command, facts, policy.guide);
      const task = sameAs(o.task);
      const before = looks?.before(key);
      const again = before && (before.task === task || !decide(before.look, known, policy).byTask) ? before.look : undefined;
      const look = again ?? (await o.look({ cwd: o.root, command: o.command, why: o.why, task: o.task, ...facts, guide: policy.guide, refused: looks?.refused() ?? [], model: o.model, signal: o.signal }));
      const ruling = decide(look, known, policy);
      const { decision, label } = ruling;
      const note = (answer?: "yes" | "no") => looks?.keep({ key, task, command: o.command, look, decision, label, ...(answer ? { answer } : {}) });
      if (decision !== "allow" || !again) o.onEvent?.(`Vervet ${{ allow: "lets it run", ask: "leaves it to you", deny: "refuses it" }[decision]}: ${first} (${label}: ${look.reason})`);
      if (decision === "allow") {
        if (!again) note();
        return null;
      }
      if (decision === "deny") {
        note();
        return `${label}: ${look.reason}. This is not done here. Do not try it another way; go on without it, or say in your answer that it is needed.`;
      }
      worry = `${label}: ${look.reason}`;
      topic = ruling.topic;
      keep = note;
      settled = () => judge().kind === "allow" || decide(look, known, policyNow(o)).decision === "allow";
    } catch (err) {
      o.signal?.throwIfAborted();
      o.onEvent?.(`Vervet could not look at ${first}: ${(err as Error).message}`);
    }
  }
  if (!o.permissions?.asks) return `it needs the user's permission${worry ? ` (${worry})` : ""}, and nobody can be asked now. Go on without it.`;
  const why = [worry, o.why].filter(Boolean).join(" · ") || undefined;
  // Only the rules and topics may settle it while it waits; asking Vervet again would change nothing.
  const answer = await o.permissions.request({ agent: o.agent, command: o.command, why, rules: verdict.rules, ...(topic ? { topic } : {}) }, settled, o.signal);
  keep(answer.allow ? "yes" : "no");
  if (answer.allow) return null;
  return answer.note ? `the user said no: ${answer.note}` : "the user said no. Go on without it.";
}
