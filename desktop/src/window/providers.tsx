import { useEffect, useRef, useState } from "react";
import type { ProviderEdit, ProviderView } from "../shared.js";

const { mandrill } = window;

const KEY = { env: "key from the environment", saved: "key saved", missing: "no key yet", none: "needs no key" } as const;

function Form({ of, onDone }: { of: ProviderView | null; onDone: (saved: string | null) => void }) {
  const [edit, setEdit] = useState<ProviderEdit>({ name: of?.name ?? "", baseUrl: of?.baseUrl ?? "", api: of?.api ?? "chat", needsKey: of?.needsKey ?? true, key: "" });
  const [problem, setProblem] = useState("");
  const change = (c: Partial<ProviderEdit>) => (setProblem(""), setEdit((e) => ({ ...e, ...c })));
  const save = async () => {
    const wrong = await mandrill.saveProvider(edit).catch((e: Error) => e.message);
    if (wrong) setProblem(wrong);
    else onDone(edit.name.trim().toLowerCase());
  };
  return (
    <form className="provider" onSubmit={(e) => (e.preventDefault(), void save())}>
      <h3>{of ? of.name : "A new provider"}</h3>
      {!of && <label>Name<input autoFocus value={edit.name} onChange={(e) => change({ name: e.target.value })} placeholder="my-server" spellCheck={false} /></label>}
      {of?.fixed ? <p>{of.baseUrl}</p> : (
        <>
          <label>Address<input autoFocus={!!of} value={edit.baseUrl} onChange={(e) => change({ baseUrl: e.target.value })} placeholder="http://localhost:8000/v1" spellCheck={false} /></label>
          <label>API<select value={edit.api} onChange={(e) => change({ api: e.target.value as ProviderEdit["api"] })}><option value="chat">Chat completions (most servers)</option><option value="responses">Responses</option></select></label>
          <label className="check"><input type="checkbox" checked={edit.needsKey} onChange={(e) => change({ needsKey: e.target.checked })} /> It needs an API key</label>
        </>
      )}
      {edit.needsKey && <label>API key<input type="password" autoComplete="off" autoFocus={!!of?.fixed} value={edit.key} onChange={(e) => change({ key: e.target.value })} placeholder={of && (of.key === "saved" || of.key === "env") ? "There is one; type another to replace it" : "Stays on this computer"} /></label>}
      {problem && <p className="problem" role="alert">{problem}</p>}
      <div className="buttons"><button className="primary">Save</button><button type="button" onClick={() => onDone(null)}>Back</button></div>
    </form>
  );
}

/** The providers beside Claude: which there are, whether they answer, their addresses and keys. */
export function ProviderList({ onModels }: { onModels?: (name: string) => void }) {
  const [views, setViews] = useState<ProviderView[]>([]);
  const [form, setForm] = useState<{ of: ProviderView | null } | null>(null);
  const [tried, setTried] = useState<Record<string, { ok: boolean; said: string } | null>>({});
  const [problem, setProblem] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const read = () => void mandrill.providers().then(setViews);
  useEffect(read, []);
  const tryIt = async (name: string) => {
    setTried((t) => ({ ...t, [name]: null }));
    const said = await mandrill.testProvider(name).catch((e: Error) => ({ ok: false, said: e.message }));
    setTried((t) => ({ ...t, [name]: said }));
  };
  const remove = async (name: string) => {
    if (removing !== name) return setRemoving(name);
    setRemoving(null);
    setProblem(await mandrill.removeProvider(name));
    setTried(({ [name]: _gone, ...others }) => others);
    read();
  };
  return form ? (
    <Form of={form.of} onDone={(saved) => { setForm(null); read(); if (saved) void tryIt(saved); }} />
      ) : (
        <div className="rows providers">
          <p>Beside Claude, for all your projects.</p>
          {problem && <p className="problem">{problem}</p>}
          <ul>
            {views.map((v) => {
              const said = tried[v.name];
              return (
                <li key={v.name}>
                  <span><b>{v.name}</b><small>{v.baseUrl}</small><small data-key={v.key}>{KEY[v.key]}{said === null ? " · trying…" : said ? <em data-ok={said.ok}> · {said.said}</em> : null}</small></span>
                  <button onClick={() => setForm({ of: v })}>{v.key === "missing" ? "Add key" : "Change"}</button>
                  <button onClick={() => void tryIt(v.name)}>Try</button>
                  {onModels && <button onClick={() => onModels(v.name)}>Models</button>}
                  {(!v.builtIn || v.key === "saved") && <button onClick={() => void remove(v.name)}>{removing === v.name ? "Sure?" : "Remove"}</button>}
                </li>
              );
            })}
          </ul>
          <button className="primary" onClick={() => setForm({ of: null })}>Add a provider</button>
        </div>
  );
}

export function Providers({ onModels, onClose }: { onModels: (name: string) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current!.showModal(), []);
  return (
    <dialog ref={dialog} className="panel" onClose={onClose} onMouseDown={(e) => e.target === dialog.current && onClose()} aria-label="Model providers">
      <header>
        <h2>Model providers</h2>
        <button className="quiet" onClick={onClose}>Close</button>
      </header>
      <ProviderList onModels={onModels} />
    </dialog>
  );
}
