import type { SessionEntry } from "./session.js";

/** The conversation with verbose off: agents' tool calls as one line each, with what they changed still named. */

const CALL = /^\s*(\S+) › (Read|Grep|Glob|recall|run_gates|Bash|Edit|Write)(?: (.*))?$/;

const count = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("#", String(n)));

/** What one agent did, e.g. "read 4 files · searched 2 times · edited src/a.ts". */
function told(calls: { tool: string; on: string }[]): string {
  const of = (...tools: string[]) => calls.filter((c) => tools.includes(c.tool));
  const names = (cs: { on: string }[]) => [...new Set(cs.map((c) => c.on))].join(", ");
  const read = new Set(of("Read").map((c) => c.on));
  const searches = of("Grep", "Glob").length;
  const recalls = of("recall").length;
  const gates = of("run_gates").length;
  const ran = [...new Set(of("Bash").map((c) => c.on))];
  const written = of("Write");
  const edited = of("Edit").filter((e) => !written.some((w) => w.on === e.on));
  return [
    read.size && count(read.size, `read ${[...read][0]}`, "read # files"),
    searches && count(searches, "searched once", "searched # times"),
    recalls && "looked in the project memory",
    written.length && `wrote ${names(written)}`,
    edited.length && `edited ${names(edited)}`,
    ran.length && `shell: ${ran.slice(0, 3).join(", ")}${ran.length > 3 ? ` and ${ran.length - 3} more` : ""}`,
    gates && count(gates, "ran the gates", "ran the gates # times"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Each run of tool calls becomes a line per agent; every other line, a failure among them, stays as it is. */
export function condense<E extends SessionEntry>(entries: E[]): E[] {
  const out: E[] = [];
  let run = new Map<string, { tool: string; on: string }[]>();
  let lines: string[] = [];
  let last: E | null = null; // the output being gathered: calls come in as entries of their own
  const endRun = () => {
    for (const [agent, calls] of run) lines.push(`${agent} › ${told(calls)}`);
    run = new Map();
  };
  const endOutput = () => {
    endRun();
    if (last) out.push({ ...last, text: lines.join("\n") });
    lines = [];
    last = null;
  };
  for (const e of entries) {
    if (e.kind !== "out") {
      endOutput();
      out.push(e);
      continue;
    }
    last = e;
    for (const line of e.text.split("\n")) {
      const call = CALL.exec(line);
      if (call) run.set(call[1]!, [...(run.get(call[1]!) ?? []), { tool: call[2]!, on: call[3] ?? "" }]);
      else {
        endRun();
        lines.push(line);
      }
    }
  }
  endOutput();
  return out;
}
