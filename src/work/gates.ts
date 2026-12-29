import { spawn } from "node:child_process";
import type { Finding } from "../review/findings.js";

export interface CommandGateResult {
  type: "command";
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** Last part of combined stdout/stderr; what a repair agent needs to see. */
  outputTail: string;
  durationMs: number;
}

export interface ReviewGateResult {
  type: "review";
  passed: boolean;
  summary: string;
  blocking: Finding[];
  reportPath: string;
  costUsd: number;
}

export interface ContractGateResult {
  type: "contract";
  passed: boolean;
  violations: string[];
}

export type GateResult = CommandGateResult | ReviewGateResult | ContractGateResult;

export type CommandRunner = (command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv, /** Characters of output to keep. */ keep?: number) => Promise<CommandGateResult>;

const TAIL_BYTES = 8_000;
export const KILL_GRACE_MS = 5_000;

/** `graceMs`: how long a gate gets after SIGTERM before SIGKILL. */
export function makeCommandRunner(graceMs = KILL_GRACE_MS): CommandRunner {
  return (command, cwd, timeoutMs, signal, env, keep = TAIL_BYTES) => new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, { cwd, ...(env ? { env } : {}), shell: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let out = "";
    let lost = 0;
    const append = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.length > keep * 2) [lost, out] = [lost + out.length - keep, out.slice(-keep)];
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals) => {
      // The whole process group, so test runners' children die too.
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    const kill = () => {
      if (killTimer) return;
      signalGroup("SIGTERM");
      // A gate that ignores SIGTERM gets SIGKILL after a grace period.
      killTimer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });

    let done = false;
    const finish = (exitCode: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", kill);
      resolve({
        type: "command",
        command,
        passed: exitCode === 0 && !timedOut,
        exitCode,
        timedOut,
        outputTail: keep !== TAIL_BYTES && lost + out.length > keep ? `(the first ${lost + out.length - keep} characters are left out)\n${out.slice(-keep)}` : out.slice(-keep),
        durationMs: Date.now() - started,
      });
    };
    child.on("error", (err) => {
      out += `\n${err.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export const runCommandGate: CommandRunner = makeCommandRunner();

/** A format command with {files} filled in; the names come from an agent, so they are quoted and never read as options. */
export function formatCommand(template: string, files: string[]): string {
  const quote = (f: string) => (process.platform === "win32" ? `"./${f}"` : `'./${f.replaceAll("'", `'\\''`)}'`);
  return template.replaceAll("{files}", () => files.map(quote).join(" "));
}

/** Text a repair agent gets for each failed gate. */
export function describeFailures(gates: GateResult[]): string {
  const parts: string[] = [];
  for (const g of gates) {
    if (g.passed) continue;
    if (g.type === "command") {
      const why = g.timedOut ? "timed out" : `exited with ${g.exitCode}`;
      parts.push(`<failed_gate type="command" command=${JSON.stringify(g.command)}>\n${why}. Output (tail):\n${g.outputTail}\n</failed_gate>`);
    } else if (g.type === "review") {
      const findings = g.blocking
        .map((f) => `- [${f.severity}] ${f.file}${f.line != null ? `:${f.line}` : ""} ${f.title}\n  ${f.detail}${f.suggestion ? `\n  Suggested fix: ${f.suggestion}` : ""}`)
        .join("\n");
      parts.push(`<failed_gate type="review">\n${g.summary}\nBlocking findings:\n${findings}\n</failed_gate>`);
    } else {
      parts.push(`<failed_gate type="contract">\n${g.violations.join("\n")}\n</failed_gate>`);
    }
  }
  return parts.join("\n\n");
}
