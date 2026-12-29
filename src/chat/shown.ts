import path from "node:path";
import { toolLine } from "../agents/sdk.js";
import type { ChatEvent, ToolShown } from "./events.js";

/** How a tool call of Mandrill's looks in the conversation. */

const CONTEXT = 2;
const lines = (s: unknown) => (typeof s === "string" && s ? s.replace(/\n$/, "").split("\n") : []);

/** An edit as the lines it takes out and puts in, with a little around them. */
export function editDiff(before: string, after: string): string {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return [
    ...a.slice(Math.max(0, start - CONTEXT), start).map((l) => `  ${l}`),
    ...a.slice(start, a.length - end).map((l) => `- ${l}`),
    ...b.slice(start, b.length - end).map((l) => `+ ${l}`),
    ...a.slice(a.length - end, a.length - end + CONTEXT).map((l) => `  ${l}`),
  ].join("\n");
}

const own = (name: string) => (name.startsWith("mcp__") ? name.split("__").at(-1)! : name);
/** These show themselves in another way. */
const ELSEWHERE = new Set(["todo", "ask_user", "plan", "run_plan", "delegate", "review", "merge", "setting", "run_gates"]);

/** When it starts: a line for what only looks, and what it is at. */
export function callShown(name: string, input: Record<string, unknown>, cwd: string): ChatEvent[] {
  if (ELSEWHERE.has(own(name))) return [];
  const line = toolLine(name, input, cwd);
  return [{ kind: "doing", text: line }, ...(["Edit", "Write", "bash"].includes(own(name)) ? [] : [{ kind: "line", text: `Mandrill › ${line}` } as const])];
}

/** While it is still being written, which takes a while for a long one: what is coming. `args`: as much of it as is there. */
export function callingShown(name: string, args: string, cwd: string): string {
  const tool = own(name);
  const file = /"file_path"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(args)?.[1];
  const on = file ? path.relative(cwd, path.resolve(cwd, JSON.parse(file) as string)) : "a file";
  if (tool === "Write") return `writing ${on}`;
  if (tool === "Edit") return `writing the change to ${on}`;
  if (tool === "bash") return "writing a command";
  if (tool === "ask_user") return "writing a question for you";
  if (tool === "plan" || tool === "delegate") return "writing the task for the crew";
  if (tool === "todo") return "listing its steps";
  return "choosing what to look at";
}

/** When it is done: what changed, or what came out. */
export function resultShown(name: string, input: Record<string, unknown>, result: { text: string; isError: boolean }, cwd: string): ToolShown | null {
  const tool = own(name);
  const file = typeof input.file_path === "string" ? path.relative(cwd, path.resolve(cwd, input.file_path)) : "";
  const reason = result.text.replace(/^Error: /, "").replace(/<\/?tool_use_error>/g, "").replace(/^(?:PreToolUse:\S+ hook error: )?Refused by the node contract: /, "").trim();
  if (tool === "bash") {
    const [head = "", ...rest] = result.text.split("\n");
    const bad = result.isError || !/^Exit code 0\./.test(head);
    return { title: `Bash(${String(input.command ?? "").split("\n")[0]})`, detail: (/^Exit code \d+\.$/.test(head) ? [...(bad ? [head] : []), ...rest].join("\n") : result.text).trim(), ...(bad ? { bad: true } : {}) };
  }
  if (tool === "Edit" || tool === "Write") {
    const title = `${tool === "Edit" ? "Update" : "Write"}(${file})`;
    if (result.isError) return { title, detail: reason, bad: true };
    return { title, detail: tool === "Edit" ? editDiff(String(input.old_string ?? ""), String(input.new_string ?? "")) : lines(input.content).map((l) => `+ ${l}`).join("\n"), diff: true };
  }
  return null;
}
