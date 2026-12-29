import { Box, Text } from "ink";
import { COLOR_WORDS, COLORS, hardToRead, toColor, turned, type ColorName, type Colors, type Theme } from "../core/theme.js";
import { at, edit, insert, type EditorState } from "./editor.js";
import type { ScreenKey } from "./providers.js";
import { ACCENT, CODE, INK, MUTED, ON_ACCENT, RUN_COLOR, SHELL_COLOR, STATUS_COLOR, SURFACE, WARN } from "./theme.js";

/** The /theme screen, in place of the input: moving through the themes shows each on the whole screen at once. */

export interface ThemeForm {
  /** The one it changes; none = a new one, made from another. */
  id?: string;
  /** The name, then the colours. */
  fields: EditorState[];
  picked: number;
}
export interface ThemesState {
  themes: Theme[];
  /** The one in use, which counts again unless another is chosen. */
  now: string;
  picked: number;
  form: ThemeForm | null;
  removing: string | null;
  problem: string;
}
export type ThemesWish = { kind: "close" } | { kind: "use" | "remove"; id: string } | { kind: "save"; theme: { id?: string; name: string; colors: Colors } };

export const openThemes = (themes: Theme[], now: string): ThemesState => ({ themes, now, picked: Math.max(0, themes.findIndex((t) => t.id === now)), form: null, removing: null, problem: "" });

const SAVE = COLORS.length + 1;
const formOf = (t: Theme): ThemeForm => ({ ...(t.own ? { id: t.id } : {}), fields: [at(t.own ? t.name : `My ${t.name}`), ...COLORS.map((c) => at(t.colors[c]))], picked: 1 });
/** The colours typed so far; one that is none yet stays as it was. */
const colorsOf = (f: ThemeForm, base: Theme): Colors => Object.fromEntries(COLORS.map((c, i) => [c, toColor(f.fields[i + 1]!.text) ?? base.colors[c]])) as Colors;

/** What the screen should look like now. */
export function shownTheme(s: ThemesState): Theme {
  const on = s.themes[s.picked]!;
  return s.form ? { ...on, id: "draft", colors: colorsOf(s.form, on) } : on;
}

export function themesKey(was: ThemesState, ch: string, key: ScreenKey): { state: ThemesState; wish?: ThemesWish } {
  const s = { ...was, removing: null, problem: "" };
  const on = s.themes[s.picked]!;
  if (s.form) return inForm(s, s.form, on, ch, key);
  if (key.escape || (key.ctrl && ch === "c") || ch === "q") return { state: s, wish: { kind: "close" } };
  if (key.upArrow || key.downArrow) return { state: { ...s, picked: (s.picked + (key.upArrow ? s.themes.length - 1 : 1)) % s.themes.length } };
  if (key.return) return { state: s, wish: { kind: "use", id: on.id } };
  if (ch === "e") return { state: { ...s, form: formOf(on) } };
  if (ch === "d") {
    if (!on.own) return { state: { ...s, problem: "This one came with Mandrill and stays." } };
    return was.removing === on.id ? { state: s, wish: { kind: "remove", id: on.id } } : { state: { ...s, removing: on.id } };
  }
  return { state: s };
}

function inForm(s: ThemesState, f: ThemeForm, on: Theme, ch: string, key: ScreenKey): { state: ThemesState; wish?: ThemesWish } {
  const put = (change: Partial<ThemeForm>) => ({ state: { ...s, form: { ...f, ...change } } });
  const field = f.fields[f.picked];
  const type = (e: EditorState) => put({ fields: f.fields.map((x, i) => (i === f.picked ? e : x)) });
  if (key.escape || (key.ctrl && ch === "c")) return { state: { ...s, form: null } };
  const color = f.picked > 0 && field ? toColor(field.text) : null;
  if (color && key.shift && (key.leftArrow || key.rightArrow)) return type(at(turned(color, key.leftArrow ? -10 : 10)));
  if (color && key.shift && (key.upArrow || key.downArrow)) return type(at(turned(color, 0, key.upArrow ? 0.04 : -0.04)));
  if (key.upArrow || key.downArrow || key.tab) return put({ picked: (f.picked + (key.upArrow || (key.tab && key.shift) ? SAVE : 1)) % (SAVE + 1) });
  if (key.return) {
    if (f.picked < SAVE) return put({ picked: f.picked + 1 });
    const wrong = COLORS.findIndex((_, i) => !toColor(f.fields[i + 1]!.text));
    if (wrong >= 0) return { state: { ...s, problem: `${COLOR_WORDS[COLORS[wrong]!].label} is no colour like #f39c12.`, form: { ...f, picked: wrong + 1 } } };
    const name = f.fields[0]!.text.trim();
    if (!name) return { state: { ...s, problem: "Give it a name.", form: { ...f, picked: 0 } } };
    return { state: s, wish: { kind: "save", theme: { ...(f.id ? { id: f.id } : {}), name, colors: colorsOf(f, on) } } };
  }
  if (!field) return { state: s };
  const edited = edit(field, ch, key);
  if (edited) return type(edited);
  if (key.ctrl || key.meta || !ch) return { state: s };
  return type(insert(field, ch.replace(/\s+/g, " ")));
}
/** A colour pasted takes the place of the one there. */
export function themesPaste(s: ThemesState, text: string): ThemesState {
  if (!s.form) return s;
  const { fields, picked } = s.form;
  const color = picked > 0 && toColor(text);
  return color ? { ...s, form: { ...s.form, fields: fields.map((f, i) => (i === picked ? at(color) : f)) } } : inForm(s, s.form, s.themes[s.picked]!, text.trim(), {}).state;
}

/** A little of everything, in the colours of now. */
function Sample() {
  return (
    <Box flexDirection="column" marginLeft={3} flexShrink={0} width={42}>
      <Text backgroundColor={SURFACE} color={INK}><Text color={ACCENT} bold>{" ❯ "}</Text>{"make the header blue".padEnd(39)}</Text>
      <Text><Text color={STATUS_COLOR.passed}>● </Text>It is set in <Text color={CODE}>theme.css</Text></Text>
      <Text color={STATUS_COLOR.failed}>{"  - color: red;"}</Text>
      <Text color={STATUS_COLOR.passed}>{"  + color: blue;"}</Text>
      <Text><Text color={RUN_COLOR}>⠹ Capuchin working</Text><Text color={MUTED}> · esc stops it</Text></Text>
      <Text color={WARN}>↑ one question waits for you</Text>
      <Text><Text color={SHELL_COLOR}>! git status</Text>{"  "}<Text backgroundColor={ACCENT} color={ON_ACCENT} bold>{" picked "}</Text></Text>
    </Box>
  );
}

const swatch = (color: string, wide = 2) => <Text key={color} backgroundColor={color}>{" ".repeat(wide)}</Text>;
const SWATCHES: ColorName[] = ["accent", "running", "passed", "failed", "warning", "shell", "code"];

export function Themes({ state: s, width, height, dir }: { state: ThemesState; width: number; height: number; dir: string }) {
  const { form } = s;
  const room = Math.max(1, height - 6);
  const names = Math.max(...s.themes.map((t) => t.name.length)) + 2;
  const rows = form
    ? [...form.fields.map((f, i) => {
        const on = i === form.picked;
        const name = COLORS[i - 1];
        const color = name ? toColor(f.text) : null;
        return (
          <Text key={i} wrap="truncate-end">
            <Text bold color={on ? ACCENT : undefined}>{`${on ? "❯ " : "  "}${name ? COLOR_WORDS[name].label : "Name"}`.padEnd(15)}</Text>
            {name && (color ? swatch(color, 4) : <Text color={STATUS_COLOR.failed}> ?  </Text>)}{name && " "}
            {on ? <>{f.text.slice(0, f.cursor)}<Text inverse>{f.text[f.cursor] ?? " "}</Text>{f.text.slice(f.cursor + 1)}</> : f.text}
            {name && <Text color={MUTED}>{`  ${COLOR_WORDS[name].help}`}</Text>}
          </Text>
        );
      }), <Text key="save" bold color={form.picked === SAVE ? ACCENT : undefined}>{form.picked === SAVE ? "❯ " : "  "}Save and use it</Text>]
    : s.themes.map((t, i) => (
        <Text key={t.id} wrap="truncate-end">
          <Text bold color={i === s.picked ? ACCENT : undefined}>{`${i === s.picked ? "❯ " : "  "}${t.name}`.padEnd(names + 2)}</Text>
          {SWATCHES.map((c) => <Text key={c} backgroundColor={t.colors[c]}>{"  "}</Text>)}
          <Text color={MUTED}>{t.id === s.now ? "  in use" : t.own ? "  yours" : ""}</Text>
        </Text>
      ));
  const picked = form ? form.picked : s.picked;
  const hard = form ? hardToRead(shownTheme(s).colors) : "";
  const start = Math.min(Math.max(0, picked - room + 1), Math.max(0, rows.length - room));
  const beside = width >= 88 && !(form && width < 120);
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Box flexDirection="column" paddingX={2}>
        <Text bold wrap="truncate-end">{form ? (form.id ? "Change your theme" : "A theme of your own") : "Theme"}<Text color={MUTED} bold={false}>{form ? "  the whole screen shows it as you change it" : "  for the terminal and the desktop app; a terminal keeps its background"}</Text></Text>
        <Text> </Text>
        <Box height={room} overflow="hidden">
          <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{rows.slice(start, start + room)}</Box>
          {beside && <Sample />}
        </Box>
        <Text> </Text>
        {s.problem ? <Text color={STATUS_COLOR.failed} wrap="truncate-end">{s.problem}</Text>
          : s.removing ? <Text color={WARN} wrap="truncate-end">Press d again to remove {s.themes[s.picked]!.name}</Text>
          : hard ? <Text color={WARN} wrap="truncate-end">{hard}</Text>
          : <Text color={MUTED} wrap="truncate-end">{form ? "↑↓ move · type a colour, or shift+←→ hue, shift+↑↓ lighter · enter on Save keeps it · esc back" : `↑↓ look · enter uses it · e ${s.themes[s.picked]!.own ? `changes it · d removes · file: ${dir}/${s.themes[s.picked]!.id}.json` : "makes your own from it"} · esc leaves it as it was`}</Text>}
      </Box>
    </Box>
  );
}
