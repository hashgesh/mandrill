import type { Working } from "./agents.js";
import type { SessionEntry } from "./session.js";

/**
 * The conversation with verbose off, as Claude Code shows it: an agent's reads, searches and the like are one row that
 * stays where it is and changes as the work goes on ("Reading 3 files…", then "Read 3 files"), with what it is at under it.
 */

const CALL = /^\s*(\S+) › (Read|Grep|Glob|recall|run_gates|Bash|Edit|Write)(?: (.*))?$/;
/** "Howler is reviewing… (model)": who is at work shows above the input, and what came of it as a line of its own. */
const AT_WORK = /^\s*(?:\[[^\]]+\]\s*)?[\w-]+(?: and [\w-]+)* (?:is|are) .*…(?: \([^)]*\))?$/;
/** A plan's node starting, and how it ended. */
const START = /^\s*▶ (\S+)$/;
const END = /^\s*[✔✘■] (\S+): /;

type Call = { tool: string; on: string };
const some = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What one agent did, e.g. "Searched for 2 patterns, read 4 files, edited src/a.ts"; `now` = what it is at. */
function told(calls: Call[], now: boolean): string {
  const of = (...tools: string[]) => [...new Set(calls.filter((c) => tools.includes(c.tool)).map((c) => c.on))];
  // A single one is named once it is done; until then it stands under the row.
  const what = (on: string[], one: string) => (on.length === 1 && !now ? on[0]! : some(on.length, one));
  const searched = of("Grep", "Glob");
  const read = of("Read");
  const written = of("Write");
  const edited = of("Edit").filter((f) => !written.includes(f));
  const ran = of("Bash");
  const text = [
    searched.length && `${now ? "searching for" : "searched for"} ${what(searched, "pattern")}`,
    read.length && `${now ? "reading" : "read"} ${what(read, "file")}`,
    of("recall").length && `${now ? "looking" : "looked"} in the project memory`,
    written.length && `${now ? "writing" : "wrote"} ${what(written, "file")}`,
    edited.length && `${now ? "editing" : "edited"} ${what(edited, "file")}`,
    ran.length && `${now ? "running" : "ran"} ${what(ran, "command")}`,
    of("run_gates").length && `${now ? "running" : "ran"} the checks`,
  ]
    .filter(Boolean)
    .join(", ");
  return text[0]!.toUpperCase() + text.slice(1) + (now ? "…" : "");
}

/** Output with each agent's calls as one row, where its first one was; every other line, a failure among them, stays. */
function rows(lines: string[], atWork: string[]): string[] {
  const out: (string | { agent: string; calls: Call[] })[] = [];
  const agents = new Map<string, Call[]>();
  const starts = new Map<string, number>();
  for (const line of lines) {
    const call = CALL.exec(line);
    if (call) {
      const [, agent = "", tool = "", on = ""] = call;
      if (!agents.has(agent)) {
        agents.set(agent, []);
        out.push({ agent, calls: agents.get(agent)! });
      }
      agents.get(agent)!.push({ tool, on });
      continue;
    }
    if (AT_WORK.test(line)) continue;
    const at = starts.get(END.exec(line)?.[1] ?? "");
    if (at !== undefined) out[at] = line;
    else out.push(line);
    const start = START.exec(line);
    if (start) starts.set(start[1]!, out.length - 1);
  }
  return out.flatMap((r) => {
    if (typeof r === "string") return [r];
    const now = atWork.includes(r.agent);
    const { tool, on } = r.calls.at(-1)!;
    return [`${r.agent} › ${told(r.calls, now)}`, ...(now && on ? [`  ⎿ ${tool === "Bash" ? "$ " : ""}${on}`] : [])];
  });
}

/** `atWork`: the agents at work this moment, whose rows at the end are still going on. */
export function condense<E extends SessionEntry>(entries: E[], atWork: string[] = []): E[] {
  const out: E[] = [];
  let lines: string[] = [];
  entries.forEach((e, i) => {
    if (e.kind !== "out") return void out.push(e);
    lines.push(...e.text.split("\n")); // calls come in as entries of their own
    const next = entries[i + 1];
    if (next?.kind === "out" && !next.own === !e.own) return;
    const text = rows(lines, next ? [] : atWork).join("\n");
    if (text) out.push({ ...e, text });
    lines = [];
  });
  return out;
}

/** The command Mandrill is running, where its output will stand. `label`: what Mandrill is at. */
export function runningTool(label: string, waiting: boolean): SessionEntry | null {
  const command = /^Bash (.*)$/.exec(label)?.[1];
  return command === undefined ? null : { kind: "tool", text: `Bash(${command})`, tool: { detail: waiting ? "Waiting for your answer…" : "Running…", now: true }, own: true };
}

/** What stands above the input beside that: not the file or command too, which the conversation shows already. */
export const quietLabel = (label: string): string => (/^(?:Read|Grep|Glob|recall|Bash|Edit|Write)\b/.test(label) ? "working" : label);
export const quietWorking = (working: Working[] | null): Working[] | null =>
  working && working.map((w) => (/^(?:reading|searching for|looking |editing|writing|running (?!the checks$))/.test(w.name ? (w.tool ?? "") : "") ? { ...w, tool: undefined } : w));
