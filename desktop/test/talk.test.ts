import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { pieces, Prose, Writing } from "../src/window/talk.js";

const html = (text: string) => renderToStaticMarkup(createElement(Prose, { text })).replace(/>\n+</g, "><");

describe("an answer while it is being written", () => {
  const text = [
    "# Found\n\nTwo things in `a.ts`:\n\n- one\n\n- two\n\n  more on two\n\nThen this.\nStill this.",
    "```ts\nconst a = 1;\n\nconst b = 2;\n    ```\n\nstill code\n```\n\nAfter the code.",
    "1. first\n\n   ```\n   x\n\n   ```\n\n2. second\n\nTitle\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n**Bold** start.\n\n> quoted\n\nEnd.",
  ].join("\n\n");

  it("reads the same in pieces as whole, however far it has come", () => {
    expect(pieces(text).length).toBeGreaterThan(5);
    for (let end = 1; end <= text.length; end++) {
      const now = text.slice(0, end);
      expect(pieces(now).join("\n")).toBe(now);
      expect(pieces(now).map(html).join("")).toBe(html(now));
    }
  });

  it("is not cut when a link's address or HTML may reach from one piece to another", () => {
    for (const whole of ["See [it][1].\n\nMore.\n\n[1]: https://example.com", "<pre>\n\nText\n\n</pre>\n\nMore."]) expect(pieces(whole)).toEqual([whole]);
  });

  it("changes only its last piece as it grows", () => {
    const [before, after] = [pieces("One.\n\nTwo"), pieces("One.\n\nTwo and more")];
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(renderToStaticMarkup(createElement(Writing, { text: "One.\n\nTwo" }))).toContain("<p>Two</p>");
  });
});
