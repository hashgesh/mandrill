import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ChangedFile, Changes, Project } from "../shared.js";
import { diffRows } from "./diff.js";

const { mandrill } = window;

/** What changed, file by file: the uncommitted changes, which can be committed here, or what a plan's branch adds. */

/** Files open by themselves until this many lines are shown. */
const OPEN_LINES = 600;
const SIGN = { same: " ", added: "+", removed: "−", hunk: "", note: "" } as const;

const Diff = memo(function Diff({ file: f }: { file: ChangedFile }) {
  if (f.patch === null) return <p className="nodiff">Not text, or too long to show.</p>;
  if (!f.patch) return <p className="nodiff">{f.status === "renamed" ? "Only its name changed." : f.status === "changed" ? "Only its mode changed." : "Empty."}</p>;
  return (
    <>
      <div className="diff">
        <div>
          {diffRows(f.patch).map((r, i) => (i > 0 || r.text) && (
            <div key={i} data-line={r.kind}>
              <i>{r.old}</i>
              <i>{r.new}</i>
              <b>{SIGN[r.kind]}</b>
              <code>{r.text || " "}</code>
            </div>
          ))}
        </div>
      </div>
      {f.more > 0 && <p className="nodiff">{f.more} more lines are not shown.</p>}
    </>
  );
});

function File({ file: f, open }: { file: ChangedFile; open: boolean }) {
  const [shown, setShown] = useState(open);
  const cut = f.path.lastIndexOf("/") + 1;
  return (
    <details className="file" open={shown} onToggle={(e) => setShown(e.currentTarget.open)}>
      <summary title={f.from === undefined ? f.path : `${f.from} → ${f.path}`}>
        <span className="path"><span>{f.path.slice(0, cut)}</span><b>{f.path.slice(cut)}</b></span>
        {f.status !== "changed" && <small>{f.status}</small>}
        {f.added > 0 && <span className="plus">+{f.added}</span>}
        {f.removed > 0 && <span className="minus">−{f.removed}</span>}
      </summary>
      {shown && <Diff file={f} />}
    </details>
  );
}

/** `plan`: that plan's branch instead of the uncommitted changes. `turn` changes when they may have. */
export const CHANGES = ["busy", "root"] as const;
export const ChangesView = memo(function ChangesView({ project, plan, turn, onChanged, onClose }: { project: Pick<Project, (typeof CHANGES)[number]>; plan: string | null; turn: number; onChanged: () => void; onClose: () => void }) {
  const [changes, setChanges] = useState<Changes | null>(null);
  const [problem, setProblem] = useState("");
  const [message, setMessage] = useState("");
  const [said, setSaid] = useState("");
  const [committing, setCommitting] = useState(false);
  const asked = useRef(0);
  const read = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const found = await mandrill.changes(plan ?? undefined);
      if (mine !== asked.current) return; // a later look is under way
      setChanges(found);
      setProblem("");
    } catch (err) {
      if (mine === asked.current) setProblem(reason(err));
    }
  }, [plan]);
  useEffect(() => void read(), [read, turn, project.root]);

  const files = changes?.files ?? [];
  const sum = (of: "added" | "removed") => files.reduce((n, f) => n + f[of], 0);
  let lines = 0;
  const busy = project.busy !== null;
  const commit = async () => {
    setCommitting(true);
    setSaid("");
    try {
      const id = await mandrill.commit({ message, files: files.map((f) => f.path) });
      setMessage("");
      setSaid(`Committed as ${id}.`);
      setProblem("");
    } catch (err) {
      setProblem(reason(err));
    }
    setCommitting(false);
    onChanged();
  };
  return (
    <section className="plan changes" aria-label="Changes">
      <header>
        <div>
          <h2>{plan ? "What the plan changes" : "Uncommitted changes"}</h2>
          <p className="facts">
            {plan && <span>mandrill/{plan}</span>}
            {files.length > 0 && (
              <>
                <span>{files.length} {files.length === 1 ? "file" : "files"}</span>
                <span className="plus">+{sum("added")}</span>
                <span className="minus">−{sum("removed")}</span>
              </>
            )}
          </p>
        </div>
        <button className="icon" onClick={onClose} aria-label="Hide the changes" title="Hide the changes">
          <svg viewBox="0 0 16 16" width="14" height="14"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </header>
      <div className="files">
        {files.map((f) => {
          const size = f.added + f.removed;
          const open = lines + size <= OPEN_LINES;
          if (open) lines += size;
          return <File key={f.path} file={f} open={open} />;
        })}
        {!!changes?.hidden && <p className="nodiff">{changes.hidden} more files are not listed.</p>}
        {changes && !files.length && !problem && <p className="none">{plan ? "The plan's branch changes nothing yet." : "Nothing is uncommitted."}</p>}
      </div>
      {(problem || said) && <p className={problem ? "told problem" : "told"} role="status">{problem || said}</p>}
      {!plan && files.length > 0 && (
        <form className="commit" onSubmit={(e) => (e.preventDefault(), void commit())}>
          <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Commit message" aria-label="Commit message" disabled={committing} />
          <button className="primary" disabled={busy || committing || !message.trim() || !!changes?.hidden} title={busy ? "Commit when the work is done" : changes?.hidden ? "Too many files to commit from here" : undefined}>
            {committing ? "Committing…" : `Commit ${files.length === 1 ? "1 file" : `${files.length} files`}`}
          </button>
        </form>
      )}
    </section>
  );
});

/** What the main process said went wrong, without Electron's words around it. */
const reason = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
