import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MenuItem, PermissionAnswer, Project } from "../shared.js";
import { AtWork } from "./graph.js";

const { mandrill } = window;

/** What starts no agent, and so does without Claude Code. */
const free = (t: string) => /^[!/]/.test(t.trim()) && !/^\/(?:run|plan|do|review|describe|index|skill|setup|compact)(?:\s|$)/.test(t.trim());

/** Where the user types: a message, a /command with its menu, an @file, a !shell line. */
export function Composer({ project, waiting, text, setText, onChanges }: { project: Project; waiting: boolean; text: string; setText: (t: string) => void; /** Shows what was just changed, when it is not shown already. */ onChanges: (() => void) | null }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState<{ for: string; items: MenuItem[] }>({ for: "", items: [] });
  const [at, setAt] = useState(0);
  const recall = useRef<{ all: string[]; at: number; draft: string } | null>(null);
  const items = menu.for === text ? menu.items : [];
  const { asking, stage, models } = project;

  useLayoutEffect(() => {
    const el = box.current!;
    el.style.height = "0";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  useEffect(() => box.current!.focus(), [project.session]);
  useEffect(() => {
    setAt(0);
    if (!text.startsWith("/") && !/(?:^|\s)@\S*$/.test(text)) return setMenu({ for: text, items: [] });
    if (/^\/(?:permissions )?model /i.test(text)) void mandrill.loadModels();
    let current = true;
    void mandrill.menu(text).then((found) => current && setMenu({ for: text, items: found }));
    return () => void (current = false);
  }, [text, models, waiting]);

  const send = (t: string) => {
    if (!t.trim() || (waiting && !free(t))) return;
    recall.current = null;
    setText("");
    void mandrill.submit(t);
  };
  const take = (item: MenuItem) => {
    if (item.submit) send(item.submit);
    else setText(item.complete);
    box.current!.focus();
  };
  const step = async (by: -1 | 1) => {
    if (!recall.current) {
      const all = await mandrill.history();
      recall.current = { all, at: all.length, draft: text };
    }
    const r = recall.current;
    r.at = Math.min(r.all.length, Math.max(0, r.at + by));
    setText(r.all[r.at] ?? r.draft);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const picked = items[Math.min(at, items.length - 1)];
    const up = e.key === "ArrowUp";
    if ((up || e.key === "ArrowDown") && !e.shiftKey) {
      if (items.length) {
        e.preventDefault();
        return setAt((i) => (i + (up ? items.length - 1 : 1)) % items.length);
      }
      const el = e.currentTarget;
      const edge = up ? !el.value.slice(0, el.selectionStart).includes("\n") : !el.value.slice(el.selectionEnd).includes("\n");
      if (edge && (up || recall.current)) {
        e.preventDefault();
        void step(up ? -1 : 1);
      }
      return;
    }
    if (e.key === "Tab" && (e.shiftKey || (!picked && !text))) {
      e.preventDefault();
      return void mandrill.setMode(project.mode === "plan" ? "build" : "plan");
    }
    if (e.key === "Tab" && picked) {
      e.preventDefault();
      return setText(picked.complete);
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (picked) take(picked);
      else send(text);
    }
  };

  const hint = asking
    ? asking.options.length ? "Pick an answer, or type your own" : "Type your answer"
    : project.busy ? "Type to steer it"
    : project.mode === "plan" ? "Plan mode: Mandrill looks and proposes, and changes nothing"
    : stage === "reviewing" ? "Say what to change in the plan"
    : stage === "following" ? "Say what to change next"
    : "Ask a question, or say what to change or build";
  return (
    <div className="composer">
      {items.length > 0 && (
        <ul className="menu" role="listbox">
          {items.map((item, i) => (
            <li key={item.key} role="option" aria-selected={i === at} ref={(el) => void (i === at && el?.scrollIntoView({ block: "nearest" }))} onMouseMove={() => i !== at && setAt(i)} onMouseDown={(e) => (e.preventDefault(), take(item))}>
              <b>{item.label.trim()}</b>
              <span>{item.detail}</span>
            </li>
          ))}
        </ul>
      )}
      {asking && !text && asking.options.length > 0 && (
        <div className="options">
          {asking.options.map((o, i) => <button key={o} className={i ? "" : "primary"} onClick={() => send(o)}>{o[0]!.toUpperCase() + o.slice(1)}</button>)}
        </div>
      )}
      {!asking && !text && stage === "following" && !project.apart && !project.busy && onChanges && (
        <div className="options"><button onClick={onChanges}>See the changes</button></div>
      )}
      <div className="box" data-shell={text.startsWith("!") || undefined}>
        <textarea ref={box} rows={1} value={text} placeholder={hint} aria-label="Message" spellCheck={false} onChange={(e) => { recall.current = null; setText(e.target.value); }} onKeyDown={onKeyDown} />
        <button className="mode" aria-pressed={project.mode === "plan"} title="Plan mode: look and propose, change nothing (shift+tab)" onClick={() => void mandrill.setMode(project.mode === "plan" ? "build" : "plan")}>Plan</button>
        {project.busy && !text.trim() ? (
          <button className="round stop" aria-label="Stop" title="Stop (esc)" onClick={() => void mandrill.interrupt()}><svg viewBox="0 0 16 16" width="12" height="12"><rect x="3" y="3" width="10" height="10" rx="1.5" fill="currentColor" /></svg></button>
        ) : (
          <button className="round" aria-label="Send" title="Send (enter)" disabled={!text.trim() || (waiting && !free(text))} onClick={() => send(text)}><svg viewBox="0 0 16 16" width="14" height="14" fill="none"><path d="M8 13V3.5M3.8 7.5L8 3.3l4.2 4.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
        )}
      </div>
    </div>
  );
}

/** A command an agent wants to run, in place of the composer until it is answered. */
export function Permit({ permit }: { permit: NonNullable<Project["permit"]> }) {
  const q = permit.question;
  const [note, setNote] = useState("");
  // A click meant for what was here before must not answer it.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 500);
    return () => clearTimeout(timer);
  }, []);
  const settle = (a: PermissionAnswer) => void (ready && mandrill.settle(a));
  return (
    <div className="permit" role="alertdialog" aria-label={`${q.agent} wants to run a command`}>
      <p className="asks"><AtWork names={[q.agent]} /> wants to run a command</p>
      {q.why && <p className="why">{q.why}</p>}
      <pre>{q.command}</pre>
      <div className="options">
        <button className="primary" disabled={!ready} onClick={() => settle({ allow: true })}>Run it</button>
        {q.rules && <button disabled={!ready} onClick={() => settle({ allow: true, remember: true })}>Always allow <code>{q.rules.join(", ")}</code></button>}
      </div>
      <form onSubmit={(e) => (e.preventDefault(), settle({ allow: false, note }))}>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Or say what to do instead" aria-label="What to do instead" />
        <button disabled={!ready}>Don’t run it</button>
      </form>
    </div>
  );
}
