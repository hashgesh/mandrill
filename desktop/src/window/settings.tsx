import { useCallback, useEffect, useMemo, useState } from "react";
import type { Scope, SettingsOf, SettingView, Value } from "../shared.js";
import { ThemePicker } from "./themes.js";
import { ProviderList } from "./providers.js";

const { mandrill } = window;

const same = (a: Value | null, b: Value | null) => JSON.stringify(a) === JSON.stringify(b);
const lines = (v: Value | null) => (Array.isArray(v) ? v.join("\n") : v === null ? "" : String(v));
const words = (v: Value | null) => (v === null || (Array.isArray(v) && !v.length) ? "nothing" : Array.isArray(v) ? v.join(", ") : v === true ? "on" : v === false ? "off" : String(v));

/** Typed text is saved when the field is left or enter is pressed, and only when it changed. */
function Typed({ view: v, value, save, id }: { view: SettingView; value: Value | null; save: (v: Value | null) => void; id: string }) {
  const [text, setText] = useState(lines(value));
  useEffect(() => setText(lines(value)), [lines(value)]);
  const done = () => {
    if (text === lines(value)) return;
    const t = text.trim();
    save(v.kind === "list" ? text.split("\n").map((l) => l.trim()).filter(Boolean) : !t ? null : v.kind === "number" && Number.isFinite(Number(t)) ? Number(t) : t);
  };
  const common = { id, value: text, spellCheck: false, onBlur: done, "aria-describedby": `${id}-help` };
  if (v.kind === "list") return <textarea {...common} rows={Math.min(8, Math.max(2, text.split("\n").length))} onChange={(e) => setText(e.target.value)} placeholder="One to a line" />;
  return (
    <input {...common} type={v.kind === "number" ? "number" : "text"} min={v.min} max={v.max} list={v.kind === "model" ? "models" : undefined}
      placeholder={v.kind === "number" && v.min !== undefined && v.max !== undefined ? `${v.min} to ${v.max}` : v.kind === "model" && v.path !== "model" ? (v.path.startsWith("network.") ? "none" : "the model for every agent") : v.kind === "file" ? "/path/to/company-ca.pem" : ""}
      onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && done()} />
  );
}

function Setting({ view: v, scope, project, save, said }: { view: SettingView; scope: Scope; project: string | null; save: (path: string, scope: Scope, v: Value | null) => void; said?: { ok: boolean; said: string } }) {
  const at: Scope = v.userOnly ? "user" : scope;
  const own = v[at];
  const shown = own ?? v.value;
  const id = `s-${v.path}`;
  const put = (value: Value | null) => save(v.path, at, value);
  // Another file, or a pick in this project, has the last word.
  const over = own !== null && !same(own, v.value) && !Array.isArray(own) ? (v.from === "picked" ? `In this project ${words(v.value)} was picked, which counts.` : `Here ${words(v.value)} counts, set ${v.from === "project" ? "by the project" : "by you"}.`) : "";
  return (
    <div className="setting" data-wide={v.kind === "list" || undefined}>
      <div>
        <label htmlFor={id}>{v.label}</label>
        <p id={`${id}-help`}>{v.help}{v.help && v.usual !== null ? ". " : ""}{v.usual !== null && <>Usually {words(v.usual)}.</>}</p>
        {over && <p className="over">{over}</p>}
        {said?.said && <p className={said.ok ? "over" : "problem"} role="alert">{said.said}</p>}
      </div>
      <div className="value">
        {v.kind === "yes" ? <input id={id} type="checkbox" role="switch" checked={shown === true} onChange={(e) => put(e.target.checked)} />
          : v.kind === "choice" ? <select id={id} value={String(shown)} onChange={(e) => put(e.target.value)}>{v.options!.map((o) => <option key={o}>{o}</option>)}</select>
          : <Typed key={at} view={v} value={shown} save={put} id={id} />}
        {v.kind === "file" && <button onClick={() => void mandrill.pickFile().then((f) => f && put(f))}>Choose…</button>}
        {own !== null && <button className="quiet" onClick={() => put(null)} title={at === "user" ? "Take back what you set" : `Take back what ${project} sets`}>Reset</button>}
      </div>
    </div>
  );
}

/** The window of the settings: every one of them, for the user or for the project it was opened from. */
export function SettingsWindow({ first }: { first?: string }) {
  const [of, setOf] = useState<SettingsOf | null>(null);
  const [scope, setScope] = useState<Scope>("user");
  const [section, setSection] = useState(first ?? "General");
  const [find, setFind] = useState("");
  const [said, setSaid] = useState<Record<string, { ok: boolean; said: string }>>({});
  const [reached, setReached] = useState<{ ok: boolean; said: string } | "trying" | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const read = useCallback(() => void mandrill.settings().then(setOf), []);
  useEffect(() => {
    read();
    mandrill.onSettings((wanted) => {
      if (wanted) setFind(""), setSection(wanted);
      read();
    });
    void mandrill.modelNames().then(setModels);
  }, []);
  const save = (path: string, at: Scope, value: Value | null) =>
    void mandrill.saveSetting({ scope: at, path, value }).catch((e: Error) => ({ ok: false, said: e.message })).then((r) => {
      setSaid((s) => ({ ...s, [path]: r }));
      if (path.startsWith("network.")) setReached(null);
      read();
    });
  const sections = useMemo(() => [...new Set(of?.views.map((v) => v.section))], [of]);
  if (!of) return null;
  const wanted = find.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const shown = of.views.filter((v) => (wanted.length ? wanted.every((w) => `${v.section} ${v.label} ${v.help} ${v.path}`.toLocaleLowerCase().includes(w)) : v.section === section));
  const at = of.project ? scope : "user";
  return (
    <div className="prefs">
      <nav aria-label="Settings">
        <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a setting" aria-label="Find a setting" autoFocus />
        {sections.map((s) => (
          <button key={s} className="row" aria-current={!wanted.length && s === section} onClick={() => (setFind(""), setSection(s))}>{s}</button>
        ))}
      </nav>
      <main>
        <header>
          <h1>{wanted.length ? "Found" : section}</h1>
          {of.project && (wanted.length > 0 || section !== "Look") && (
            <div className="scope" role="radiogroup" aria-label="Who it is for">
              {(["user", "project"] as const).map((k) => <button key={k} role="radio" aria-checked={scope === k} onClick={() => (setScope(k), setSaid({}))}>{k === "user" ? "For you, everywhere" : `For ${of.project}`}</button>)}
            </div>
          )}
        </header>
        {of.problem && <p className="problem">{of.problem}</p>}
        {!wanted.length && section === "Look" ? <ThemePicker seen={of} /> : shown.map((v) => <Setting key={v.path} view={v} scope={at} project={of.project} save={save} said={said[v.path]} />)}
        {!shown.length && !of.problem && <p className="none">No setting is called that.</p>}
        {!wanted.length && section === "Connection" && (
          <div className="try">
            <button disabled={reached === "trying"} onClick={() => (setReached("trying"), void mandrill.tryConnection().then(setReached, (e: Error) => setReached({ ok: false, said: e.message })))}>Try the connection</button>
            {reached && <span role="status" data-ok={reached === "trying" ? undefined : reached.ok}>{reached === "trying" ? "Trying…" : reached.said}</span>}
          </div>
        )}
        {!wanted.length && section === "General" && <section className="own"><h2>Model providers</h2><ProviderList /></section>}
      </main>
      <datalist id="models">{models.map((m) => <option key={m} value={m} />)}</datalist>
    </div>
  );
}
