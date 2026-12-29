import stringWidth from "string-width";

/**
 * The input line's editing, with the keys Claude Code and shells use:
 * ←→ ctrl+b/f move, alt+b/f by word, ctrl+a/e (home/end) to the line's ends,
 * backspace, ctrl+d delete, ctrl+w a word back, ctrl+u/k to the line's start/end.
 * Text may span lines ("\" then enter, alt+enter, or a paste).
 */

export interface EditorState {
  text: string;
  cursor: number;
}

export interface EditKey {
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  home?: boolean;
  end?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export const EMPTY: EditorState = { text: "", cursor: 0 };

export const at = (text: string): EditorState => ({ text, cursor: text.length });

export function insert(s: EditorState, str: string): EditorState {
  return { text: s.text.slice(0, s.cursor) + str + s.text.slice(s.cursor), cursor: s.cursor + str.length };
}

const lineStart = (s: EditorState) => s.text.lastIndexOf("\n", s.cursor - 1) + 1;
const lineEnd = (s: EditorState) => (s.text.indexOf("\n", s.cursor) === -1 ? s.text.length : s.text.indexOf("\n", s.cursor));

function wordBack(s: EditorState): number {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1]!)) i--;
  return i;
}

function wordForward(s: EditorState): number {
  let i = s.cursor;
  while (i < s.text.length && /\s/.test(s.text[i]!)) i++;
  while (i < s.text.length && !/\s/.test(s.text[i]!)) i++;
  return i;
}

const cut = (s: EditorState, from: number, to: number): EditorState => ({ text: s.text.slice(0, from) + s.text.slice(to), cursor: from });
const move = (s: EditorState, cursor: number): EditorState => ({ ...s, cursor: Math.max(0, Math.min(s.text.length, cursor)) });

/** One row of the input on screen: `text` from `start` on. */
export interface Row {
  text: string;
  start: number;
  /** The first of its line, rather than one a long line goes on in. */
  first: boolean;
}
const graphemes = new Intl.Segmenter();

/** The text as rows of at most `width` columns, broken at spaces where it can be. Nothing is left out, so every place in the text has its row. */
export function rowsOf(text: string, width: number): Row[] {
  const rows: Row[] = [];
  let from = 0;
  for (const line of text.split("\n")) {
    let start = 0; // of the row
    let space = 0; // after the row's last space
    let wide = 0;
    let at = 0;
    const row = (end: number) => {
      rows.push({ text: line.slice(start, end), start: from + start, first: start === 0 });
      start = end;
    };
    // Plain text goes by character, which is all that most of it needs.
    for (const g of /^[\x20-\x7e]*$/.test(line) ? line : Array.from(graphemes.segment(line), (x) => x.segment)) {
      const w = g.length === 1 && g >= " " && g <= "~" ? 1 : stringWidth(g);
      // A space may stand past the edge, where the cursor has its place too.
      if (wide + w > width + (g === " " ? 1 : 0) && at > start) {
        row(space > start ? space : at);
        wide = stringWidth(line.slice(start, at));
      }
      wide += w;
      at += g.length;
      if (g === " ") space = at;
    }
    row(line.length);
    from += line.length + 1;
  }
  return rows;
}
/** The row the cursor is in. */
export const rowAt = (rows: Row[], cursor: number): number => Math.max(0, rows.findLastIndex((r) => r.start <= cursor));

/** Columns for text in the input box: without its border, the space beside it, the prompt mark and a place for the cursor at a row's end. */
export const inputWidth = (width: number) => Math.max(10, width - 7);
/** What the input shows of its text: all of it, or as many rows as there is room for around the cursor. */
export function inputView({ text, cursor }: EditorState, width: number, most: number) {
  const shell = text.startsWith("!") ? 1 : 0;
  const all = rowsOf(text.slice(shell), inputWidth(width));
  const c = Math.max(0, cursor - shell);
  const here = rowAt(all, c);
  const from = Math.max(0, Math.min(here - Math.floor(most / 2), all.length - most));
  return { rows: all.slice(from, from + most), from, here: here - from, col: c - all[here]!.start, last: from + most >= all.length };
}

/** Moves a row up or down on screen, keeping the column; null at the first or last one (the caller's history then). */
export function verticalMove(s: EditorState, up: boolean, width = Infinity): EditorState | null {
  const shell = s.text.startsWith("!") ? 1 : 0; // its mark stands before the text
  const rows = rowsOf(s.text.slice(shell), width);
  const cursor = Math.max(0, s.cursor - shell);
  const i = rowAt(rows, cursor);
  const to = rows[i + (up ? -1 : 1)];
  if (!to) return null;
  // The end of a row that goes on is the start of the next.
  const last = to.text.length - (rows[rows.indexOf(to) + 1]?.first === false ? 1 : 0);
  return move(s, shell + to.start + Math.min(cursor - rows[i]!.start, last));
}

/** The new state for an editing key, or null when the key is not an editing key. */
export function edit(s: EditorState, ch: string, key: EditKey): EditorState | null {
  if (key.leftArrow || (key.ctrl && ch === "b")) return move(s, s.cursor - 1);
  if (key.rightArrow || (key.ctrl && ch === "f")) return move(s, s.cursor + 1);
  if (key.meta && ch === "b") return move(s, wordBack(s));
  if (key.meta && ch === "f") return move(s, wordForward(s));
  if (key.home || (key.ctrl && ch === "a")) return move(s, lineStart(s));
  if (key.end || (key.ctrl && ch === "e")) return move(s, lineEnd(s));
  // Most terminals send DEL for backspace, which Ink reports as delete.
  if (key.backspace || key.delete) return s.cursor > 0 ? cut(s, s.cursor - 1, s.cursor) : s;
  if (key.ctrl && ch === "d") return cut(s, s.cursor, s.cursor + 1);
  if (key.ctrl && ch === "w") return cut(s, wordBack(s), s.cursor);
  if (key.ctrl && ch === "u") return cut(s, lineStart(s), s.cursor);
  if (key.ctrl && ch === "k") return cut(s, s.cursor, lineEnd(s));
  return null;
}
