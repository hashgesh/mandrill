import "./styles.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { atWork } from "../../../src/tui/agents.js";
import { quietLabel, quietWorking, runningTool } from "../../../src/tui/condense.js";
import type { Bridge, Claude, Entry, PanelRow, Project, Tab, Update } from "../shared.js";
import { CHANGES, ChangesView } from "./changes.js";
import { AsideCard, Composer, Permit } from "./composer.js";
import { ago, took } from "./format.js";
import { AtWork, PLAN, PlanView } from "./graph.js";
import { Providers } from "./providers.js";
import { Question } from "./question.js";
import { SettingsWindow } from "./settings.js";
import { Mascot } from "./mascot.js";
import { wear } from "./themes.js";
import { StatusBar } from "./status.js";
import { Thought, Todo, Transcript, Writing } from "./talk.js";

declare global {
  interface Window {
    mandrill: Bridge;
  }
}
const { mandrill } = window;

const TABS: Tab[] = ["Status", "Config", "Usage", "Plan"];
const EXAMPLES = ["How does this project fit together?", "Fix the typo in the error message", "Add rate limiting to the public API", "Look over my changes"];

/** With more conversations than this there is a field to find one. */
const FIND_FROM = 8;
/** Cmd on a Mac, Ctrl elsewhere. */
const mod = (e: KeyboardEvent) => (mandrill.platform === "darwin" ? e.metaKey : e.ctrlKey);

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

function Start({ problem, claude, open, failed }: { problem: string; claude: Claude; open: (folder?: string) => void; failed: (problem: string) => void }) {
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => void mandrill.recent().then(setRecent), []);
  return (
    <main className="start">
      <Mascot height={216} />
      <h1>Mandrill</h1>
      <p>Say what you want, in a project or on this computer. In a project Mandrill plans it and checks the work.</p>
      <button className="primary" onClick={() => open()}>Open a folder</button>
      <button onClick={() => void mandrill.openHome().then((p) => p && failed(p), (e: Error) => failed(e.message))}>Set something up, without a project</button>
      <button className="quiet" onClick={() => void mandrill.openSettings()}>Settings</button>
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

/** The project as a part of the window needs it: the same object until one of these changes, so that part is not drawn again for the rest. */
function usePart<K extends keyof Project>(project: Project | null, keys: readonly K[]): Pick<Project, K> {
  return useMemo(() => project!, keys.map((k) => project?.[k]));
}

const SIDE = ["root", "name", "model", "busy", "permit", "plans", "sessions", "session", "graph", "graphShown"] as const;
const Sidebar = memo(function Sidebar({ project: p, open, now, done, update, onModel, onPanel, onPlan }: { project: Pick<Project, (typeof SIDE)[number]>; update: Update | null; done: number; open: () => void; now: number; onModel: () => void; onPanel: () => void; onPlan: (id: string) => void }) {
  const busy = p.busy !== null;
  const [find, setFind] = useState("");
  const wanted = find.trim().toLocaleLowerCase();
  const sessions = p.sessions.filter((s) => s.title.toLocaleLowerCase().includes(wanted));
  return (
    <aside className="side">
      <button className="project" onClick={open} title={`${p.root}\nOpen another folder`}>
        <Mascot height={52} working={busy && !p.permit} done={done} />
        <span><b>{p.name}</b><small>{p.root}</small></span>
      </button>
      <button className="new" disabled={busy} onClick={() => void mandrill.submit("/clear")}>New conversation</button>
      <div className="lists">
        {p.plans.length > 0 && (
          <section>
            <h2>Plans</h2>
            {p.plans.map((plan) => (
              <button key={plan.id} className="row" aria-current={p.graphShown && p.graph?.graph.id === plan.id} onClick={() => onPlan(plan.id)} title={plan.goal}>
                <i className="dot" data-status={planState(plan)} />
                <span>{plan.goal.split("\n")[0]}</span>
                <small>{plan.done === null ? "new" : `${plan.passed}/${plan.nodes}`}</small>
              </button>
            ))}
          </section>
        )}
        <section>
          <h2>Conversations</h2>
          {p.sessions.length > FIND_FROM && <input className="find" type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find one" aria-label="Find a conversation" />}
          {sessions.map((s) => (
            <button key={s.id} className="row" aria-current={s.id === p.session} disabled={busy && s.id !== p.session} onClick={() => s.id !== p.session && void mandrill.submit(`/resume ${s.id}`)} title={s.title}>
              <span>{s.title}</span>
              <small>{ago(now - s.updatedAt)}</small>
            </button>
          ))}
          {sessions.length === 0 && wanted && <p>No conversation is called that.</p>}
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
        <button onClick={onPanel} title="Setup and usage">Status</button>
        <button onClick={() => void mandrill.openSettings()} title={mandrill.platform === "darwin" ? "⌘," : "ctrl+,"}>Settings</button>
      </footer>
    </aside>
  );
});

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

function Panel({ tab, verbose, onTab, onModel, onProviders, onClose }: { tab: Tab; verbose: boolean; onTab: (t: Tab) => void; onModel: () => void; onProviders: () => void; onClose: () => void }) {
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
          <span><button onClick={onProviders}>Model providers</button> <button onClick={onModel}>Choose the model</button></span>
        </div>
      )}
      <PanelBody rows={tab === "Config" ? rows.filter((r) => r.kind !== "set") : rows} />
    </dialog>
  );
}

/** Takes files dropped from outside; `onDrop` gets them. */
function Drop({ onDrop, children, ...rest }: { onDrop: (files: File[]) => void; children: React.ReactNode; className?: string; "data-plan"?: true }) {
  const [over, setOver] = useState(false);
  const files = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");
  return (
    <div
      {...rest}
      className={`${rest.className ?? ""} drop`}
      data-over={over || undefined}
      onDragOver={(e) => files(e) && (e.preventDefault(), setOver(true))}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOver(false)}
      onDrop={(e) => {
        if (!files(e)) return;
        e.preventDefault();
        setOver(false);
        onDrop([...e.dataTransfer.files]);
      }}
    >
      {children}
    </div>
  );
}

function App() {
  const [project, setProject] = useState<Project | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [claude, setClaude] = useState<Claude>({ state: "ready", share: null });
  const [tab, setTab] = useState<Tab | null>(null);
  const [providers, setProviders] = useState(false);
  const [update, setUpdate] = useState<Update | null>(null);
  const [problem, setProblem] = useState("");
  const [text, setText] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  // Whether the end is out of sight, for the button that goes there.
  const [away, setAway] = useState(false);
  // What the pane beside the conversation shows in place of the plan: null, the uncommitted changes, or a plan's.
  const [changes, setChanges] = useState<{ plan: string | null } | null>(null);
  const [changed, setChanged] = useState(0);
  const [turn, setTurn] = useState(0);
  const look = useCallback(() => setTurn((n) => n + 1), []);
  // Work that ended well, counted: the mascot smiles at it.
  const [done, setDone] = useState(0);
  const wasBusy = useRef(false);
  useEffect(() => {
    const busy = !!project?.busy;
    if (wasBusy.current && !busy && entries.at(-1)?.kind !== "bad") setDone((n) => n + 1);
    wasBusy.current = busy;
  }, [project?.busy, entries]);

  useEffect(() => {
    mandrill.onProject((news) => setProject((p) => ({ ...p, ...news }) as Project));
    mandrill.onSaid((s) => setEntries((all) => [...all.slice(0, s.from), ...s.entries]));
    mandrill.onPanel(setTab);
    mandrill.onDraft((draft) => setText((t) => (t.trim() ? `${draft}\n${t}` : draft)));
    mandrill.onProviders(() => setProviders(true));
    mandrill.onUpdate(setUpdate);
    mandrill.onClaude(setClaude);
  }, []);
  // Work changes files as it goes and commands when they end; anything may while the user is elsewhere.
  useEffect(() => {
    const timer = setTimeout(look, 600);
    return () => clearTimeout(timer);
  }, [project?.root, project?.isRepo, project?.busy, entries, look]);
  useEffect(() => {
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [look]);
  useEffect(() => void mandrill.changed().then(setChanged, () => setChanged(0)), [turn]);
  useEffect(() => setChanges(null), [project?.root]);
  // A plan or a change that starts to show itself takes the pane back.
  useEffect(() => void (project?.graphShown && setChanges(null)), [project?.graphShown]);
  const latest = useRef({ project, tab: tab ?? providers, text });
  latest.current = { project, tab: tab ?? providers, text };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { project: p, tab, text } = latest.current;
      if (!p || tab) return;
      if (e.key === "Escape") {
        if (p.aside !== null) void mandrill.showAside(null);
        else if (p.busy) void mandrill.interrupt();
        else if (text) setText("");
        else void mandrill.leave();
      } else if (e.ctrlKey && e.key === "g") void mandrill.showGraph(!p.graphShown);
      else if (mod(e) && !e.shiftKey && e.key === "d") setChanges((c) => (c ? null : { plan: null }));
      else if (e.ctrlKey && e.key === "o") void mandrill.setVerbose(!p.verbose);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Another conversation starts at its end.
  useLayoutEffect(() => {
    atEnd.current = true;
    setAway(false);
  }, [project?.root, project?.session]);
  // Stays at the end while the user is there; reading further up is left alone.
  useLayoutEffect(() => {
    if (atEnd.current) scroller.current?.scrollTo(0, scroller.current.scrollHeight);
  }, [entries, project]);
  // Also when it gets another size, as when the pane beside it opens.
  const opened = project !== null;
  useEffect(() => {
    if (!opened) return;
    const el = scroller.current!;
    const watch = new ResizeObserver(() => atEnd.current && el.scrollTo(0, el.scrollHeight));
    watch.observe(el);
    return () => watch.disconnect();
  }, [opened]);
  useEffect(() => {
    if (entries.at(-1)?.kind === "user") {
      atEnd.current = true;
      scroller.current?.scrollTo(0, scroller.current.scrollHeight);
    }
  }, [entries]);

  const open = useCallback((folder?: string) => void mandrill.open(folder).then((p) => p !== null && setProblem(p), (e: Error) => setProblem(e.message)), []);
  const moving = !!project && (project.busy !== null || Object.values(project.graph?.state?.nodes ?? {}).some((n) => n.status === "running"));
  const now = useNow(moving);
  const side = usePart(project, SIDE);
  const planned = usePart(project, PLAN);
  const place = usePart(project, CHANGES);
  const pickModel = useCallback(() => {
    setTab(null);
    setText("/model ");
  }, []);
  const openOther = useCallback(() => open(), [open]);
  const showStatus = useCallback(() => setTab("Status"), []);
  const showPlanOf = useCallback((id: string) => (setChanges(null), void mandrill.showPlan(id)), []);
  const runPlan = useCallback((id: string) => void mandrill.submit(`/run ${id}`), []);
  const mergePlan = useCallback((id: string) => void mandrill.submit(`/merge ${id}`), []);
  const changesOf = useCallback((plan: string) => setChanges({ plan }), []);
  const hidePlan = useCallback(() => void mandrill.showGraph(false), []);
  const hideChanges = useCallback(() => setChanges(null), []);
  if (!project) return <Drop onDrop={(files) => void mandrill.openDropped(files).then((p) => p !== null && setProblem(p))}><Start problem={problem} claude={claude} open={open} failed={setProblem} /></Drop>;

  // Other providers' models, named <provider>/<id>, do without it.
  // Nor does work without the internet, with a model at hand.
  const offline = project.standIn.model !== null && (project.standIn.chosen || claude.state === "failed");
  const waiting = claude.state !== "ready" && !project.model.includes("/") && !offline;
  const showPlan = project.graphShown && project.graph !== null && !changes;
  // With verbose off the conversation itself shows the file or command an agent is at.
  const quiet = !project.verbose && !showPlan;
  const at = atWork(quiet ? quietWorking(project.working) : project.working, project.crew);
  const running = project.busy && project.steers && !project.writing.trim() ? runningTool(project.busy.label, project.permit !== null) : null;
  const mention = async (files: File[]) => {
    const found = await mandrill.dropped(files);
    setProblem(found.length ? "" : "Only files in this project can be mentioned.");
    if (found.length) setText((t) => `${t}${t && !/\s$/.test(t) ? " " : ""}${found.map((f) => `@${f}`).join(" ")} `);
  };
  return (
    <Drop className="app" data-plan={showPlan || changes ? true : undefined} onDrop={(files) => void mention(files)}>
      <Sidebar project={side} open={openOther} now={now} done={done} update={update} onModel={pickModel} onPanel={showStatus} onPlan={showPlanOf} />
      <main className="talk">
        <div className="bar">
          {problem && <span className="problem">{problem}</span>}
          {changed > 0 && !(changes && !changes.plan) && <button onClick={() => setChanges({ plan: null })} title={mandrill.platform === "darwin" ? "⌘D" : "ctrl+d"}>Changes <small>{changed}</small></button>}
          {project.graph && !showPlan && <button onClick={() => (setChanges(null), void mandrill.showGraph(true))} title="ctrl+g">Show plan</button>}
        </div>
        <div className="scroll" ref={scroller} onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; setAway(!atEnd.current); }}>
          {entries.length ? (
            <div className="column">
              <Transcript entries={entries} verbose={project.verbose} atWork={project.busy && !project.writing.trim() && !running ? at.names.map((n) => n.name).join("\n") : ""} />
              {running && <Transcript entries={[running]} verbose={project.verbose} />}
              {project.writing.trim() && <Writing text={project.writing} />}
              {project.busy && !running && !project.writing.trim() && project.thought.trim() && <Thought text={project.thought} verbose={project.verbose} />}
              {project.queued.map((q, i) => <div key={i} className="said user waits" title={project.steers ? "Mandrill takes this up after its next step" : "This waits until the work is done"}>{q}</div>)}
              {project.recapping && <div className="info recap"><b>Recap</b> …</div>}
              {project.queued.length > 0 && project.busy && (
                <div className="queued">
                  <span>{project.hurries ? "Queued" : "Queued until this is done"}</span>
                  {project.hurries && <button title="Stop what Mandrill is at and send it (ctrl+enter)" onClick={() => void mandrill.sendNow()}>Send now</button>}
                  <button title="Take it back into the input (↑)" onClick={() => void mandrill.takeBack()}>Edit</button>
                </div>
              )}
            </div>
          ) : (
            <div className="empty">
              <Mascot height={216} working={project.busy !== null} done={done} />
              <h1>What should happen in {project.name}?</h1>
              <div>{EXAMPLES.map((e) => <button key={e} onClick={() => setText(e)}>{e}</button>)}</div>
            </div>
          )}
        </div>
        <div className="column foot">
          {away && entries.length > 0 && <button className="latest" onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight })}>Go to the latest</button>}
          {waiting && <GetClaude claude={claude} />}
          {!project.isRepo && (
            <div className="notice">
              <span>This folder is not a git repository: work is done here directly, without plans, checks or a review.</span>
              <button disabled={project.busy !== null} onClick={() => void mandrill.submit("!git init")}>Make it one</button>
            </div>
          )}
          {project.busy && (
            <div className="work" role="status">
              {!at.names.length && <i className="pulse" />}
              <AtWork names={at.names} />
              <span>{at.doing ?? (project.busy.label === "run" ? "running the plan" : quiet ? quietLabel(project.busy.label) : project.busy.label)}</span>
              <time>{took(now - project.busy.since)}</time>
            </div>
          )}
          {project.todo.length > 0 && !project.permit && <Todo items={project.todo} />}
          {project.aside !== null && <AsideCard asides={project.asides} at={project.aside} />}
          {project.permit ? <Permit key={project.permit.since} permit={project.permit} /> : project.asking ? <Question key={project.asking.id} asked={project.asking} working={project.busy !== null} /> : <Composer project={project} waiting={waiting} text={text} setText={setText} onChanges={changed > 0 && !changes ? () => setChanges({ plan: null }) : null} />}
          <StatusBar bar={project.bar} />
        </div>
      </main>
      {showPlan && <PlanView project={planned} waiting={waiting} now={now} onRun={runPlan} onChanges={changesOf} onMerge={mergePlan} onClose={hidePlan} />}
      {changes && <ChangesView key={changes.plan ?? ""} project={place} plan={changes.plan} turn={turn} onChanged={look} onClose={hideChanges} />}
      {tab && <Panel tab={tab} verbose={project.verbose} onTab={setTab} onModel={pickModel} onProviders={() => (setTab(null), setProviders(true))} onClose={() => setTab(null)} />}
      {providers && <Providers onModels={(name) => (setProviders(false), setText(`/model ${name}/`))} onClose={() => setProviders(false)} />}
    </Drop>
  );
}

document.documentElement.dataset.platform = mandrill.platform;
mandrill.onTheme(wear);
const root = document.getElementById("root")!;
const [page, section] = location.hash.slice(1).split("/");
// Drawn at once, as what the app sends does not wait; seen once it has its colours.
root.style.visibility = "hidden";
void mandrill.themes().then(({ themes, now }) => wear(themes.find((t) => t.id === now)!)).catch(() => {}).finally(() => root.style.removeProperty("visibility"));
createRoot(root).render(page === "settings" ? <SettingsWindow first={section} /> : <App />);
