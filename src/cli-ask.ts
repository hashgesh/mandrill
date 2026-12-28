import { createInterface } from "node:readline/promises";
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
export interface PermissionReply {
  type: "permission";
  id: number;
  answer: PermissionAnswer;
}

const again = (rules: string[]) => `don't ask again for ${rules.join(", ")}`;

/** "y", "a" (when there is a rule to keep), or no: anything else typed tells the agent what to do instead. */
export function readAnswer(typed: string, rules: string[] | null): PermissionAnswer | null {
  const t = typed.trim();
  if (/^(?:y|yes|e|evet)$/i.test(t)) return { allow: true };
  if (/^(?:a|always)$/i.test(t)) return rules ? { allow: true, remember: true } : null;
  if (/^(?:n|no|h|hay[ıi]r)$/i.test(t)) return { allow: false };
  return t ? { allow: false, note: t } : null;
}

const inTerminal: Asker = async (q, signal) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  try {
    console.error(`\n${q.agent} wants to run a command${q.why ? ` (${plain(q.why)})` : ""}:\n\n  ${plain(q.command).replaceAll("\n", "\n  ")}\n`);
    for (;;) {
      const a = readAnswer(await rl.question(`Run it? [y]es${q.rules ? ` · [a]lways: ${again(q.rules)}` : ""} · [n]o, or say what to do instead: `, { signal }), q.rules);
      if (a) return a;
    }
  } finally {
    rl.close();
  }
};

/** One question of an agent's in the terminal; an option by its number, or the user's own words. */
export async function askInTerminal(question: string, options: string[], signal?: AbortSignal): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  try {
    console.error(`\n${plain(question)}${options.map((o, i) => `\n  ${i + 1}. ${plain(o)}`).join("")}`);
    for (;;) {
      const typed = (await rl.question("> ", { signal })).trim();
      if (typed) return options[Number(typed) - 1] ?? typed;
    }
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

/** Text an agent wrote, without what would move the cursor or hide part of it from the user. */
export const plain = (text: string): string => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "�").replaceAll("\t", " ");

/** Null when nobody can be asked: a pipe, CI. */
export function asker(): Asker | null {
  if (process.env[ASK_ENV] && process.send) return throughTui;
  return process.stdin.isTTY && process.stderr.isTTY ? inTerminal : null;
}
