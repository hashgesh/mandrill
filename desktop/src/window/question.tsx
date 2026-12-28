import { useEffect, useRef, useState } from "react";
import type { Asked } from "../shared.js";
import { answered, answersOf, begin, NOT_ANSWERED, pick, press, rowsOf, tabbed, type, type Answering } from "../../../src/tui/question.js";

const { mandrill } = window;

/** Questions in place of the composer until they are answered: the same rows and keys as in the terminal. */
export function Question({ asked, working }: { asked: Asked; working: boolean }) {
  const [s, setS] = useState<Answering>(() => begin(asked));
  // A key or click meant for what was here before must not answer.
  const [ready, setReady] = useState(false);
  const own = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 500);
    return () => clearTimeout(timer);
  }, []);
  const rows = rowsOf(asked, s.tab);
  const typing = rows[s.row]?.kind === "type";
  useEffect(() => (typing ? own.current : card.current)?.focus(), [typing, s.tab, s.row]);

  const go = (step: ReturnType<typeof pick>) => {
    if ("state" in step) setS(step.state);
    else if (!ready) return;
    else if ("answers" in step) void mandrill.answer(step.answers);
    else void (working ? mandrill.interrupt() : mandrill.leave());
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !ready) return;
    const { key } = e;
    const arrow = { ArrowUp: "upArrow", ArrowDown: "downArrow", ArrowLeft: "leftArrow", ArrowRight: "rightArrow", Tab: "tab", Enter: "return" }[key];
    if (key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return go({ cancel: true });
    }
    // In the field the keys are for its text, and tab goes on to the buttons when there is no other question.
    if (key === "Tab" && !tabbed(asked)) return;
    if (typing && (key === "ArrowLeft" || key === "ArrowRight") && s.typed[s.tab]) return;
    if (!arrow && (typing || key.length > 1 || e.ctrlKey || e.metaKey || e.altKey)) return;
    e.preventDefault();
    go(press(asked, s, arrow ? "" : key, arrow ? { [arrow]: true, shift: e.shiftKey } : {}));
  };

  const q = asked.questions[s.tab];
  const picked = q ? s.picked[s.tab]! : [];
  const name = (i: number) => asked.questions[i]!.header || `Question ${i + 1}`;
  return (
    <div className="question" role="group" aria-label={q?.question ?? "Your answers"} tabIndex={-1} ref={card} onKeyDown={onKeyDown}>
      {tabbed(asked) ? (
        <div className="tabs" role="tablist">
          {asked.questions.map((_, i) => <button key={i} role="tab" aria-selected={i === s.tab} data-done={answered(s, i) || undefined} onClick={() => setS({ ...s, tab: i, row: 0 })}>{name(i)}</button>)}
          <button role="tab" aria-selected={!q} onClick={() => setS({ ...s, tab: asked.questions.length, row: 0 })}>Submit</button>
        </div>
      ) : asked.questions[0]!.header && <span className="tag">{asked.questions[0]!.header}</span>}
      {q ? <p className="ask">{q.question}</p> : (
        <>
          <p className="ask">Review your answers</p>
          <dl>
            {answersOf(asked, s).map((t, i) => (
              <div key={i}><dt>{asked.questions[i]!.question}</dt><dd data-open={t === NOT_ANSWERED || undefined}>{t === NOT_ANSWERED ? "not answered" : t}</dd></div>
            ))}
          </dl>
        </>
      )}
      <ol>
        {rows.map((r, i) => {
          const on = i === s.row;
          const choose = () => go(pick(asked, s, i));
          if (r.kind === "type")
            return (
              <li key={i} data-on={on || undefined} className="row own">
                <kbd>{i + 1}</kbd>
                <input ref={own} value={s.typed[s.tab]} placeholder={asked.own ?? "Type something"} aria-label="Your own answer" spellCheck={false} onFocus={() => !on && setS({ ...s, row: i })} onChange={(e) => setS(type({ ...s, row: i }, e.target.value))} />
                {s.typed[s.tab]!.trim() && !q!.multi && <button className="primary" onClick={choose}>Answer</button>}
              </li>
            );
          const has = r.kind === "option" && picked.includes(r.at);
          const label = r.kind === "option" ? q!.options[r.at]! : r.kind === "next" ? (tabbed(asked) ? "Next" : "Submit") : r.kind === "aside" ? asked.aside!.label : r.kind === "send" ? "Submit answers" : "Cancel";
          const detail = r.kind === "option" ? q!.details?.[r.at] : "";
          return (
            <li key={i} data-on={on || undefined}>
              <button className="row" aria-label={label} aria-description={detail || undefined} aria-pressed={q?.multi && r.kind === "option" ? has : undefined} data-kind={r.kind} onClick={choose}>
                <kbd>{q?.multi && r.kind === "option" ? (has ? "✓" : "") : i + 1}</kbd>
                <span><b>{label}{has && !q!.multi ? " ✓" : ""}</b>{detail && <small>{detail}</small>}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
