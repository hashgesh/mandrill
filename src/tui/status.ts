import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Meter } from "../chat/events.js";
import { usd } from "./data.js";

/**
 * The status line. A command of the user's own prints it, as in Claude Code: it gets the same JSON on its input, so
 * what is made for Claude Code (ccstatusline) works here as it is. Without one Mandrill prints a short line itself.
 */

export const CCSTATUSLINE = "npx -y ccstatusline@latest";
/** Long enough for npx to fetch it the first time. */
const LIMIT_MS = 60_000;
const MAX_LINES = 6;
const MAX_CHARS = 64 * 1024;

export interface StatusFacts {
  root: string;
  session: string;
  title: string | null;
  /** Where Mandrill keeps what each reply took, when Claude Code keeps none of it. */
  transcript: string;
  model: string;
  effort: string;
  /** The user set it, so Mandrill's own line says it. */
  effortSet?: boolean;
  version: string;
  startedAt: number;
  now: number;
  branch: string | null;
  meter: Meter | null;
  /** What the conversation cost, the crew's work for it too. */
  costUsd: number;
}

/** "claude-opus-5-5" as "Opus 5.5"; of another provider's model its own name. */
export function modelName(model: string): string {
  const m = /^claude-([a-z]+)-(\d+(?:-\d{1,2})*)(?:-\d{8})?(?:\[.*\])?$/.exec(model);
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]!.replaceAll("-", ".")}` : model.replace(/^[^/]+\//, "");
}

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");

/** Where Claude Code keeps a session, when it does. */
function transcriptOf(root: string, session: string | null | undefined): string | null {
  if (!session) return null;
  const file = path.join(claudeDir(), "projects", root.replace(/[^a-zA-Z0-9]/g, "-"), `${path.basename(session)}.jsonl`);
  return existsSync(file) ? file : null;
}

const held = (m: Meter | null): number => (m?.usage ? m.usage.input + m.usage.cacheRead + m.usage.cacheWrite : 0);
function usedPercent(m: Meter | null): number | null {
  return m?.usage && m.window ? Math.min(100, Math.round((held(m) / m.window) * 100)) : null;
}

/** What the command reads, in the words of Claude Code. */
export function statusInput(f: StatusFacts): Record<string, unknown> {
  const { meter: m } = f;
  const u = m?.usage;
  const used = usedPercent(m);
  return {
    hook_event_name: "Status",
    cwd: f.root,
    session_id: m?.session ?? f.session,
    ...(f.title ? { session_name: f.title } : {}),
    transcript_path: transcriptOf(f.root, m?.session) ?? f.transcript,
    model: { id: f.model, display_name: modelName(f.model) },
    workspace: { current_dir: f.root, project_dir: f.root, added_dirs: [] },
    version: f.version,
    output_style: { name: "default" },
    cost: {
      total_cost_usd: f.costUsd,
      total_duration_ms: f.now - f.startedAt,
      total_api_duration_ms: m?.apiMs ?? 0,
      total_lines_added: m?.added ?? 0,
      total_lines_removed: m?.removed ?? 0,
    },
    context_window: {
      total_input_tokens: held(m),
      total_output_tokens: u?.output ?? 0,
      ...(m?.window ? { context_window_size: m.window } : {}),
      used_percentage: used,
      remaining_percentage: used === null ? null : 100 - used,
      current_usage: u ? { input_tokens: u.input, output_tokens: u.output, cache_creation_input_tokens: u.cacheWrite, cache_read_input_tokens: u.cacheRead } : null,
    },
    exceeds_200k_tokens: held(m) + (u?.output ?? 0) > 200_000,
    effort: { level: f.effort },
    ...(m?.limits ? { rate_limits: m.limits } : {}),
  };
}

const thousands = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`);

/** What Mandrill shows of itself: a line in the terminal, a bar in the desktop app. */
export interface OwnStatus {
  model: string;
  /** Null when left to Mandrill. */
  effort: string | null;
  branch: string | null;
  /** "25%", or how much it is when nobody knows what the model can hold; null before anything was said. */
  context: string | null;
  /** 0-100, when that is known. */
  used: number | null;
  /** "42 tok/s", of the last turn. */
  speed: string | null;
  cost: string | null;
  added: number;
  removed: number;
}
export function statusParts(f: StatusFacts): OwnStatus {
  const used = usedPercent(f.meter);
  return {
    model: modelName(f.model),
    effort: f.effortSet ? f.effort : null,
    branch: f.branch,
    context: used !== null ? `${used}%` : held(f.meter) > 0 ? thousands(held(f.meter)) : null,
    used,
    speed: f.meter?.speed ? `${f.meter.speed < 10 ? f.meter.speed : Math.round(f.meter.speed)} tok/s` : null,
    cost: f.costUsd > 0 ? usd(f.costUsd) : null,
    added: f.meter?.added ?? 0,
    removed: f.meter?.removed ?? 0,
  };
}

/** Mandrill's own line. */
export function ownStatus(f: StatusFacts): string {
  const s = statusParts(f);
  return [s.model, s.effort && `${s.effort} effort`, s.branch && `⎇ ${s.branch}`, s.context && `context ${s.context}`, s.speed, s.cost, s.added + s.removed > 0 && `+${s.added} -${s.removed}`].filter(Boolean).join(" · ");
}

/** Colours and links are kept; whatever else would move the cursor or change the terminal is not. */
export function cleanStatus(text: string): string[] {
  const lines = text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[^[\]])/g, (seq) => (/^\x1b\[[\d;:]*m$/.test(seq) || /^\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)$/.test(seq) ? seq : ""))
    .replaceAll("\t", "  ")
    .split(/\r\n?|\n/)
    .map((l) => l.replace(/[\x00-\x06\x08-\x1a\x1c-\x1f\x7f-\x9f]/g, ""));
  while (lines.length && !bare(lines.at(-1)!).trim()) lines.pop();
  return lines.slice(0, MAX_LINES);
}
const bare = (l: string) => l.replace(/\x1b(?:\[[\d;:]*m|\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/g, "");

/** Runs the command; its lines, or why there are none. Aborting ends it, and what it started. */
export function runStatus(command: string, input: Record<string, unknown>, o: { cwd: string; columns: number; rows: number; signal: AbortSignal }): Promise<{ lines: string[] } | { problem: string }> {
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    // cmd.exe knows no ~, which Claude Code's settings often have.
    const line = windows ? command.replace(/(^|[\s"])~(?=[\\/])/g, (_, before: string) => before + homedir()) : command;
    const proc = spawn(line, {
      // A folder's own .npmrc or node_modules must not decide what a package runner fetches and runs.
      cwd: /(?:^|[\s/\\])(?:npx|npm|bunx|bun|pnpx|pnpm|yarn|yarnpkg)(?:\.cmd|\.exe)?(?:\s|$)/i.test(line) ? homedir() : o.cwd,
      shell: true,
      windowsHide: true,
      detached: !windows, // a group of its own, so that all of it can be ended
      env: { ...process.env, COLUMNS: String(o.columns), LINES: String(o.rows), FORCE_COLOR: process.env.FORCE_COLOR ?? "3" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const end = () => {
      try {
        if (windows) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => proc.kill());
        else process.kill(-proc.pid!, "SIGKILL");
      } catch {
        // It is over already.
      }
    };
    const late = setTimeout(end, LIMIT_MS);
    late.unref();
    o.signal.addEventListener("abort", end, { once: true });
    proc.stdout.setEncoding("utf8").on("data", (c: string) => (out = (out + c).slice(0, MAX_CHARS)));
    proc.stderr.setEncoding("utf8").on("data", (c: string) => (err = (err + c).slice(-2000)));
    proc.stdin.on("error", () => {}); // it need not read its input
    proc.stdin.end(JSON.stringify(input));
    let settled = false;
    const done = (r: { lines: string[] } | { problem: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(late);
      o.signal.removeEventListener("abort", end);
      resolve(r);
    };
    proc.on("error", (e) => done({ problem: e.message }));
    proc.on("close", (code) => {
      const lines = cleanStatus(out);
      done(code === 0 && lines.length ? { lines } : { problem: code === 0 ? "it printed nothing" : err.trim().split("\n").at(-1) || (code === null ? "it was stopped" : `it ended with ${code}`) });
    });
  });
}

/** The command Claude Code is set to use for the user, or null. */
export function claudeStatusLine(): string | null {
  try {
    const { statusLine } = JSON.parse(readFileSync(path.join(claudeDir(), "settings.json"), "utf8")) as { statusLine?: { command?: unknown } };
    return typeof statusLine?.command === "string" && statusLine.command.trim() ? statusLine.command.trim() : null;
  } catch {
    return null;
  }
}
