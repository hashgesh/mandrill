import "./styles.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { activeAgents } from "../../../src/tui/agents.js";
import type { Bridge, Claude, Entry, PanelRow, Project, Tab, Update } from "../shared.js";
import { Composer, Permit } from "./composer.js";
import { ago, took } from "./format.js";
import { Agent, PlanView } from "./graph.js";
import { Mascot } from "./mascot.js";
import { Transcript } from "./talk.js";

declare global {
  interface Window {
    mandrill: Bridge;
  }
}
const { mandrill } = window;

const TABS: Tab[] = ["Status", "Config", "Usage", "Plan"];
const EXAMPLES = ["How does this project fit together?", "Fix the typo in the error message", "Add rate limiting to the public API", "Look over my changes"];

/** Redraws each second while something runs, for the running times. */
function useNow(moving: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!moving) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [moving]);
  return now;
}

function GetClaude({ claude }: { claude: Claude }) {
  if (claude.state === "ready") return null;
  return (
    <div className="notice" role="status">
      {claude.state === "getting" ? (
        <>
          <span>Getting Claude Code from Anthropic, which the agents run on. This is needed once.</span>
          <progress max={1} value={claude.share ?? undefined} aria-label="Downloaded" />
        </>
      ) : (
        <>
          <span>Could not get Claude Code, which the agents run on: {claude.reason}.</span>
          <button onClick={() => void mandrill.getClaude()}>Try again</button>
        </>
      )}
    </div>
  );
}

function Start({ problem, claude, open }: { problem: string; claude: Claude; open: (folder?: string) => void }) {
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => void mandrill.recent().then(setRecent), []);
  return (
    <main className="start">
      <Mascot scale={3} />
      <h1>Mandrill</h1>
      <p>Say what you want in a project. Mandrill answers, changes or plans it, and checks the work.</p>
      <button className="primary" onClick={() => open()}>Open a folder</button>
      {problem && <p className="problem">{problem}</p>}
      <GetClaude claude={claude} />
      {recent.length > 0 && (
        <nav aria-label="Opened before">
          {recent.map((f) => (
            <button key={f} onClick={() => open(f)}>
              <b>{f.split(/[\\/]/).at(-1)}</b>
              <span>{f}</span>
            </button>
          ))}
        </nav>
      )}
    </main>
  );
}

const MARK = { done: "passed", failed: "failed", running: "running", part: "blocked", fresh: "pending" } as const;
const planState = (p: Project["plans"][number]) => MARK[p.running ? "running" : p.done === null ? "fresh" : p.done ? "done" : p.failed ? "failed" : "part"];

function Sidebar({ project: p, open, now, done, update, onModel, onPanel }: { project: Project; update: Update | null; done: number; open: () => void; now: number; onModel: () => void; onPanel: () => void }) {
  const busy = p.busy !== null;
  return (
    <aside className="side">
      <button className="project" onClick={open} title={`${p.root}\nOpen another folder`}>
        <Mascot scale={1} working={busy && !p.permit} done={done} />
        <span><b>{p.name}</b><small>{p.root}</small></span>
      </button>
      <button className="new" disabled={busy} onClick={() => void mandrill.submit("/clear")}>New conversation</button>
      <div className="lists">
        {p.plans.length > 0 && (
          <section>
            <h2>Plans</h2>
            {p.plans.map((plan) => (
              <button key={plan.id} className="row" aria-current={p.graphShown && p.graph?.graph.id === plan.id} onClick={() => void mandrill.showPlan(plan.id)} title={plan.goal}>
                <i className="dot" data-status={planState(plan)} />
                <span>{plan.goal.split("\n")[0]}</span>
                <small>{plan.done === null ? "new" : `${plan.passed}/${plan.nodes}`}</small>
              </button>
            ))}
          </section>
        )}
        <section>
          <h2>Conversations</h2>
          {p.sessions.map((s) => (
            <button key={s.id} className="row" aria-current={s.id === p.session} disabled={busy && s.id !== p.session} onClick={() => s.id !== p.session && void mandrill.submit(`/resume ${s.id}`)} title={s.title}>
              <span>{s.title}</span>
              <small>{ago(now - s.updatedAt)}</small>
            </button>
          ))}
          {p.sessions.length === 0 && <p>What you say here is kept, so you can come back to it.</p>}
        </section>
      </div>
      {update && (
        <button className="update" onClick={() => void mandrill.update()} title={update.how === "install" ? "It is downloaded; quitting installs it too" : "Opens its page"}>
          <b>Mandrill {update.version}</b>
          <span>{update.how === "install" ? "Restart to update" : "Get it"}</span>
        </button>
      )}
      <footer>
        <button onClick={onModel} title="Choose the model the agents use">{p.model}</button>
        <button onClick={onPanel} title="Setup, settings, usage">Status</button>
      </footer>
    </aside>
  );
}

function PanelBody({ rows }: { rows: PanelRow[] }) {
  return (
    <div className="rows">
      {rows.map((r, i) => {
        switch (r.kind) {
          case "gap":
            return <hr key={i} />;
          case "head":
            return <h3 key={i}>{r.text}</h3>;
          case "text":
            return <pre key={i}>{r.text}</pre>;
          case "warn":
            return <p key={i} className="warn">{r.text}</p>;
          case "fact":
          case "set":
            return <div key={i} className="fact"><span>{r.label}</span><b>{r.value}</b></div>;
          case "bar":
            return <div key={i} className="fact bar"><span>{r.label}</span><meter min={0} max={1} value={r.share} /><b>{r.value}</b></div>;
        }
      })}
    </div>
  );
}

function Panel({ tab, verbose, onTab, onModel, onClose }: { tab: Tab; verbose: boolean; onTab: (t: Tab) => void; onModel: () => void; onClose: () => void }) {
  const [rows, setRows] = useState<PanelRow[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current!.showModal(), []);
  useEffect(() => void mandrill.panel(tab).then(setRows), [tab, verbose]);
  return (
    <dialog ref={dialog} className="panel" onClose={onClose} onMouseDown={(e) => e.target === dialog.current && onClose()} aria-label="Status">
      <header>
        <div role="tablist">{TABS.map((t) => <button key={t} role="tab" aria-selected={t === tab} onClick={() => onTab(t)}>{t}</button>)}</div>
        <button className="quiet" onClick={onClose}>Close</button>
      </header>
      {tab === "Config" && (
        <div className="settings">
          <label><input type="checkbox" checked={verbose} onChange={(e) => void mandrill.setVerbose(e.target.checked)} /> Show every tool call and command</label>
          <button onClick={onModel}>Choose the model</button>
        </div>
      )}
      <PanelBody rows={tab === "Config" ? rows.filter((r) => r.kind !== "set") : rows} />
    </dialog>
  );
}

function App() {
  const [project, setProject] = useState<Project | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [claude, setClaude] = useState<Claude>({ state: "ready", share: null });
  const [tab, setTab] = useState<Tab | null>(null);
  const [update, setUpdate] = useState<Update | null>(null);
  const [problem, setProblem] = useState("");
  const [text, setText] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  // Work that ended well, counted: the mascot smiles at it.
  const [done, setDone] = useState(0);
  const wasBusy = useRef(false);
  useEffect(() => {
    const busy = !!project?.busy;
    if (wasBusy.current && !busy && entries.at(-1)?.kind !== "bad") setDone((n) => n + 1);
    wasBusy.current = busy;
  }, [project?.busy, entries]);

  useEffect(() => {
    mandrill.onProject(setProject);
    mandrill.onSaid((s) => setEntries((all) => [...all.slice(0, s.from), ...s.entries]));
    mandrill.onPanel(setTab);
    mandrill.onUpdate(setUpdate);
    mandrill.onClaude(setClaude);
  }, []);
  const latest = useRef({ project, tab, text });
  latest.current = { project, tab, text };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { project: p, tab, text } = latest.current;
      if (!p || tab) return;
      if (e.key === "Escape") {
        if (p.busy) void mandrill.interrupt();
        else if (text) setText("");
        else void mandrill.leave();
      } else if (e.ctrlKey && e.key === "g") void mandrill.showGraph(!p.graphShown);
      else if (e.ctrlKey && e.key === "o") void mandrill.setVerbose(!p.verbose);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Stays at the end while the user is there; reading further up is left alone.
  useLayoutEffect(() => {
    if (atEnd.current) scroller.current?.scrollTo(0, scroller.current.scrollHeight);
  }, [entries, project]);
  useEffect(() => {
    if (entries.at(-1)?.kind === "user") {
      atEnd.current = true;
      scroller.current?.scrollTo(0, scroller.current.scrollHeight);
    }
  }, [entries]);

  const open = useCallback((folder?: string) => void mandrill.open(folder).then((p) => p !== null && setProblem(p), (e: Error) => setProblem(e.message)), []);
  const moving = !!project && (project.busy !== null || Object.values(project.graph?.state?.nodes ?? {}).some((n) => n.status === "running"));
  const now = useNow(moving);
  if (!project) return <Start problem={problem} claude={claude} open={open} />;

  const pickModel = () => {
    setTab(null);
    setText("/model ");
  };
  const atWork = project.busy ? [...new Set([...project.crew, ...activeAgents({ ...project.phases, "": project.planPhase ?? "" })])] : [];
  // Other providers' models, named <provider>/<id>, do without it.
  const waiting = claude.state !== "ready" && !project.model.includes("/");
  const showPlan = project.graphShown && project.graph !== null;
  return (
    <div className="app" data-plan={showPlan || undefined}>
      <Sidebar project={project} open={() => open()} now={now} done={done} update={update} onModel={pickModel} onPanel={() => setTab("Status")} />
      <main className="talk">
        <div className="bar">
          {problem && <span className="problem">{problem}</span>}
          {project.graph && !showPlan && <button onClick={() => void mandrill.showGraph(true)} title="ctrl+g">Show plan</button>}
        </div>
        <div className="scroll" ref={scroller} onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
          {entries.length ? (
            <div className="column"><Transcript entries={entries} verbose={project.verbose} /></div>
          ) : (
            <div className="empty">
              <Mascot scale={3} working={project.busy !== null} done={done} />
              <h1>What should happen in {project.name}?</h1>
              <div>{EXAMPLES.map((e) => <button key={e} onClick={() => setText(e)}>{e}</button>)}</div>
            </div>
          )}
        </div>
        <div className="column foot">
          {waiting && <GetClaude claude={claude} />}
          {!project.isRepo && (
            <div className="notice">
              <span>This folder is not a git repository, and Mandrill keeps every change in git.</span>
              <button disabled={project.busy !== null} onClick={() => void mandrill.submit("!git init")}>Start one here</button>
            </div>
          )}
          {project.busy && (
            <div className="work" role="status">
              <i className="pulse" />
              {atWork.map((a) => <Agent key={a} name={a} />)}
              <span>{project.busy.label === "run" ? "running the plan" : project.busy.label}</span>
              <time>{took(now - project.busy.since)}</time>
            </div>
          )}
          {project.permit ? <Permit key={project.permit.since} permit={project.permit} /> : <Composer project={project} waiting={waiting} text={text} setText={setText} />}
        </div>
      </main>
      {showPlan && <PlanView project={project} waiting={waiting} now={now} onRun={(id) => void mandrill.submit(`/run ${id}`)} onClose={() => void mandrill.showGraph(false)} />}
      {tab && <Panel tab={tab} verbose={project.verbose} onTab={setTab} onModel={pickModel} onClose={() => setTab(null)} />}
    </div>
  );
}

document.documentElement.dataset.platform = mandrill.platform;
createRoot(document.getElementById("root")!).render(<App />);
