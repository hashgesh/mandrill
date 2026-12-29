import { memo, useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { agentsIn, AGENTS } from "../../../src/tui/agents.js";
import { condense } from "../../../src/tui/condense.js";
import type { Entry } from "../shared.js";
import { Agent } from "./graph.js";

/** The conversation: what was said reads as text, what agents did as a quiet log between. */

/** Copies `text()`, and says so for a moment. */
function Copy({ text }: { text: () => string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button className="copy" onClick={() => void window.mandrill.copy(text()).then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</button>;
}

function Code({ children }: { children?: React.ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  return <div className="code"><pre ref={pre}>{children}</pre><Copy text={() => pre.current!.innerText.replace(/\n$/, "")} /></div>;
}

/** Links open in the browser; images would be fetched from anywhere, so only their text is shown. */
export const Prose = memo(({ text }: { text: string }) => (
  <Markdown
    remarkPlugins={[remarkGfm]}
    components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>, pre: ({ children }) => <Code>{children}</Code>, img: ({ alt }) => <em>{alt}</em>, table: ({ children }) => <div className="table"><table>{children}</table></div> }}
  >
    {text}
  </Markdown>
));

const LOG = /^\s*([\w-]+) › (.*)$/;

/** A line an agent's work printed: its name in its colour where the line starts with one. */
function LogLine({ line }: { line: string }) {
  const m = LOG.exec(line);
  if (m) return <div className="log"><Agent name={m[1]!} /><span>{m[2]}</span></div>;
  const named = agentsIn(line)?.[0] ?? AGENTS.find((a) => line.startsWith(`${a}: `));
  if (named && line.trimStart().startsWith(named)) return <div className="log"><Agent name={named} /><span>{line.trimStart().slice(named.length).replace(/^: /, "").trimStart()}</span></div>;
  if (/^ {2}⎿ /.test(line)) return <div className="log at">{line.trim()}</div>;
  const mark = /^\s*(✔|✘)/.exec(line)?.[1];
  return <div className="line" data-mark={mark}>{line || " "}</div>;
}

/** Rows of a change, and of a command's output, before the rest is folded away. */
const DIFF_ROWS = 16;
const OUTPUT_ROWS = 6;

/** A file changed or a command run: what it was, and what came of it. */
function Tool({ title, tool, verbose }: { title: string; tool: NonNullable<Entry["tool"]>; verbose: boolean }) {
  const [all, setAll] = useState(false);
  const lines = tool.detail ? tool.detail.split("\n") : [];
  const most = verbose || all ? Infinity : tool.diff ? DIFF_ROWS : OUTPUT_ROWS;
  const shown = lines.length <= most ? lines : tool.diff ? lines.slice(0, most) : lines.slice(-most);
  return (
    <div className="tool" data-now={tool.now || undefined} data-bad={tool.bad || undefined}>
      <b>{title}</b>
      {shown.length > 0 && <pre>{shown.map((l, i) => <span key={i} data-mark={tool.diff ? l[0] : undefined}>{l || " "}</span>)}</pre>}
      {shown.length < lines.length && <button onClick={() => setAll(true)}>Show {lines.length - shown.length} more lines</button>}
    </div>
  );
}

/**
 * Markdown cut where a paragraph or heading starts after an empty line outside of code, so that each piece reads the same by itself.
 * While an answer is being written only its last piece changes, and only that is read again.
 */
export function pieces(text: string): string[] {
  // A link's address or HTML can reach over empty lines.
  if (/^ {0,3}(?:\[[^\]]+\]:|<)/m.test(text)) return [text];
  const out: string[] = [];
  let piece: string[] = [];
  let fence = { mark: "", indent: 0 };
  for (const line of text.split("\n")) {
    const [, space = "", mark = ""] = /^(\s*)(`{3,}|~{3,})/.exec(line) ?? [];
    if (!fence.mark && piece.length && !piece.at(-1)!.trim() && /^(?:\p{L}|#|\*\*|`[^`])/u.test(line)) {
      out.push(piece.join("\n"));
      piece = [];
    }
    if (!fence.mark) fence = { mark, indent: space.length };
    else if (mark.startsWith(fence.mark) && space.length <= fence.indent + 3 && line.trim() === mark) fence.mark = "";
    piece.push(line);
  }
  return [...out, piece.join("\n")];
}

/** What Mandrill is saying right now. */
export const Writing = ({ text }: { text: string }) => <div className="said answer" aria-live="polite">{pieces(text).map((p, i) => <Prose key={i} text={p} />)}</div>;

/** What it is thinking: with verbose off the latest of it, in the same place. */
export const Thought = ({ text, verbose }: { text: string; verbose: boolean }) => <div className="thought" data-all={verbose || undefined}><p>{text.replaceAll("**", "").trim()}</p></div>;

/** Its steps for the work under way. */
export const Todo = ({ items }: { items: { text: string; status: "open" | "now" | "done" }[] }) => (
  <ul className="todo">{items.map((t, i) => <li key={i} data-status={t.status}>{t.text}</li>)}</ul>
);

const One = memo(function One({ entry: e, verbose }: { entry: Entry; verbose: boolean }) {
  switch (e.kind) {
    case "user":
      return <div className="said user" data-shell={e.shell || undefined}>{e.text}</div>;
    case "answer":
      return <div className="said answer"><Prose text={e.text} /><Copy text={() => e.text} /></div>;
    case "ask":
      // Questions with their answers are lines, not Markdown.
      return /^\w+ asked:\n/.test(e.text)
        ? <div className="said ask answers">{e.text.split("\n").map((l, i) => <p key={i} data-answer={l.startsWith("  → ") || undefined}>{l.trim()}</p>)}</div>
        : <div className="said ask"><Prose text={e.text} /></div>;
    case "tool":
      return <Tool title={e.text} tool={e.tool ?? { detail: "" }} verbose={verbose} />;
    case "step":
      return <div className="step"><span>{e.text}</span>{verbose && e.command && <code>{e.command}</code>}</div>;
    case "took":
      return <div className="end took">✻ {e.text}</div>;
    case "recap":
      return <div className="info recap"><b>Recap</b> {e.text}</div>;
    case "ok":
      return <div className="end">{e.text}</div>;
    case "bad":
      return <div className="end bad">{e.text}</div>;
    case "info":
      return <div className="info">{e.text}</div>;
    case "out":
      return <div className="out">{e.text.split("\n").map((l, i) => <LogLine key={i} line={l} />)}</div>;
  }
});

export const Transcript = memo(function Transcript({ entries, verbose, atWork = "" }: { entries: Entry[]; verbose: boolean; /** Names, one a line: a new list each time would draw it all again. */ atWork?: string }) {
  return <>{(verbose ? entries : condense(entries, atWork.split("\n"))).map((e, i) => <One key={i} entry={e} verbose={verbose} />)}</>;
});
