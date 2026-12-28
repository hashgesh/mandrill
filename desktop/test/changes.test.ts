import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { changesIn, commit, countChanges } from "../src/changes.js";
import { noticeFor } from "../src/notice.js";
import { diffRows } from "../src/window/diff.js";

function repo(files: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mandrill-changes-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (name: string, text: string | Buffer) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  for (const [name, text] of Object.entries(files)) write(name, text);
  if (Object.keys(files).length) git("add", "-A"), git("commit", "-q", "-m", "initial");
  return { root, git, write };
}
const LONG = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";

describe("what changed", () => {
  it("lists changed, new, deleted, renamed and binary files, each with its own patch, but not Mandrill's state", async () => {
    const { root, git, write } = repo({ "a.ts": "one\ntwo\n", "gone.ts": "x\n", "old name.ts": LONG, "z.ts": "z\n" });
    write("a.ts", "one\n\rdiff --git a/x b/x\n");
    rmSync(path.join(root, "gone.ts"));
    git("mv", "old name.ts", "yeni ad ş.ts");
    write("z.ts", "zz\n");
    write("new\tfile.ts", "n\n");
    write("pic.bin", Buffer.from([1, 0, 2]));
    write(".mandrill/graphs/p/graph.json", "{}");
    const { files, hidden } = await changesIn(root);
    expect(hidden).toBe(0);
    expect(files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([
      ["a.ts", "changed", 1, 1],
      ["gone.ts", "deleted", 0, 1],
      ["new\tfile.ts", "added", 1, 0],
      ["pic.bin", "added", 0, 0],
      ["yeni ad ş.ts", "renamed", 0, 0],
      ["z.ts", "changed", 1, 1],
    ]);
    const patch = (name: string) => files.find((f) => f.path === name)!.patch;
    expect(patch("a.ts")).toContain("+\rdiff --git a/x b/x");
    expect(patch("z.ts")).toBe("@@ -1 +1 @@\n-z\n+zz");
    expect(patch("new\tfile.ts")).toBe("@@ -0,0 +1,1 @@\n+n");
    expect(patch("pic.bin")).toBeNull();
    expect(await countChanges(root)).toBe(6);
  });

  it("shows where a new link points and never what is there", async () => {
    const { root } = repo({ "a.ts": "a\n" });
    const secret = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-secret-")), "key");
    writeFileSync(secret, "TOP SECRET");
    symlinkSync(secret, path.join(root, "link"));
    expect((await changesIn(root)).files[0]!.patch).toBe(`@@ -0,0 +1,1 @@\n+${secret}`);
  });

  it("works before the first commit, and cuts a very long file", async () => {
    const { root, git, write } = repo();
    write("a.ts", "a\n".repeat(2000));
    git("add", "a.ts");
    const [f] = (await changesIn(root)).files;
    expect([f!.added, f!.patch!.split("\n").length, f!.more]).toEqual([2000, 1500, 501]);
    await commit(root, "first", ["a.ts"]);
    expect(await countChanges(root)).toBe(0);
  });

  it("shows what a plan's branch adds, apart from the uncommitted changes", async () => {
    const { root, git, write } = repo({ "a.ts": "a\n" });
    const base = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-b", "mandrill/p");
    write("b.ts", "b\n");
    git("add", "-A"), git("commit", "-q", "-m", "b");
    git("checkout", "-q", "main");
    write("a.ts", "changed\n");
    expect((await changesIn(root, { base, branch: "mandrill/p" })).files.map((f) => f.path)).toEqual(["b.ts"]);
  });

  it("commits just the files given, with names as they are, renames and deletions included", async () => {
    const { root, git, write } = repo({ "a.ts": "a\n", "b.ts": "b\n", "gone.ts": "x\n", "staged.ts": "s\n", "old.ts": LONG, "moved.ts": LONG.toUpperCase() });
    write("a.ts", "aa\n");
    write("*.ts", "star\n");
    write("b.ts", "bb\n");
    git("add", "b.ts"); // staged, but not asked for
    rmSync(path.join(root, "gone.ts"));
    git("rm", "-q", "staged.ts");
    git("mv", "old.ts", "new.ts");
    renameSync(path.join(root, "moved.ts"), path.join(root, "there.ts"));
    const id = await commit(root, 'say "hi" $HOME', ["a.ts", "*.ts", "gone.ts", "staged.ts", "old.ts", "new.ts", "moved.ts", "there.ts"]);
    expect(git("log", "-1", "--format=%h %s").trim()).toBe(`${id} say "hi" $HOME`);
    expect(git("status", "--porcelain").trim()).toBe("M  b.ts");
    await expect(commit(root, " ", ["b.ts"])).rejects.toThrow(/message/);
  });
});

describe("a diff's rows", () => {
  it("number the lines on both sides", () => {
    expect(diffRows("@@ -4,2 +4,2 @@ function a() {\n same\n-- old\r\n++ new\n\\ No newline at end of file").map((r) => [r.kind, r.old, r.new, r.text])).toEqual([
      ["hunk", null, null, "function a() {"],
      ["same", 4, 4, "same"],
      ["removed", 5, null, "- old"],
      ["added", null, 5, "+ new"],
      ["note", null, null, "No newline at end of file"],
    ]);
    expect(diffRows("")).toEqual([]);
  });
});

describe("notices", () => {
  const idle = { busy: null, permit: null, asking: null };
  const busy = { ...idle, busy: { label: "run", since: 0 } };
  const permit = { id: 1, since: 0, question: { agent: "Capuchin", command: "npm i\nx", why: "", rules: null } } as never;

  it("tell of a command to allow once, of a question, and of how longer work ended", () => {
    expect(noticeFor(busy, { ...busy, permit }, false, 9000)).toEqual({ title: "Capuchin wants to run a command", body: "npm i" });
    expect(noticeFor({ ...busy, permit }, { ...busy, permit }, false, 9000)).toBeNull();
    expect(noticeFor(busy, { ...idle, asking: { id: "q", questions: [{ question: "Which?", options: [] }] } }, false, 100)?.body).toBe("Which?");
    expect(noticeFor(busy, idle, false, 9000)?.title).toBe("Mandrill is done");
    expect(noticeFor(busy, idle, true, 9000)?.title).toBe("Mandrill stopped");
  });

  it("stay away from short work, work that goes on, and a project just opened", () => {
    expect(noticeFor(busy, idle, false, 1000)).toBeNull();
    expect(noticeFor(busy, busy, false, 9000)).toBeNull();
    expect(noticeFor(null, idle, false, 9000)).toBeNull();
  });
});
