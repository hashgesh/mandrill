import type { Project } from "./shared.js";

/** What a person who looked away should be told, from what changed between two looks at a project. */

type Seen = Pick<Project, "busy" | "permit" | "asking">;
export interface Notice {
  title: string;
  body: string;
}

/** Work shorter than this was hardly left alone. */
const SHORT_MS = 5000;

/** `failed`: the work that ended did not end well. */
export function noticeFor(before: Seen | null, after: Seen, failed: boolean, now: number): Notice | null {
  const { permit, asking, busy } = after;
  if (permit && permit.id !== before?.permit?.id) return { title: `${permit.question.agent} wants to run a command`, body: permit.question.command.split("\n")[0]! };
  if (!before?.busy || busy) return null;
  if (asking) return { title: "Mandrill has a question", body: asking.questions[0]!.question };
  if (now - before.busy.since < SHORT_MS) return null;
  return failed ? { title: "Mandrill stopped", body: "It did not finish; the conversation says why." } : { title: "Mandrill is done", body: "The result is in the conversation." };
}
