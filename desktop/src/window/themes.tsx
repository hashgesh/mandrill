import { useCallback, useEffect, useState } from "react";
import { COLOR_WORDS, COLORS, cssOf, hardToRead, themeOf, USUAL_THEME, type ColorName, type Theme } from "../../../src/core/theme.js";
import type { ThemesOf } from "../shared.js";

const { mandrill } = window;

let worn: string[] = [];
/** Puts a theme on this window; the usual one is what the style sheet says. */
export function wear(theme: Theme): void {
  const { style } = document.documentElement;
  for (const name of worn) style.removeProperty(name);
  const css = cssOf(theme);
  worn = Object.keys(css);
  for (const [name, value] of Object.entries(css)) style.setProperty(name, value);
}

/** These have no place in this app; the terminal shows them. */
const DOTS: ColorName[] = ["accent", "running", "passed", "failed", "warning"];

function Card({ theme: t, on, pick }: { theme: Theme; on: boolean; pick: () => void }) {
  const c = t.colors;
  return (
    <button className="theme" role="radio" aria-checked={on} onClick={pick}>
      <span className="look" style={{ background: c.ground, color: c.text }}>
        <i style={{ background: c.surface }}><b style={{ background: c.accent }} /></i>
        <span>{DOTS.map((d) => <b key={d} style={{ background: c[d] }} />)}</span>
      </span>
      <span>{t.name}{t.id === USUAL_THEME && <small>light or dark, as your system is</small>}{t.own && <small>yours</small>}</span>
    </button>
  );
}

/** The section Look of the settings: a click puts a theme on every window and the terminal; one's own is made from any of them. */
export function ThemePicker({ seen }: { seen: unknown }) {
  const [of, setOf] = useState<ThemesOf | null>(null);
  const [draft, setDraft] = useState<Theme | null>(null);
  const [problem, setProblem] = useState("");
  const read = useCallback(() => void mandrill.themes().then(setOf), []);
  useEffect(() => {
    return () => void mandrill.tryTheme(null); // what was not saved is taken off again
  }, []);
  useEffect(read, [seen]); // the settings were read again: another window may have changed them
  const said = (what: Promise<string | null>) => void what.catch((e: Error) => e.message).then((wrong) => (setProblem(wrong ?? ""), read()));
  const use = (id: string) => said(mandrill.saveSetting({ scope: "user", path: "theme", value: id }).then((r) => (r.ok ? "" : r.said)));
  const change = (next: Theme) => {
    setDraft(next);
    void mandrill.tryTheme(next);
  };
  if (!of) return null;
  const now = of.themes.find((t) => t.id === of.now)!;
  if (draft)
    return (
      <form className="paints" onSubmit={(e) => {
        e.preventDefault();
        void mandrill.saveTheme(draft).then((wrong) => (setProblem(wrong), wrong || (setDraft(null), read())), (err: Error) => setProblem(err.message));
      }}>
        <label>Name<input type="text" value={draft.name} maxLength={40} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
        {COLORS.map((c) => (
          <label key={c}>
            <span>{COLOR_WORDS[c].label}<small>{COLOR_WORDS[c].help}</small></span>
            <code>{draft.colors[c]}</code>
            <input type="color" value={draft.colors[c]} onChange={(e) => change({ ...draft, colors: { ...draft.colors, [c]: e.target.value } })} />
          </label>
        ))}
        {hardToRead(draft.colors) && <p className="hard" role="status">{hardToRead(draft.colors)}</p>}
        {problem && <p className="problem" role="alert">{problem}</p>}
        <div>
          <button className="primary" type="submit">Save and use it</button>
          <button type="button" onClick={() => (setDraft(null), setProblem(""), void mandrill.tryTheme(null))}>Cancel</button>
        </div>
      </form>
    );
  return (
    <>
      <p className="hint">For this app and mandrill in the terminal, which keeps the background it has.</p>
      <div className="themes" role="radiogroup" aria-label="Theme">
        {of.themes.map((t) => <Card key={t.id} theme={t} on={t.id === of.now} pick={() => use(t.id)} />)}
      </div>
      {problem && <p className="problem" role="alert">{problem}</p>}
      <div className="more">
        <button onClick={() => change(now.own ? now : { ...themeOf(now, "draft"), name: `My ${now.name}` })}>{now.own ? `Change ${now.name}` : `Make your own from ${now.name}`}</button>
        <button onClick={() => said(mandrill.addTheme())}>Add a theme file…</button>
        {now.own && <button onClick={() => void mandrill.showThemeFile(now.id)}>Show its file</button>}
        {now.own && <button className="quiet" onClick={() => said(mandrill.removeTheme(now.id))}>Remove</button>}
      </div>
    </>
  );
}
