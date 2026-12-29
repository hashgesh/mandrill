import { Box, Text } from "ink";
import type { ProviderEdit, ProviderView } from "../core/provider-edit.js";
import { edit, at, insert, type EditKey, type EditorState } from "./editor.js";
import { ACCENT, MUTED, STATUS_COLOR, WARN } from "./theme.js";

/** The /providers screen, in place of the input: the providers there are, and a form for one. Keys are typed here, never into the conversation. */

type FieldId = "name" | "baseUrl" | "api" | "needsKey" | "key";
export interface ProviderForm {
  /** The provider being changed; null = a new one. */
  of: ProviderView | null;
  name: EditorState;
  baseUrl: EditorState;
  api: ProviderEdit["api"];
  needsKey: boolean;
  key: EditorState;
  /** The row picked, among fieldsOf(). */
  picked: number;
  problem: string;
}
export interface ProvidersState {
  views: ProviderView[];
  /** A row of the list; the one after the last adds a provider. */
  picked: number;
  form: ProviderForm | null;
  /** What each provider said when it was tried. */
  tried: Record<string, { ok: boolean; said: string } | "trying">;
  /** The provider that a second press of the key removes. */
  removing: string | null;
  problem: string;
}

/** What a key asks for beyond a change on the screen. */
export type ProvidersWish = { kind: "close" } | { kind: "save"; edit: ProviderEdit } | { kind: "remove" | "try" | "models"; name: string };

export const openProviders = (views: ProviderView[]): ProvidersState => ({ views, picked: 0, form: null, tried: {}, removing: null, problem: "" });

/** The rows of a form that can be changed. A built-in provider with a key takes only that: its address is known. */
export const fieldsOf = (f: ProviderForm): FieldId[] =>
  f.of?.fixed ? ["key"] : [...(f.of ? [] : (["name"] as const)), "baseUrl", "api", "needsKey", ...(f.needsKey ? (["key"] as const) : [])];

const formFor = (of: ProviderView | null): ProviderForm => ({ of, name: at(of?.name ?? ""), baseUrl: at(of?.baseUrl ?? ""), api: of?.api ?? "chat", needsKey: of?.needsKey ?? true, key: at(""), picked: 0, problem: "" });

export interface ScreenKey extends EditKey {
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  shift?: boolean;
}

function inForm(s: ProvidersState, form: ProviderForm, ch: string, key: ScreenKey): { state: ProvidersState; wish?: ProvidersWish } {
  const to = (change: Partial<ProviderForm>) => ({ state: { ...s, form: { ...form, problem: "", ...change } } });
  const fields = fieldsOf(form);
  const field = fields[form.picked];
  const save = { state: s, wish: { kind: "save", edit: { name: form.name.text, baseUrl: form.baseUrl.text, api: form.api, needsKey: form.needsKey, key: form.key.text } } as const };
  if (key.escape || (key.ctrl && ch === "c")) return { state: { ...s, form: null } };
  // The row after the fields saves.
  if (key.upArrow || (key.tab && key.shift)) return to({ picked: Math.max(0, form.picked - 1) });
  if (key.downArrow || key.tab) return to({ picked: Math.min(fields.length, form.picked + 1) });
  if (key.return) return field && field !== fields.at(-1) ? to({ picked: form.picked + 1 }) : save;
  if (!field) return { state: s };
  if (field === "api" || field === "needsKey") {
    if (ch !== " " && !key.leftArrow && !key.rightArrow) return { state: s };
    return to(field === "api" ? { api: form.api === "chat" ? "responses" : "chat" } : { needsKey: !form.needsKey });
  }
  const edited = edit(form[field], ch, key);
  if (edited) return to({ [field]: edited });
  if (key.ctrl || key.meta || !ch) return { state: s };
  return to({ [field]: insert(form[field], ch.replace(/[\r\n\t]+/g, "")) });
}

export function providersKey(s: ProvidersState, ch: string, key: ScreenKey): { state: ProvidersState; wish?: ProvidersWish } {
  if (s.form) return inForm(s, s.form, ch, key);
  const calm = { ...s, removing: null, problem: "" };
  const on = s.views[s.picked];
  if (key.escape || (key.ctrl && ch === "c") || ch === "q") return { state: calm, wish: { kind: "close" } };
  if (key.upArrow || key.downArrow) return { state: { ...calm, picked: Math.min(s.views.length, Math.max(0, s.picked + (key.upArrow ? -1 : 1))) } };
  if (key.return || ch === "a") return { state: { ...calm, form: formFor(ch === "a" ? null : (on ?? null)) } };
  if (!on || key.ctrl || key.meta) return { state: calm };
  if (ch === "t") return { state: calm, wish: { kind: "try", name: on.name } };
  if (ch === "m") return { state: calm, wish: { kind: "models", name: on.name } };
  if (ch === "d") return s.removing === on.name ? { state: calm, wish: { kind: "remove", name: on.name } } : { state: { ...calm, removing: on.name } };
  return { state: calm };
}

export const providersPaste = (s: ProvidersState, text: string): ProvidersState => (s.form ? providersKey(s, text.trim(), {}).state : s);

const keyWords = (v: ProviderView) => ({ env: `${v.keyEnv} is set`, saved: "key saved", missing: "no key yet", none: "needs no key" })[v.key];
const LABEL: Record<FieldId, string> = { name: "Name", baseUrl: "Address", api: "API", needsKey: "Needs a key", key: "API key" };

function Field({ form, field, on, width }: { form: ProviderForm; field: FieldId; on: boolean; width: number }) {
  const label = <Text bold color={on ? ACCENT : undefined}>{`${on ? "❯ " : "  "}${LABEL[field]}`.padEnd(16)}</Text>;
  if (field === "api" || field === "needsKey") {
    const value = field === "api" ? { chat: "chat completions (most servers)", responses: "responses" }[form.api] : form.needsKey ? "yes" : "no";
    return <Text wrap="truncate-end">{label}{value}{on && <Text color={MUTED}>  space switches</Text>}</Text>;
  }
  const { text, cursor } = form[field];
  const shown = field === "key" ? "•".repeat(text.length) : text;
  const hint = field === "key" ? (form.of && form.of.key !== "missing" && form.of.key !== "none" ? "there is one; type another to replace it" : "paste it here; it stays on this computer") : field === "name" ? "e.g. my-server" : "e.g. http://localhost:8000/v1";
  // A long value keeps the part around the cursor.
  const room = Math.max(10, width - 18);
  const from = Math.max(0, cursor - room + 1);
  return (
    <Text wrap="truncate-end">
      {label}
      {on ? <>{shown.slice(from, cursor)}<Text inverse>{shown[cursor] ?? " "}</Text>{shown.slice(cursor + 1, from + room)}</> : shown.slice(0, room)}
      {!text && <Text color={MUTED}>{hint}</Text>}
    </Text>
  );
}

export function Providers({ state: s, width, height }: { state: ProvidersState; width: number; height: number }) {
  const { form } = s;
  const fields = form ? fieldsOf(form) : [];
  const names = Math.max(12, ...s.views.map((v) => v.name.length)) + 2;
  const urls = Math.min(Math.max(20, ...s.views.map((v) => v.baseUrl.length)), Math.max(20, width - names - 40)) + 2;
  const room = Math.max(1, height - 7);
  const start = Math.min(Math.max(0, s.picked - room + 1), Math.max(0, s.views.length + 1 - room));
  const problem = form?.problem || s.problem;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Box flexDirection="column" paddingX={2}>
        <Text bold wrap="truncate-end">{form ? (form.of ? form.of.name : "A new provider") : "Model providers"}<Text color={MUTED} bold={false}>{form?.of?.fixed ? `  ${form.of.baseUrl}` : form ? "  any server that speaks OpenAI's API" : "  beside Claude, for all your projects"}</Text></Text>
        <Text> </Text>
        {form ? (
          <>
            {fields.map((f, i) => <Field key={f} form={form} field={f} on={i === form.picked} width={width - 4} />)}
            <Text bold color={form.picked === fields.length ? ACCENT : undefined}>{form.picked === fields.length ? "❯ " : "  "}Save</Text>
          </>
        ) : (
          [...s.views.map((v, i) => {
            const tried = s.tried[v.name];
            return (
              <Text key={v.name} wrap="truncate-end">
                <Text bold color={i === s.picked ? ACCENT : undefined}>{`${i === s.picked ? "❯ " : "  "}${v.name}`.padEnd(names + 2)}</Text>
                {v.baseUrl.length > urls - 2 ? `${v.baseUrl.slice(0, urls - 3)}…  ` : v.baseUrl.padEnd(urls)}
                <Text color={v.key === "missing" ? MUTED : STATUS_COLOR.passed}>{keyWords(v)}</Text>
                {tried && <Text color={tried === "trying" ? MUTED : tried.ok ? STATUS_COLOR.passed : STATUS_COLOR.failed}> · {tried === "trying" ? "trying…" : tried.said}</Text>}
              </Text>
            );
          }), <Text key="+" bold color={s.picked === s.views.length ? ACCENT : undefined}>{s.picked === s.views.length ? "❯ " : "  "}+ Add a provider</Text>].slice(start, start + room)
        )}
        <Text> </Text>
        {problem ? (
          <Text color={STATUS_COLOR.failed} wrap="truncate-end">{problem.split("\n")[0]}</Text>
        ) : s.removing ? (
          <Text color={WARN} wrap="truncate-end">Press d again to remove what you set for {s.removing}, its key included</Text>
        ) : (
          <Text color={MUTED} wrap="truncate-end">{form ? "↑↓ or tab move · enter goes on and saves at the end · esc back" : "enter changes · a add · t try · m its models · d remove · esc closes"}</Text>
        )}
      </Box>
    </Box>
  );
}
