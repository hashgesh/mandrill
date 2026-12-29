import { createInterface } from "node:readline/promises";
import { NOT_ANSWERED } from "./tui/question.js";
import type { Working } from "./tui/agents.js";
import type { Asked } from "./tui/commands.js";
import { plain } from "./work/plain.js";
import { TOPIC_WORDS, type Topic } from "./core/topics.js";
import type { Asker, PermissionAnswer, PermissionQuestion } from "./work/shell.js";

/** How a command an agent wants to run is put to the user: in the terminal, or through the TUI that started this process. */

/** Set by the TUI, which then answers over the IPC channel. */
export const ASK_ENV = "MANDRILL_ASK";

export interface PermissionMessage {
  type: "permission";
  id: number;
  question: PermissionQuestion;
}
/** The change was made beside other work, on a branch of its own (src/graph/apart.ts). */
export interface ApartMessage {
  type: "apart";
  id: string;
}
export function tellApart(id: string): void {
  if (process.env[ASK_ENV]) process.send?.({ type: "apart", id } satisfies ApartMessage);
}
/** Who is at work now (src/agents/working.ts): always the whole list. */
export interface WorkingMessage {
  type: "working";
  working: Working[];
}
export function tellWorking(working: Working[]): void {
  if (!process.env[ASK_ENV] || !process.connected) return;
  process.send?.({ type: "working", working: working.map((w) => ({ ...w, job: plain(w.job), ...(w.tool ? { tool: plain(w.tool) } : {}) })) } satisfies WorkingMessage, () => {});
}
export interface PermissionReply {
  type: "permission";
  id: number;
  answer: PermissionAnswer;
}

/** Offered beside "from now on" for the one command. */
export const topicOffer = (topic: Topic) => `everything about "${TOPIC_WORDS[topic].label}" in this project`;
const again = (rules: string[]) => `don't ask again for ${rules.join(", ")}`;

/** "y", "a" (when there is a rule to keep), or no: anything else typed tells the agent what to do instead. */
export function readAnswer(typed: string, rules: string[] | null, topic?: Topic): PermissionAnswer | null {
  const t = typed.trim();
  if (/^(?:y|yes|e|evet)$/i.test(t)) return { allow: true };
  if (/^(?:a|always)$/i.test(t)) return rules ? { allow: true, remember: true } : null;
  if (topic && /^(?:t|topic)$/i.test(t)) return { allow: true, remember: "topic" };
  if (/^(?:n|no|h|hay[ıi]r)$/i.test(t)) return { allow: false };
  return t ? { allow: false, note: t } : null;
}

const inTerminal: Asker = async (q, signal) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  try {
    console.error(`\n${q.agent} wants to run a command${q.why ? ` (${plain(q.why)})` : ""}:\n\n  ${plain(q.command).replaceAll("\n", "\n  ")}\n`);
    for (;;) {
      const a = readAnswer(await rl.question(`Run it? [y]es${q.rules ? ` · [a]lways: ${again(q.rules)}` : ""}${q.topic ? ` · [t]opic: always allow ${topicOffer(q.topic)}` : ""} · [n]o, or say what to do instead: `, { signal }), q.rules, q.topic);
      if (a) return a;
    }
  } finally {
    rl.close();
  }
};

/** What was typed for a question: options by their numbers, or the user's own words. Null = nothing. */
export function readPick(typed: string, options: string[], multi: boolean): string | null {
  const t = typed.trim();
  const numbers = t.split(/[\s,]+/).map(Number);
  const picked = numbers.map((n) => options[n - 1]);
  return picked.length && picked.every((o) => o !== undefined) && (multi || picked.length === 1) ? [...new Set(picked)].join(", ") : t || null;
}

/** Questions in the terminal, one after the other. */
export async function askInTerminal(a: Asked, signal?: AbortSignal): Promise<string[]> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  const answers: string[] = [];
  try {
    for (const q of a.questions) {
      const rows = q.options.map((o, i) => `\n  ${i + 1}. ${plain(o)}${q.details?.[i] ? `\n     ${plain(q.details[i]!)}` : ""}`);
      console.error(`\n${plain(q.question)}${rows.join("")}\n(${q.multi ? "numbers with commas between, or" : rows.length ? "a number, or" : "in"} your own words; ${NOT_ANSWERED} leaves it open)`);
      for (let picked: string | null = null; picked === null; ) {
        picked = readPick(await rl.question("> ", { signal }), q.options, !!q.multi);
        if (picked) answers.push(picked);
      }
    }
    return answers;
  } finally {
    rl.close();
  }
}

let asked = 0;
const throughTui: Asker = (question, signal) =>
  new Promise((resolve, reject) => {
    const id = ++asked;
    const done = (act: () => void) => {
      process.off("message", onReply);
      process.off("disconnect", onGone);
      signal?.removeEventListener("abort", onAbort);
      act();
    };
    const onReply = (m: PermissionReply) => m?.type === "permission" && m.id === id && done(() => resolve(m.answer));
    const onGone = () => done(() => resolve({ allow: false }));
    const onAbort = () => done(() => reject(signal!.reason as Error));
    process.on("message", onReply);
    process.on("disconnect", onGone);
    signal?.addEventListener("abort", onAbort, { once: true });
    process.send!({ type: "permission", id, question: { ...question, command: plain(question.command), why: question.why && plain(question.why) } } satisfies PermissionMessage);
  });

/** Null when nobody can be asked: a pipe, CI. */
export function asker(): Asker | null {
  if (process.env[ASK_ENV] && process.send) return throughTui;
  return process.stdin.isTTY && process.stderr.isTTY ? inTerminal : null;
}
