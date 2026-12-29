import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderToString, Text } from "ink";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mandrillPaths, userConfigFile } from "../src/core/paths.js";
import { loadConfig } from "../src/core/config.js";
import { saveSetting } from "../src/core/settings.js";
import { contrast, cssOf, hardToRead, isLight, themeOf, THEMES, toColor, turned } from "../src/core/theme.js";
import { addTheme, allThemes, currentTheme, findTheme, removeTheme, saveTheme, themeFile, themesDir } from "../src/core/theme-store.js";
import { menuItems, parseInput } from "../src/tui/commands.js";
import * as look from "../src/tui/theme.js";
import { openThemes, shownTheme, Themes, themesKey, themesPaste, type ThemesState } from "../src/tui/themes.js";
import type { ScreenKey } from "../src/tui/providers.js";
import { tempRepo } from "./helpers.js";

beforeEach(() => void vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-config-"))));
afterEach(() => look.applyTheme(THEMES[0]!));

describe("themes", () => {
  it("can all be read: on their background, on filled rows, and what is said on a graph's cards", () => {
    for (const t of THEMES) {
      const { ground, surface, text, ...signs } = t.colors;
      expect(contrast(text, ground), t.id).toBeGreaterThan(7);
      expect(contrast(text, surface), t.id).toBeGreaterThan(5);
      for (const [name, c] of Object.entries(signs)) expect(contrast(c, ground), `${t.id} ${name}`).toBeGreaterThan(3);
      look.applyTheme(t);
      for (const card of Object.values(look.CARD)) expect(contrast(look.INK, card), t.id).toBeGreaterThan(4.5);
      expect(contrast(look.INK_DIM, look.CARD.passed), t.id).toBeGreaterThan(3);
      expect(contrast(look.gradient(1, [[150, 95, 50], [245, 220, 175]]), look.CARD.running), t.id).toBeGreaterThan(3);
    }
  });

  it("leave the usual one to the desktop's style sheet, and give every other its own colours", () => {
    expect(cssOf(THEMES[0]!)).toEqual({});
    expect(cssOf(findTheme("nord"))).toMatchObject({ "color-scheme": "dark", "--ground": "#2e3440", "--mane": "#88c0d0" });
    expect(cssOf(findTheme("light"))["color-scheme"]).toBe("light");
  });

  it("read colours as they are typed, and turn them", () => {
    expect([toColor("#ABC"), toColor(" ff8800 "), toColor("orange"), toColor("#12345")]).toEqual(["#aabbcc", "#ff8800", null, null]);
    expect([turned("#ff0000", 120), turned("#ff0000", -120), turned("#336699", 360), turned("#000000", 0, 0.5)]).toEqual(["#00ff00", "#0000ff", "#336699", "#808080"].map((c, i) => (i === 3 ? expect.stringMatching(/^#(?:80|85|7f)/) : c)));
  });

  it("take in a file that names some colours, and say what is wrong with one that does not fit", () => {
    const bright = themeOf({ name: "\u001b[2JSun\u202e", colors: { ground: "#fff", accent: "#a50" } }, "sun");
    expect(bright).toMatchObject({ name: "[2JSun", colors: { ground: "#ffffff", accent: "#aa5500", text: THEMES[1]!.colors.text } });
    expect(isLight(bright)).toBe(true);
    expect(() => themeOf({ colors: { accent: "url(x)" } }, "x")).toThrow('"accent" is no colour');
    expect(() => themeOf({ colors: {} }, "x")).toThrow("names none of the colours");
    expect(() => themeOf([], "x")).toThrow("A theme is JSON like");
  });

  it("are kept as files of the user's, which never stand in for one of ours", () => {
    const mine = saveTheme({ name: "Işık Gecesi", colors: { accent: "#123456" } });
    expect([mine.id, saveTheme({ name: "Işık Gecesi", colors: { accent: "#123456" } }).id, saveTheme({ name: "Nord", colors: { accent: "#123456" } }).id]).toEqual(["isik-gecesi", "isik-gecesi-2", "nord-2"]);
    saveTheme({ ...mine, name: "Dusk" });
    expect(JSON.parse(readFileSync(themeFile(mine.id), "utf8"))).toMatchObject({ name: "Dusk", colors: { accent: "#123456" } });
    writeFileSync(themeFile("nord"), '{"colors":{"accent":"#000000"}}');
    writeFileSync(themeFile("broken"), "{");
    expect(findTheme("nord").colors.accent).toBe("#88c0d0");
    expect(allThemes().filter((t) => t.own).map((t) => t.id)).toEqual(["isik-gecesi", "isik-gecesi-2", "nord-2"]);
    const given = path.join(themesDir(), "..", "given.json");
    writeFileSync(given, '{"name":"Given","colors":{"accent":"#abcdef"}}');
    expect(addTheme(given).id).toBe("given");
    expect(() => addTheme("/no/such.json")).toThrow("There is no such file");
    removeTheme("given");
    expect(existsSync(themeFile("given"))).toBe(false);
    expect(existsSync(given)).toBe(true);
    expect(() => removeTheme("nord")).toThrow("of your own");
    expect(() => removeTheme("../given")).toThrow("of your own");
  });

  it("are the user's setting, never a project's", () => {
    const paths = mandrillPaths(tempRepo());
    expect(saveSetting(paths, "user", "theme", "nord")).toBe("");
    expect(currentTheme(paths.config).id).toBe("nord");
    expect(() => saveSetting(paths, "user", "theme", "none")).toThrow("There is no theme none; there are mandrill, light");
    expect(() => saveSetting(paths, "project", "theme", "light")).toThrow("The theme is set for you");
    mkdirSync(path.dirname(paths.config), { recursive: true });
    writeFileSync(paths.config, '{"theme":"light"}');
    expect(loadConfig(paths.config).theme).toBe("nord");
    writeFileSync(userConfigFile(), '{"theme":"gone"}');
    expect(currentTheme(paths.config).id).toBe("mandrill");
  });
});

describe("/theme", () => {
  const press = (s: ThemesState, ...keys: (string | [string, ScreenKey])[]) => keys.reduce<ReturnType<typeof themesKey>>((r, k) => (typeof k === "string" ? themesKey(r.state, k, {}) : themesKey(r.state, ...k)), { state: s });
  const key = (k: keyof ScreenKey, more: ScreenKey = {}): [string, ScreenKey] => ["", { [k]: true, ...more }];

  it("is typed with a theme, a file or nothing", () => {
    expect([parseInput("/theme", null), parseInput("/theme nord", null), parseInput("/theme add ~/a b.json", null), parseInput("/theme add", null)?.kind]).toEqual([{ kind: "theme", use: null }, { kind: "theme", use: "nord" }, { kind: "addTheme", file: "~/a b.json" }, "error"]);
    expect(menuItems("/theme so", { plans: [], sessions: [], shownPlan: null, session: null, model: "m", themes: THEMES }).map((m) => m.submit)).toEqual(["/theme solarized-light"]);
  });

  it("shows each theme as it is passed, and only uses the one chosen", () => {
    const s = openThemes(THEMES, "light");
    expect(shownTheme(s).id).toBe("light");
    const next = press(s, key("downArrow"));
    expect([shownTheme(next.state).id, next.wish]).toEqual(["dracula", undefined]);
    expect(press(next.state, key("return")).wish).toEqual({ kind: "use", id: "dracula" });
    expect(press(next.state, key("escape")).wish).toEqual({ kind: "close" });
    expect(press(s, "d").state.problem).toMatch(/stays/);
  });

  it("makes one's own from another, shown as it is typed", () => {
    let { state } = press(openThemes(THEMES, "nord"), "e");
    state = themesPaste(state, "#ff0000\n");
    expect(shownTheme(state)).toMatchObject({ id: "draft", colors: { accent: "#ff0000", running: "#81a1c1" } });
    expect(shownTheme(press(state, key("backspace")).state).colors.accent).toBe("#88c0d0"); // none yet
    expect(shownTheme(press(state, key("rightArrow", { shift: true })).state).colors.accent).toBe("#ff2b00");
    const toSave = Array.from({ length: 11 }, () => key("downArrow"));
    expect(press(state, ...toSave, key("return")).wish).toMatchObject({ kind: "save", theme: { name: "My Nord", colors: { accent: "#ff0000", ground: "#2e3440" } } });
    const wrong = press(state, "z", ...toSave, key("return"));
    expect(wrong.wish).toBeUndefined();
    expect(wrong.state).toMatchObject({ problem: "Accent is no colour like #f39c12.", form: { picked: 1 } });
    expect(press(state, key("escape")).state.form).toBeNull();
    const own = openThemes([...THEMES, { ...THEMES[0]!, id: "mine", name: "Mine", own: true }], "mine");
    expect(press(own, "e", key("upArrow"), key("upArrow"), key("return")).wish).toMatchObject({ kind: "save", theme: { id: "mine", name: "Mine" } });
    expect(press(own, "d").wish).toBeUndefined();
    expect(press(own, "d", "d").wish).toEqual({ kind: "remove", id: "mine" });
  });

  it("draws within its size, and changes what the screen's colours are", () => {
    const list = openThemes(THEMES, "nord");
    for (const state of [list, press(list, "e").state])
      for (const [width, height] of [[50, 10], [90, 14], [140, 20]] as const) {
        const lines = renderToString(createElement(Themes, { state, width, height, dir: "~/themes" }), { columns: width }).split("\n");
        expect(lines.length).toBeLessThanOrEqual(height);
        expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(width);
        expect(lines.join("\n")).toContain("❯");
      }
    const before = look.themeVersion;
    look.applyTheme(findTheme("nord"));
    expect([look.ACCENT, look.STATUS_COLOR.passed, look.themeVersion]).toEqual(["#88c0d0", "#a3be8c", before + 1]);
    expect(renderToString(createElement(Text, null, "x"))).toBe("x");
  });
});

describe("hardToRead", () => {
  it("names what cannot be seen, and finds nothing in ours", () => {
    expect(THEMES.map((t) => hardToRead(t.colors)).filter(Boolean)).toEqual([]);
    expect(hardToRead({ ...findTheme("nord").colors, ground: "#fdf6e3" })).toMatch(/^Hard to see on this background: Text, /);
  });
});
