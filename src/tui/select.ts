import stringWidth from "string-width";
import { stripVTControlCharacters } from "node:util";

/**
 * Selecting with the mouse, and copying by it. The TUI takes the mouse for the wheel, so the terminal cannot select by
 * itself; what is on screen is known as lines, and the selection is painted over them.
 */

// SGR mouse reporting: buttons, the wheel, and moves while a button is down. Terminals select by themselves with shift+drag.
export const MOUSE_ON = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
/** The terminal then says when its window is looked at (ESC [ I) and when not (ESC [ O). */
export const FOCUS_ON = "\x1b[?1004h";
export const FOCUS_OFF = "\x1b[?1004l";
export const MOUSE_OFF = "\x1b[?1000l\x1b[?1002l\x1b[?1006l";

/**
 * Whether mouse events reach this program. On Windows Node passes them on since 22.17 and 24.2; before that, asking for
 * the mouse would only take the terminal's own selection away.
 */
export function mouseWorks(platform: string = process.platform, node: string = process.versions.node): boolean {
  if (platform !== "win32") return true;
  const [major = 0, minor = 0] = node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 2) || (major === 22 && minor >= 17);
}

/** A cell of the screen, from 0. */
export interface Cell {
  row: number;
  col: number;
}
export type MouseEvent = { kind: "wheel"; up: boolean } | ({ kind: "press" | "drag" | "release" } & Cell);

/** The wheel and the left button, from what the terminal sent. */
export function mouseEvents(chunk: string): MouseEvent[] {
  return [...chunk.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)].flatMap((m): MouseEvent[] => {
    const button = Number(m[1]);
    if (button & 64) return [{ kind: "wheel", up: !(button & 1) }];
    if (button & 3) return [];
    return [{ kind: m[4] === "m" ? "release" : button & 32 ? "drag" : "press", row: Number(m[3]) - 1, col: Number(m[2]) - 1 }];
  });
}

const graphemes = new Intl.Segmenter();

/** The part of a line in the cells from..to (both in it), and the cell it starts at; a wide character is whole or not there. */
function cells(line: string, from: number, to: number): { col: number; text: string } {
  let at = 0;
  let col = -1;
  let text = "";
  for (const { segment } of graphemes.segment(stripVTControlCharacters(line))) {
    const next = at + stringWidth(segment);
    if (next > from && at <= to) {
      if (col < 0) col = at;
      text += segment;
    }
    at = next;
  }
  return { col: Math.max(col, 0), text: text.trimEnd() };
}

export interface Part extends Cell {
  text: string;
}

/** What lies between two cells, as reading goes: the rest of the first row, whole rows, the start of the last. */
export function selectedParts(lines: string[], a: Cell, b: Cell): Part[] {
  const [from, to] = a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
  const out: Part[] = [];
  for (let row = Math.max(0, from.row); row <= Math.min(to.row, lines.length - 1); row++) {
    out.push({ row, ...cells(lines[row]!, row === from.row ? from.col : 0, row === to.row ? to.col : Infinity) });
  }
  return out;
}

/** The parts as text to paste: without the margin that the rows taken from their start have in common. */
export function textOf(parts: Part[]): string {
  const margins = parts.filter((p) => p.col === 0 && p.text).map((p) => /^ */.exec(p.text)![0].length);
  const margin = margins.length ? Math.min(...margins) : 0;
  return parts.map((p) => (p.col === 0 ? p.text.slice(margin) : p.text)).join("\n").replace(/^\n+|\s+$/g, "");
}

/** Draws these rows as they are, and the parts on them inverted. The cursor is left where it was: Ink counts on it. */
export function paint(lines: string[], rows: Iterable<number>, parts: Part[]): string {
  let out = "\x1b7";
  for (const row of rows) if (lines[row] !== undefined) out += `\x1b[${row + 1};1H\x1b[0m${lines[row]}\x1b[0m\x1b[K`;
  for (const p of parts) if (p.text) out += `\x1b[${p.row + 1};${p.col + 1}H\x1b[0;7m${p.text}\x1b[0m`;
  return `${out}\x1b8`;
}
