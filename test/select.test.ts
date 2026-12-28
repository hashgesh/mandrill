import { expect, it } from "vitest";
import { clipboardCommand, osc52 } from "../src/tui/clipboard.js";
import { mouseEvents, mouseWorks, paint, selectedParts, textOf } from "../src/tui/select.js";

const SCREEN = ["\x1b[1m● Making the change\x1b[22m   ", "    npm test", "", "      12 passed", "  你好 there"];
const pick = (a: [number, number], b: [number, number]) => textOf(selectedParts(SCREEN, { row: a[0], col: a[1] }, { row: b[0], col: b[1] }));

it("reads the wheel and the left button from what the terminal sends", () => {
  expect(mouseEvents("x\x1b[<0;3;1M\x1b[<32;9;2M\x1b[<0;9;2m\x1b[<64;1;1M\x1b[<65;1;1M\x1b[<2;1;1M")).toEqual([
    { kind: "press", row: 0, col: 2 },
    { kind: "drag", row: 1, col: 8 },
    { kind: "release", row: 1, col: 8 },
    { kind: "wheel", up: true },
    { kind: "wheel", up: false },
  ]);
});

it("takes the text between two cells, either way round, without colours, margins and trailing blanks", () => {
  expect(pick([0, 2], [0, 7])).toBe("Making");
  expect(pick([0, 7], [0, 2])).toBe("Making");
  expect(pick([0, 9], [3, 80])).toBe("the change\nnpm test\n\n  12 passed");
  expect(pick([1, 0], [3, 80])).toBe("npm test\n\n  12 passed");
  expect(pick([4, 3], [4, 4])).toBe("你好"); // half of a wide character is all of it
  expect(pick([2, 0], [2, 5])).toBe("");
});

it("paints the selection where it stands and puts the cursor back", () => {
  const parts = selectedParts(SCREEN, { row: 4, col: 4 }, { row: 4, col: 5 });
  expect(paint(SCREEN, [], parts)).toBe("\x1b7\x1b[5;5H\x1b[0;7m好\x1b[0m\x1b8");
  expect(paint(SCREEN, [1], [])).toBe("\x1b7\x1b[2;1H\x1b[0m    npm test\x1b[0m\x1b[K\x1b8");
});

it("leaves the mouse to a Windows terminal whose Node does not pass it on", () => {
  expect(["22.12.0", "22.17.0", "23.9.0", "24.1.0", "24.2.0", "26.0.0"].map((v) => mouseWorks("win32", v))).toEqual([false, true, false, false, true, true]);
  expect(mouseWorks("linux", "22.12.0")).toBe(true);
});

it("copies through the terminal, and through the system's own program where the clipboard is this machine's", () => {
  expect(osc52("é")).toBe("\x1b]52;c;w6k=\x07");
  expect(clipboardCommand("é", "win32", {})).toMatchObject({ command: "powershell.exe", input: "w6k=" });
  expect(clipboardCommand("x", "darwin", {})?.command).toBe("pbcopy");
  expect(clipboardCommand("x", "linux", { DISPLAY: ":0" })?.command).toBe("xclip");
  expect(clipboardCommand("x", "linux", {})).toBeNull();
  expect(clipboardCommand("x", "darwin", { SSH_CONNECTION: "1" })).toBeNull();
});
