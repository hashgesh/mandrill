import { renderToString } from "ink";
import { createElement, Fragment } from "react";
import { describe, expect, it } from "vitest";
import { readPick } from "../src/cli-ask.js";
import type { Asked } from "../src/tui/commands.js";
import { askingIn } from "../src/tui/conversation.js";
import { begin, paste, press, type Answering, type QuestionKey } from "../src/tui/question.js";
import { questionRows } from "../src/tui/questionview.js";

const one: Asked = { questions: [{ question: "Which store?", header: "Storage", options: ["redis", "disk"], details: ["fast", "simple"] }], aside: { label: "Chat about this", answer: "talk" } };
const two: Asked = { questions: [one.questions[0]!, { question: "Which shops?", options: ["Berlin", "Izmir", "Lyon"], multi: true }], aside: one.aside };

/** Presses keys, as text or by name, until the questions are answered. */
function play(a: Asked, ...keys: (string | QuestionKey)[]) {
  let s: Answering = begin(a);
  for (const k of keys) {
    const step = typeof k === "string" ? press(a, s, k, {}) : press(a, s, "", k);
    if (!("state" in step)) return step;
    s = step.state;
  }
  return s;
}
const [up, down, left, right, enter] = [{ upArrow: true }, { downArrow: true }, { leftArrow: true }, { rightArrow: true }, { return: true }];
const draw = (a: Asked, s: Answering, room = 40, width = 60) => {
  const rows = questionRows(a, s, width, room);
  return { rows: rows.length, text: renderToString(createElement(Fragment, null, ...rows), { columns: width }) };
};

describe("answering questions", () => {
  it("takes an option by its number or with enter, or an answer of one's own", () => {
    expect(play(one, "2")).toEqual({ answers: ["disk"] });
    expect(play(one, down, enter)).toEqual({ answers: ["disk"] });
    expect(play(one, "post", "gres 2", enter)).toEqual({ answers: ["postgres 2"] });
    expect(play(one, "3", "1", { backspace: true }, "x", enter)).toEqual({ answers: ["x"] });
    expect(play(one, "pg\r")).toEqual({ answers: ["pg"] }); // typed ahead in one piece
    expect(play(one, "3", enter)).toMatchObject({ row: 2 }); // nothing typed yet
    expect(play(one, up, enter)).toEqual({ answers: ["talk"] });
    expect(play(one, "9")).toEqual(begin(one));
  });

  it("goes through several on tabs, ticks more than one, and is looked over before it is sent", () => {
    const over = play(two, "1", "1", " ", "3", "2", down, down, "Ankara", enter, enter) as Answering;
    expect(over).toMatchObject({ tab: 2, picked: [[0], [2, 1]], typed: ["", "Ankara"] });
    expect(press(two, over, "1", {})).toEqual({ answers: ["redis", "Izmir, Lyon, Ankara"] });
    expect(press(two, over, "2", {})).toEqual({ cancel: true });
    expect(play(two, right, right, enter)).toEqual({ answers: ["-", "-"] });
    expect(play(two, "1", left, "2", right, { tab: true, shift: true })).toMatchObject({ tab: 1, picked: [[1], []] });
    expect(play(two, "1", "5")).toMatchObject({ tab: 2 });
    expect(play(two, "2", "6")).toEqual({ answers: ["disk", "talk"] }); // what is answered stays
  });

  it("takes what is pasted as an answer, never as a key", () => {
    expect(paste(one, begin(one), "1\n2")).toMatchObject({ row: 2, typed: ["1 2"] });
    expect(paste(two, { ...begin(two), tab: 2 }, "1")).toMatchObject({ tab: 2 });
  });

  it("is drawn with what each option means, its tabs, and the row picked in sight however small the window", () => {
    const { text } = draw(one, begin(one));
    for (const t of ["Storage", "Which store?", "❯ 1. redis", "fast", "3. Type", "4. Chat about this", "Enter to select"]) expect(text).toContain(t);
    const tabs = draw(two, play(two, "1", "2") as Answering).text;
    for (const t of ["☒ Storage", "☒ Question 2", "✔ Submit", "2. [✔] Izmir"]) expect(tabs).toContain(t);
    const review = draw(two, play(two, "1", right) as Answering).text;
    for (const t of ["not answered all", "redis", "1. Submit answers"]) expect(review).toContain(t);
    const last = { ...begin(one), row: 3 };
    const small = draw(one, last, 8);
    expect(small.rows).toBeLessThanOrEqual(8);
    expect(small.text).toContain("❯ 4. Chat about this");
  });

  it("asks for a yes to a plan in the same way", () => {
    const at = (planning: Parameters<typeof askingIn>[0]["planning"]) => askingIn({ question: null, planning });
    expect(at({ stage: "approving", draftId: "x" })).toMatchObject({ id: "approving", questions: [{ options: ["Yes, write it", "No, keep it as a draft"] }], own: "Say what to change in the plan" });
    expect(at({ stage: "reviewing", planId: "x" })).toBeUndefined();
    expect(at({ stage: "answering", for: "do", goal: "g", questions: one.questions, round: 2 })).toMatchObject({ id: "answering2", aside: { answer: "-" } });
  });

  it("reads numbers or words in a plain terminal", () => {
    expect(["2", "3", "both", " ", "1, 2"].map((t) => readPick(t, ["a", "b"], false))).toEqual(["b", "3", "both", null, "1, 2"]);
    expect(readPick("2 1,2", ["a", "b"], true)).toBe("b, a");
  });
});
