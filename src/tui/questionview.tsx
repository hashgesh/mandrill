import { Text } from "ink";
import type { ReactNode } from "react";
import type { Asked } from "./commands.js";
import { wrapRow } from "./data.js";
import { rowsOf as wrapTyped } from "./editor.js";
import { answered, answersOf, NOT_ANSWERED, rowsOf, tabbed, type Answering } from "./question.js";
import { ACCENT, MUTED, STATUS_COLOR } from "./theme.js";

/** The questions in place of the input, one node a row; what does not fit scrolls with the row picked. */
export function questionRows(a: Asked, s: Answering, width: number, room: number): ReactNode[] {
  const out: ReactNode[] = [];
  let from = 0;
  let to = 0;
  const line = (node: ReactNode, color?: string, bold?: boolean) => {
    const key = out.length;
    out.push(<Text key={key} color={color} bold={bold} wrap="truncate-end">{node}</Text>);
  };
  const wide = Math.max(10, width - 8);
  const q = a.questions[s.tab];
  const own = `${a.own ?? "Type something"}.`;
  const rows = rowsOf(a, s.tab);
  const tag = (i: number) => a.questions[i]!.header || (tabbed(a) ? `Question ${i + 1}` : "");

  if (tabbed(a)) {
    line(
      <>
        <Text color={MUTED}>← </Text>
        {a.questions.map((_, i) => <Text key={i} inverse={i === s.tab} color={i === s.tab ? ACCENT : undefined}>{` ${answered(s, i) ? "☒" : "☐"} ${tag(i)} `}</Text>)}
        <Text inverse={!q} color={q ? undefined : ACCENT}>{" ✔ Submit "}</Text>
        <Text color={MUTED}> →</Text>
      </>,
    );
    line(" ");
  } else if (tag(0)) {
    line(` ☐ ${tag(0)} `, ACCENT);
    line(" ");
  }
  if (q) {
    for (const l of q.question.split("\n").flatMap((t) => wrapRow(t, wide))) line(` ${l || " "}`, undefined, true);
  } else {
    line(" Review your answers", undefined, true);
    line(" ");
    if (a.questions.some((_, i) => !answered(s, i))) line(" ⚠ You have not answered all questions", "yellow");
    answersOf(a, s).forEach((t, i) => {
      if (t === NOT_ANSWERED) return;
      line(` ● ${a.questions[i]!.question.split("\n")[0]}`);
      for (const l of wrapRow(t, wide)) line(`     ${l}`, STATUS_COLOR.passed);
    });
    line(" ");
    line(" Ready to submit your answers?");
  }
  line(" ");
  const head = out.length;
  rows.forEach((r, i) => {
    const on = i === s.row;
    if (r.kind === "aside") line("─".repeat(Math.max(1, width - 4)), MUTED);
    if (on) from = out.length;
    const mark = `${on ? "❯" : " "} ${i + 1}. `;
    const color = on ? ACCENT : undefined;
    if (r.kind === "option") {
      const has = s.picked[s.tab]!.includes(r.at);
      const box = q!.multi ? `[${has ? "✔" : " "}] ` : "";
      const pad = " ".repeat(mark.length + box.length);
      wrapRow(q!.options[r.at]!, wide - box.length).forEach((l, j) => line(`${j ? pad : mark + box}${l}${!q!.multi && has && !j ? " ✔" : ""}`, color));
      for (const l of q!.details?.[r.at] ? wrapRow(q!.details[r.at]!, wide - box.length) : []) line(pad + l, MUTED);
    } else if (r.kind === "type") {
      const text = s.typed[s.tab]!;
      const box = q!.multi ? `[${text.trim() ? "✔" : " "}] ` : "";
      const typed = wrapTyped(text, wide - box.length).map((r) => r.text);
      typed.forEach((l, j) =>
        line(
          <>
            {j ? " ".repeat(mark.length + box.length) : mark + box}
            <Text color={text ? undefined : MUTED}>{l || (on ? "" : own)}</Text>
            {on && j === typed.length - 1 && <Text inverse> </Text>}
            {on && !text && <Text color={MUTED}>{` ${own}`}</Text>}
          </>,
          color,
        ),
      );
    } else line(`${mark}${r.kind === "next" ? (tabbed(a) ? "Next" : "Submit") : r.kind === "aside" ? a.aside!.label : r.kind === "send" ? "Submit answers" : "Cancel"}`, color, r.kind === "next");
    if (on) to = out.length;
  });
  const keys = [
    <Text key="gap"> </Text>,
    <Text key="keys" color={MUTED} wrap="truncate-end">{`${q?.multi ? "Enter or space to tick" : "Enter to select"} · ↑/↓ to navigate${tabbed(a) ? " · ←/→ or tab for the questions" : ""} · Esc to cancel`}</Text>,
  ];
  const space = Math.max(3, room - keys.length - 1);
  // The question stays as long as there is room; otherwise the rows around the one picked.
  const start = out.length <= space ? 0 : Math.min(Math.max(0, to - space, from < head ? 0 : Math.min(from, to - space)), out.length - space);
  return [<Text key="rule" color={ACCENT}>{"─".repeat(width)}</Text>, ...out.slice(start, start + space), ...keys];
}
