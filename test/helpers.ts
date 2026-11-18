import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Creates a throwaway git repository with one committed file. */
export function tempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mandrill-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "app.ts"), "export const answer = 41;\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  return dir;
}

export function run(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
}

/** A worker prompt's own task line; the prompt also names the plan's other nodes. */
export const taskOf = (prompt: string): string => prompt.split("<task>\n")[1]?.split("\n")[0] ?? "";
