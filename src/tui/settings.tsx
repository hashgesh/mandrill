import { Box, Text } from "ink";
import { readTyped, showValue, type Scope, type SettingView, type Value } from "../core/settings.js";
import { at, edit, insert, type EditorState } from "./editor.js";
import type { ScreenKey } from "./providers.js";
import { ACCENT, MUTED, STATUS_COLOR } from "./theme.js";

/** The /settings screen, in place of the input: every setting, for the user or for the project. Typing finds one. */

export interface SettingForm {
  view: SettingView;
  /** One line, or for a list one for each item and an empty one to add another. */
  lines: EditorState[];
  /** The line typed in; the one after the last saves a list. */
  picked: number;
}
export interface SettingsState {
  views: SettingView[];
  scope: Scope;
  /** The folder is no project, so everything is the user's. */
  plain: boolean;
  query: string;
  /** A row of rowsOf(). */
  picked: number;
  form: SettingForm | null;
  said: { ok: boolean; text: string } | null;
}

export type SettingsWish = { kind: "close" } | { kind: "providers" } | { kind: "try" } | { kind: "save"; path: string; scope: Scope; value: Value | null };

export const openSettings = (views: SettingView[], plain: boolean): SettingsState => ({ views, plain, scope: "user", query: "", picked: 0, form: null, said: null });

/** What is listed: the settings the typed words are found in, and the way to the providers. */
export function rowsOf(s: SettingsState): (SettingView | "providers")[] {
  const words = s.query.toLowerCase().split(/\s+/).filter(Boolean);
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const found = s.views.filter((v) => has(`${v.section} ${v.label} ${v.help} ${v.path}`));
  if (words.length) {
    // Those called that before those that only speak of it.
    const named = (v: SettingView) => `${v.label}\n${v.path}`.toLowerCase().includes(words.join(" "));
    return [...found.filter(named), ...(has("model providers api keys") ? (["providers"] as const) : []), ...found.filter((v) => !named(v))];
  }
  return [...found.filter((v) => v.section === "General"), "providers", ...found.filter((v) => v.section !== "General")];
}

/** The user's settings stay the user's, whichever scope is looked at. */
const scopeOf = (s: SettingsState, v: SettingView): Scope => (v.userOnly || s.plain ? "user" : s.scope);
const setIn = (s: SettingsState, v: SettingView): Value | null => v[scopeOf(s, v)];

export function settingsKey(s: SettingsState, ch: string, key: ScreenKey, models: string[] = []): { state: SettingsState; wish?: SettingsWish } {
  if (s.form) return inForm(s, s.form, ch, key, models);
  const calm = { ...s, said: null };
  const rows = rowsOf(s);
  const on = rows[s.picked];
  if (key.ctrl && ch === "c") return { state: calm, wish: { kind: "close" } };
  if (key.escape) return s.query ? { state: { ...calm, query: "", picked: 0 } } : { state: calm, wish: { kind: "close" } };
  if (key.upArrow || key.downArrow) return { state: { ...calm, picked: Math.min(rows.length - 1, Math.max(0, s.picked + (key.upArrow ? -1 : 1))) } };
  if (key.tab) return { state: s.plain ? calm : { ...calm, scope: s.scope === "user" ? "project" : "user" } };
  if (key.ctrl && ch === "t") return { state: calm, wish: { kind: "try" } };
  if (on && on !== "providers") {
    const save = (value: Value | null) => ({ state: calm, wish: { kind: "save", path: on.path, scope: scopeOf(s, on), value } as const });
    if (key.ctrl && ch === "r") return save(null);
    if (key.return) {
      if (on.kind === "yes") return save(on.value !== true);
      if (on.kind === "choice") return save(on.options![(on.options!.indexOf(String(on.value)) + 1) % on.options!.length]!);
      const value = setIn(s, on) ?? on.value;
      const lines = Array.isArray(value) ? [...value.map(at), at("")] : [at(showValue(value))];
      return { state: { ...calm, form: { view: on, lines, picked: lines.length - 1 } } };
    }
  } else if (on && key.return) return { state: calm, wish: { kind: "providers" } };
  if (key.backspace || key.delete) return { state: { ...calm, query: s.query.slice(0, -1), picked: 0 } };
  if (key.ctrl || key.meta || !ch || key.return) return { state: calm };
  return { state: { ...calm, query: s.query + ch.replace(/[\r\n\t]+/g, " "), picked: 0 } };
}

/** Models that go on from what is typed. */
const offers = (form: SettingForm, models: string[]): string[] => {
  const typed = form.lines[0]!.text.trim().toLowerCase();
  return form.view.kind === "model" ? models.filter((m) => m.toLowerCase().includes(typed) && m.toLowerCase() !== typed) : [];
};

function inForm(s: SettingsState, form: SettingForm, ch: string, key: ScreenKey, models: string[]): { state: SettingsState; wish?: SettingsWish } {
  const to = (change: Partial<SettingForm>) => ({ state: { ...s, said: null, form: { ...form, ...change } } });
  const { view, lines, picked } = form;
  const list = view.kind === "list";
  const text = lines.map((l) => l.text).join("\n");
  const save = { state: s, wish: { kind: "save", path: view.path, scope: scopeOf(s, view), value: readTyped(view.kind, text) } as const };
  if (key.escape || (key.ctrl && ch === "c")) return { state: { ...s, form: null, said: null } };
  if (key.tab) {
    const [first] = offers(form, models);
    return first ? to({ lines: [at(first)] }) : { state: s };
  }
  if (!list) {
    if (key.return) return save;
  } else {
    if (key.upArrow) return to({ picked: Math.max(0, picked - 1) });
    if (key.downArrow) return to({ picked: Math.min(lines.length, picked + 1) });
    if (key.return) return picked >= lines.length || (picked === lines.length - 1 && !lines[picked]!.text.trim()) ? save : to({ picked: picked + 1 });
  }
  const line = lines[picked];
  if (!line) return { state: s };
  // Pasted lines are items of their own.
  const [first, ...more] = key.ctrl || key.meta ? [] : ch.split(/\r\n?|\n/);
  const changed = edit(line, ch, key) ?? (first !== undefined && (first || more.length) ? insert(line, list ? first : ch.replace(/[\r\n]+/g, "")) : null);
  if (!changed) return { state: s };
  const next = [...lines.slice(0, picked), changed, ...(list ? more.map(at) : []), ...lines.slice(picked + 1)];
  if (list && next.at(-1)!.text) next.push(at(""));
  return to({ lines: next, picked: picked + (list ? more.length : 0) });
}

export const settingsPaste = (s: SettingsState, text: string): SettingsState => settingsKey(s, text.trim(), {}).state;

const FROM = { usual: "", user: "you", project: "this project", picked: "picked here" };

function Line({ line, on, width }: { line: EditorState; on: boolean; width: number }) {
  const from = Math.max(0, line.cursor - width + 1);
  return (
    <Text wrap="truncate-end">
      <Text color={ACCENT}>{on ? "❯ " : "  "}</Text>
      {on ? <>{line.text.slice(from, line.cursor)}<Text inverse>{line.text[line.cursor] ?? " "}</Text>{line.text.slice(line.cursor + 1, from + width)}</> : line.text.slice(0, width)}
    </Text>
  );
}

export function Settings({ state: s, width, height, models = [] }: { state: SettingsState; width: number; height: number; models?: string[] }) {
  const { form } = s;
  const rows = rowsOf(s);
  const on = form ? form.view : rows[s.picked];
  const names = Math.min(36, Math.max(...s.views.map((v) => v.label.length)) + 2);
  // Each section has its name above it; the list keeps the picked row in sight.
  const lines: { head?: string; row?: number }[] = [];
  rows.forEach((r, i) => {
    const section = r === "providers" ? "General" : r.section;
    const last = rows[i - 1];
    if (i === 0 || section !== (last === "providers" ? "General" : (last as SettingView).section)) lines.push({ head: section });
    lines.push({ row: i });
  });
  const room = Math.max(1, height - 6);
  const focus = lines.findIndex((l) => l.row === s.picked);
  const start = Math.min(Math.max(0, focus - Math.floor(room / 2)), Math.max(0, lines.length - room));
  const found = form ? offers(form, models).slice(0, Math.max(0, room - 3)) : [];
  const from = form ? Math.max(0, form.picked - room + 3) : 0;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Box flexDirection="column" paddingX={2}>
        <Text wrap="truncate-end">
          <Text bold>{form ? form.view.label : "Settings"}</Text>
          {s.plain ? <Text color={MUTED}>  for you, everywhere</Text> : (["user", "project"] as const).map((k) => <Text key={k} color={(form ? scopeOf(s, form.view) : s.scope) === k ? ACCENT : MUTED}>{`  ${(form ? scopeOf(s, form.view) : s.scope) === k ? "●" : "○"} ${k === "user" ? "for you, everywhere" : "for this project"}`}</Text>)}
          {!form && s.query !== "" && <Text>{`   find: ${s.query}`}</Text>}
        </Text>
        <Box flexDirection="column" height={room} overflow="hidden">
          {form ? (
            <>
              {form.lines.slice(from, from + room - 1).map((l, i) => <Line key={i + from} line={l} on={i + from === form.picked} width={width - 8} />)}
              {form.view.kind === "list" && <Text bold color={form.picked === form.lines.length ? ACCENT : undefined}>{form.picked === form.lines.length ? "❯ " : "  "}Save</Text>}
              {found.map((m, i) => <Text key={m} color={MUTED} wrap="truncate-end">{`    ${m}${i === 0 ? "   tab takes it" : ""}`}</Text>)}
            </>
          ) : (
            lines.slice(start, start + room).map((l) => {
              if (l.head) return <Text key={`# ${l.head}`} color={MUTED}>{l.head}</Text>;
              const r = rows[l.row!]!;
              const picked = l.row === s.picked;
              const name = r === "providers" ? "Model providers" : r.label;
              return (
                <Text key={r === "providers" ? r : r.path} wrap="truncate-end">
                  <Text bold color={picked ? ACCENT : undefined}>{`${picked ? "❯ " : "  "}${name}`.padEnd(names + 2)}</Text>
                  {r === "providers" ? "addresses and API keys" : showValue(r.value) || <Text color={MUTED}>–</Text>}
                  {r !== "providers" && FROM[r.from] && <Text color={MUTED}>{`   ${FROM[r.from]}`}</Text>}
                </Text>
              );
            })
          )}
          {!rows.length && !form && <Text color={MUTED}>No setting is called that.</Text>}
        </Box>
        <Text wrap="truncate-end" color={s.said ? (s.said.ok ? STATUS_COLOR.passed : STATUS_COLOR.failed) : undefined}>
          {s.said ? s.said.text.split("\n")[0] : on && on !== "providers" ? `${on.help}${on.usual !== null && showValue(on.usual) ? `${on.help ? " · " : ""}usually ${showValue(on.usual)}` : ""}` : " "}
        </Text>
        <Text color={MUTED} wrap="truncate-end">
          {form ? (form.view.kind === "list" ? "one to a line · enter goes on, on an empty line it saves · esc back" : "enter saves, empty takes it back · esc back") : `type to find · enter changes · ${s.plain ? "" : "tab you/project · "}ctrl+r takes it back · ctrl+t tries the connection · esc closes`}
        </Text>
      </Box>
    </Box>
  );
}
