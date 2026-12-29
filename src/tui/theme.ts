import { inkOn, isLight, mix, THEMES, USUAL_THEME, type Theme } from "../core/theme.js";
import type { NodeStatus } from "../graph/schema.js";

export { mix };

/**
 * The TUI's colours, as the theme in use has them: applyTheme() changes them, and what is drawn next has the new ones,
 * so read them while drawing and keep none. Filled surfaces set their own text colour too, so they read the same on
 * any terminal's background, which stays the terminal's own.
 */

/** The prompt, headings, whatever wants attention; and text on it. */
export let ACCENT: string;
export let ON_ACCENT: string;
export let SHELL_COLOR: string;
export let RUN_COLOR: string;
/** The light that goes over what runs. */
export let RUN_GLOW: string;
export let MUTED: string;
export let WARN: string;
export let CODE: string;
/** Text on a filled surface: strong and quiet; and that of a failure. */
export let INK: string;
export let INK_DIM: string;
export let INK_FAILED: string;
export let SURFACE: string;
export const STATUS_COLOR = {} as Record<NodeStatus, string>;
/** A node's card, tinted by its status. */
export const CARD = {} as Record<NodeStatus, string>;
/** A line of the graph by the status of the node it leads to; one into a running node takes its agent's colours. */
export const LINE = {} as Record<NodeStatus, string>;
/** The wordmark: for the usual theme orange to red to blue, the mandrill's mane, nose and cheeks. */
let STOPS: readonly (readonly number[])[];
/** On light cards the agents' colours are too pale as they are. */
let darken: string | null;
/** Goes up when the colours change: what is kept as drawn is then drawn anew. */
export let themeVersion = 0;

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

export function applyTheme(t: Theme): void {
  const c = t.colors;
  themeVersion++;
  ACCENT = c.accent;
  SHELL_COLOR = c.shell;
  RUN_COLOR = c.running;
  CODE = c.code;
  INK = c.text;
  SURFACE = c.surface;
  ON_ACCENT = inkOn(c.accent);
  Object.assign(STATUS_COLOR, { running: c.running, passed: c.passed, failed: c.failed, blocked: c.warning, cancelled: c.warning });
  if (t.id === USUAL_THEME) {
    // Its quiet and warning colours are the terminal's own, so that they fit any background.
    MUTED = "gray";
    WARN = "yellow";
    RUN_GLOW = "#a9d1ff";
    INK_DIM = "#8b949e";
    INK_FAILED = "#ffa198";
    STATUS_COLOR.pending = "#6e7681";
    Object.assign(CARD, { pending: "#1f242c", running: "#1b2d42", passed: "#16291d", failed: "#3a1a1d", blocked: "#2e2614", cancelled: "#2e2614" });
    Object.assign(LINE, { pending: "#4b535d", running: c.running, passed: "#2f8f46", failed: "#c93c37", blocked: "#8a6a1f", cancelled: "#8a6a1f" });
    STOPS = [[243, 156, 18], [232, 50, 60], [59, 143, 232]];
    darken = null;
    return;
  }
  MUTED = c.muted;
  WARN = c.warning;
  RUN_GLOW = mix(c.running, c.text, 0.55);
  INK_DIM = mix(c.text, c.surface, 0.12);
  INK_FAILED = mix(c.failed, c.text, 0.45);
  STATUS_COLOR.pending = mix(c.muted, c.surface, 0.25);
  for (const s of Object.keys(STATUS_COLOR) as NodeStatus[]) {
    CARD[s] = s === "pending" ? mix(c.surface, c.ground, 0.4) : mix(mix(c.surface, c.ground, 0.4), STATUS_COLOR[s], 0.16);
    LINE[s] = s === "running" ? c.running : mix(STATUS_COLOR[s], c.ground, 0.3);
  }
  STOPS = [c.accent, c.failed, c.running].map(rgb);
  darken = isLight(t) ? c.text : null;
}
applyTheme(THEMES[0]!);

/** The colour at t (0 to 1) along the colour stops (the wordmark's by default), as #rrggbb. */
export function gradient(t: number, stops: readonly (readonly number[])[] = STOPS): string {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const color = `#${stops[i]!.map((c, k) => Math.round(c + (stops[i + 1]![k]! - c) * (x - i)).toString(16).padStart(2, "0")).join("")}`;
  return darken && stops !== STOPS ? mix(color, darken, 0.75) : color;
}
