/** Themes, for the TUI and the desktop app alike: a few named colours, from which each screen works out its own. No Node code: the desktop's window uses it too. */

export const COLORS = ["accent", "running", "passed", "failed", "warning", "shell", "code", "muted", "text", "ground", "surface"] as const;
export type ColorName = (typeof COLORS)[number];
export type Colors = Record<ColorName, string>;
export const COLOR_WORDS: Record<ColorName, { label: string; help: string }> = {
  accent: { label: "Accent", help: "the prompt, what is picked, whatever wants attention" },
  running: { label: "Running", help: "what is at work" },
  passed: { label: "Passed", help: "what is done, lines added" },
  failed: { label: "Failed", help: "what went wrong, lines removed" },
  warning: { label: "Warning", help: "what waits for you" },
  shell: { label: "Shell", help: "! commands of your own, in the terminal" },
  code: { label: "Code", help: "code in the text, in the terminal" },
  muted: { label: "Quiet text", help: "hints and details" },
  text: { label: "Text", help: "in the desktop app, and on filled rows in the terminal" },
  ground: { label: "Background", help: "of the desktop app; a terminal keeps its own" },
  surface: { label: "Filled rows", help: "what you typed, cards, panels" },
};

export interface Theme {
  /** What the setting `theme` holds: a name of ours, or that of a file in the user's themes folder. */
  id: string;
  name: string;
  colors: Colors;
  /** The user's own, which can be changed and removed. */
  own?: true;
}

export const USUAL_THEME = "mandrill";
const theme = (id: string, name: string, ...colors: string[]): Theme => ({ id, name, colors: Object.fromEntries(COLORS.map((c, i) => [c, colors[i]!])) as Colors });
export const THEMES: Theme[] = [
  //                                    accent     running    passed     failed     warning    shell      code       muted      text       ground     surface
  theme("mandrill", "Mandrill",        "#f39c12", "#3b8fe8", "#3fb950", "#f85149", "#d29922", "#ff6ac1", "#79c0ff", "#8b949e", "#e6edf3", "#17171c", "#262c36"),
  theme("light", "Mandrill light",     "#b86200", "#1f6fc4", "#1f7f3b", "#c3222c", "#8a5a00", "#b8327f", "#0b6b9c", "#666574", "#24242b", "#ffffff", "#e9e9f0"),
  theme("dracula", "Dracula",          "#bd93f9", "#8be9fd", "#50fa7b", "#ff5555", "#ffb86c", "#ff79c6", "#f1fa8c", "#8693c4", "#f8f8f2", "#282a36", "#44475a"),
  theme("nord", "Nord",                "#88c0d0", "#81a1c1", "#a3be8c", "#d0737c", "#ebcb8b", "#b48ead", "#8fbcbb", "#8a96ad", "#e5e9f0", "#2e3440", "#3b4252"),
  theme("catppuccin", "Catppuccin",    "#cba6f7", "#89b4fa", "#a6e3a1", "#f38ba8", "#f9e2af", "#f5c2e7", "#94e2d5", "#8f94ad", "#cdd6f4", "#1e1e2e", "#313244"),
  theme("gruvbox", "Gruvbox",          "#fe8019", "#83a598", "#b8bb26", "#fb4934", "#fabd2f", "#d3869b", "#8ec07c", "#a89984", "#ebdbb2", "#282828", "#3c3836"),
  theme("tokyo-night", "Tokyo Night",  "#bb9af7", "#7aa2f7", "#9ece6a", "#f7768e", "#e0af68", "#ff9e64", "#7dcfff", "#7b83ab", "#c0caf5", "#1a1b26", "#292e42"),
  theme("solarized-light", "Solarized light", "#cb4b16", "#1f78b8", "#667500", "#dc322f", "#946f00", "#d33682", "#1f7d75", "#657b83", "#3f545b", "#fdf6e3", "#eee8d5"),
];

export const isColor = (s: unknown): s is string => typeof s === "string" && /^#[0-9a-f]{6}$/i.test(s);
/** "#abc", "abc123" and the like as #rrggbb; null when it is no colour. */
export function toColor(text: string): string | null {
  const t = text.trim().replace(/^#/, "").toLowerCase();
  const full = /^[0-9a-f]{3}$/.test(t) ? [...t].map((c) => c + c).join("") : t;
  return /^[0-9a-f]{6}$/.test(full) ? `#${full}` : null;
}

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
const hex = (c: number[]) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("")}`;
/** `a` and `b` (#rrggbb) mixed; t = 0 is `a`. */
export function mix(a: string, b: string, t: number): string {
  const to = rgb(b);
  return hex(rgb(a).map((v, i) => v + (to[i]! - v) * t));
}
/** How light it looks, 0 to 1 (WCAG's relative luminance). */
export function luminance(c: string): number {
  const [r, g, b] = rgb(c).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
export const isLight = (t: { colors: Pick<Colors, "ground"> }): boolean => luminance(t.colors.ground) > 0.3;
/** What can be read on it. */
export const inkOn = (c: string): string => (contrast(c, "#0d1117") >= contrast(c, "#ffffff") ? "#0d1117" : "#ffffff");

/** What in a theme cannot be told from what is under it, in words; "" when all of it can. */
export function hardToRead(c: Colors): string {
  const poor = [...(["text", "muted", "accent", "running", "passed", "failed", "warning"] as const).filter((n) => contrast(c[n], c.ground) < 2.5).map((n) => COLOR_WORDS[n].label), ...(contrast(c.text, c.surface) < 3 ? ["Text on filled rows"] : [])];
  return poor.length ? `Hard to see on this background: ${poor.join(", ")}.` : "";
}

/** The colour with its hue turned by so many degrees and made lighter (-1 to 1). A grey keeps no hue, so it is given a little colour first. */
export function turned(c: string, degrees: number, lighter = 0): string {
  const [r, g, b] = rgb(c).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  const l = max - d / 2;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : degrees ? 0.1 : 0;
  const h = !d ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const hue = (h * 60 + degrees + 360) % 360;
  const light = Math.min(0.98, Math.max(0.02, l + lighter));
  const a = s * Math.min(light, 1 - light);
  return hex([0, 8, 4].map((n) => {
    const k = (n + hue / 30) % 12;
    return 255 * (light - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  }));
}

/**
 * A theme from what a file or a window gave. Colours it does not name are those of ours that is light or dark like it.
 * Throws what is wrong with it.
 */
export function themeOf(raw: unknown, id: string): Theme {
  const of = (typeof raw === "object" && raw !== null ? raw : {}) as { name?: unknown; colors?: unknown };
  if (typeof of.colors !== "object" || of.colors === null) throw new Error('A theme is JSON like {"name": "Mine", "colors": {"accent": "#f39c12"}}.');
  const given = of.colors as Record<string, unknown>;
  const colors = {} as Colors;
  for (const c of COLORS) {
    if (given[c] === undefined) continue;
    const color = typeof given[c] === "string" ? toColor(given[c]) : null;
    if (!color) throw new Error(`"${c}" is no colour like #f39c12.`);
    colors[c] = color;
  }
  if (!Object.keys(colors).length) throw new Error(`It names none of the colours: ${COLORS.join(", ")}.`);
  const base = colors.ground && isLight({ colors }) ? THEMES[1]! : THEMES[0]!;
  // The name comes from anyone's file, and goes to the screen.
  const name = typeof of.name === "string" ? of.name.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "").trim().slice(0, 40) : "";
  return { id, name: name || id, colors: { ...base.colors, ...colors }, own: true };
}

/** The desktop window's CSS variables; none for the usual theme, which has a light and a dark side of its own. */
export function cssOf(t: Theme): Record<string, string> {
  if (t.id === USUAL_THEME) return {};
  const c = t.colors;
  const light = isLight(t);
  return {
    "color-scheme": light ? "light" : "dark",
    "--ground": c.ground, "--side": mix(c.ground, c.surface, 0.4), "--raised": mix(c.ground, c.surface, 0.7), "--hover": c.surface, "--line": mix(c.surface, c.text, 0.12),
    "--field": mix(c.ground, c.surface, 0.35), "--pop": mix(c.ground, c.surface, 0.6), "--card": mix(c.ground, c.surface, 0.6), "--card-under": mix(c.ground, c.surface, 0.3), "--wire": mix(c.muted, c.ground, 0.5),
    "--text": c.text, "--dim": c.muted,
    "--mane": c.accent, "--mane-hover": mix(c.accent, light ? "#000000" : "#ffffff", 0.18), "--on-mane": inkOn(c.accent),
    "--run": c.running, "--pass": c.passed, "--fail": c.failed, "--warn": c.warning,
  };
}
