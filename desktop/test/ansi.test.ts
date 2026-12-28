import { describe, expect, it } from "vitest";
import { pieces } from "../src/window/ansi.js";

describe("a status line in the window", () => {
  it("has the terminal's colours, and no trace of its codes", () => {
    expect(pieces("a \x1b[1;38;2;255;0;16mb\x1b[0m\x1b[48;5;196mc\x1b[49m d")).toEqual([
      { text: "a " }, { text: "b", bold: true, color: "#ff0010" }, { text: "c", background: "#ff0000" }, { text: " d" },
    ]);
    expect(pieces("\x1b]8;;https://x.example\x07x\x1b]8;;\x07").map((p) => p.text).join("")).toBe("x");
    expect(pieces("\x1b[7mx")[0]).toMatchObject({ color: "var(--ground)", background: "var(--text)" });
    expect(pieces("\x1b[31mx\x1b[92my").every((p) => p.color?.startsWith("#"))).toBe(true);
  });
});
