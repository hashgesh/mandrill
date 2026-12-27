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
const Prose = ({ text }: { text: string }) => (
  <Markdown
    remarkPlugins={[remarkGfm]}
    components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>, pre: ({ children }) => <Code>{children}</Code>, img: ({ alt }) => <em>{alt}</em>, table: ({ children }) => <div className="table"><table>{children}</table></div> }}
  >
    {text}
  </Markdown>
);

const LOG = /^\s*([\w-]+) › (.*)$/;

/** A line an agent's work printed: its name in its colour where the line starts with one. */
function LogLine({ line }: { line: string }) {
  const m = LOG.exec(line);
  if (m) return <div className="log"><Agent name={m[1]!} /><span>{m[2]}</span></div>;
  const named = agentsIn(line)?.[0] ?? AGENTS.find((a) => line.startsWith(`${a}: `));
  if (named && line.trimStart().startsWith(named)) return <div className="log"><Agent name={named} /><span>{line.trimStart().slice(named.length).replace(/^: /, "").trimStart()}</span></div>;
  const mark = /^\s*(✔|✘)/.exec(line)?.[1];
  return <div className="line" data-mark={mark}>{line || " "}</div>;
}

const One = memo(function One({ entry: e, verbose }: { entry: Entry; verbose: boolean }) {
  switch (e.kind) {
    case "user":
      return <div className="said user" data-shell={e.shell || undefined}>{e.text}</div>;
    case "answer":
      return <div className="said answer"><Prose text={e.text} /><Copy text={() => e.text} /></div>;
    case "ask":
      return <div className="said ask"><Prose text={e.text.replace(/^(Silverback asks \(\d+\/\d+\)): /, "**$1**\n\n")} /></div>;
    case "step":
      return <div className="step"><span>{e.text}</span>{verbose && e.command && <code>{e.command}</code>}</div>;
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

export const Transcript = memo(function Transcript({ entries, verbose }: { entries: Entry[]; verbose: boolean }) {
  return <>{(verbose ? entries : condense(entries)).map((e, i) => <One key={i} entry={e} verbose={verbose} />)}</>;
});
