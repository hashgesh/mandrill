import { Box, Text } from "ink";
import { TOPIC_WORDS } from "../core/topics.js";
import type { PermissionAnswer, PermissionQuestion } from "../work/shell.js";
import { wrapRow } from "./data.js";
import { rowsOf } from "./editor.js";
import { ACCENT, CODE, MUTED } from "./theme.js";

/** A command an agent wants to run, put to the user in place of the input. */

export interface PermitState {
  id: number;
  question: PermissionQuestion;
  picked: number;
  /** What to do instead, typed on the "no" row. */
  note: string;
  since: number;
}

type Choice = { label: string; answer: "once" | "always" | "topic" | "no" };

export const choices = (q: PermissionQuestion): Choice[] => [
  { label: "Yes", answer: "once" },
  ...(q.rules ? [{ label: `Yes, and don't ask again for ${q.rules.join(", ")}`, answer: "always" } as const] : []),
  ...(q.topic ? [{ label: `Yes, and always allow everything about "${TOPIC_WORDS[q.topic].label}" in this project`, answer: "topic" } as const] : []),
  { label: "No, and say what to do instead:", answer: "no" },
];

export function answerOf(p: PermitState): PermissionAnswer {
  const { answer } = choices(p.question)[p.picked]!;
  if (answer === "no") return { allow: false, ...(p.note.trim() ? { note: p.note.trim() } : {}) };
  return { allow: true, ...(answer === "always" ? { remember: true } : answer === "topic" ? { remember: "topic" } : {}) };
}

/** The whole command, always: what does not fit is said, never silently cut. */
function commandRows(q: PermissionQuestion, width: number, room: number): string[] {
  const rows = q.command.split("\n").flatMap((l) => wrapRow(l, Math.max(10, width - 6)));
  return rows.length <= room ? rows : [...rows.slice(0, Math.max(1, room - 1)), `… ${rows.length - Math.max(1, room - 1)} more row(s) that do not fit; make the window taller to read them`];
}

/** What to do instead, on as many rows as it takes beside its number. */
const noteRows = (p: PermitState, width: number): string[] => rowsOf(`${choices(p.question).at(-1)!.label} ${p.note}`, Math.max(10, width - 10)).map((r) => r.text);
/** Rows around the command: rule, title, two gaps, choices, gap, keys; and the reason when there is one. */
const around = (p: PermitState, width: number) => 5 + choices(p.question).length + noteRows(p, width).length + (p.question.why ? 1 : 0);

export function permitHeight(p: PermitState, width: number, body: number): number {
  const rest = around(p, width);
  return Math.min(body, rest + commandRows(p.question, width, Math.max(1, body - rest)).length);
}

export function Permit({ permit: p, width, height }: { permit: PermitState; width: number; height: number }) {
  const q = p.question;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Box flexDirection="column" paddingX={2}>
        <Text bold wrap="truncate-end">
          {q.agent} wants to run a command
        </Text>
        {q.why && (
          <Text color={MUTED} wrap="truncate-end">
            {q.why.split("\n")[0]}
          </Text>
        )}
        <Text> </Text>
        {commandRows(q, width, Math.max(1, height - around(p, width))).map((row, i) => (
          <Text key={i} color={CODE} wrap="truncate-end">
            {"  "}
            {row || " "}
          </Text>
        ))}
        <Text> </Text>
        {choices(q).map((c, i) => {
          const on = i === p.picked;
          return (
            <Box key={i} flexDirection="column">
              {(c.answer === "no" ? noteRows(p, width) : [c.label]).map((l, j, all) => (
                <Text key={j} color={on ? ACCENT : undefined} wrap="truncate-end">
                  {j ? "     " : `${on ? "❯" : " "} ${i + 1}. `}
                  {l}
                  {on && c.answer === "no" && j === all.length - 1 && <Text inverse> </Text>}
                </Text>
              ))}
            </Box>
          );
        })}
        <Text> </Text>
        <Text color={MUTED} wrap="truncate-end">
          ↑↓ and enter, or 1-{choices(q).length} · esc says no · ctrl+c stops the work
        </Text>
      </Box>
    </Box>
  );
}
