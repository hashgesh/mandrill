import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { section } from "../agents/capuchin.js";
import { effortNote } from "../agents/openai.js";
import { recallTool } from "../agents/recall.js";
import { tool } from "../agents/sdk.js";
import { skillList, skillTool } from "../agents/skill.js";
import { ASIDE, PLAN_MODE, TALK_SYSTEM_PROMPT, type TalkRunner } from "../agents/talk.js";
import type { LookRunner } from "../agents/vervet.js";
import { shellTool } from "../agents/worker.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import { userConfigFile } from "../core/paths.js";
import { CHECKOUT, sayHolder, takeLock } from "../core/lock.js";
import { modelNow } from "../core/network.js";
import { beforeDir, type MandrillPaths } from "../core/paths.js";
import { externalModel } from "../core/providers.js";
import { memoryAccess } from "../memory/access.js";
import { withCtx } from "../obs/ledger.js";
import { loadSkills } from "../skills/store.js";
import type { Asked } from "../tui/commands.js";
import { FolderGuard, WriteGuard, type WriteCheck } from "../work/contract.js";
import { freeShell, freeShellNote } from "../work/direct.js";
import type { CommandRunner } from "../work/gates.js";
import { newRunId, snapshotDirty } from "../work/run.js";
import type { Permissions } from "../work/shell.js";
import type { ChatEvent, Meter, TurnAsked } from "./events.js";
import { callingShown, callShown, resultShown } from "./shown.js";
import { keepCall, loadChat, printOf, saveChat, type ChatState } from "./store.js";
import { crewTools, type CrewDeps } from "./tools.js";

/**
 * One turn of the conversation with Mandrill: from what the user typed until the agent has nothing more to do. The
 * agent works freely in the user's folder; around it code keeps what the crew's work has too: the checkout's lock, the
 * guard on secrets, the user's word on commands, a copy of each file before its first edit, and the project's checks.
 */

export interface TurnDeps {
  talk: TalkRunner;
  command: CommandRunner;
  permissions: Permissions;
  look?: LookRunner;
  cli: CrewDeps["cli"];
  ask: ((a: Asked) => Promise<string[]>) | null;
  tell: (e: ChatEvent) => void;
  /** What the user typed since it was last asked. */
  heard: () => string[];
}

const MAX_INSTRUCTIONS = 60_000;

/** The project's CLAUDE.md with what it imports, and AGENTS.md; then the user's own, for every project. */
export function instructions(root: string, home = homedir()): string {
  const guard = new WriteGuard(root, []);
  const seen = new Set<string>();
  const read = (file: string, depth: number): string => {
    const abs = path.resolve(root, file);
    if (seen.has(abs) || depth > 4 || !existsSync(abs) || !guard.checkRead(abs).ok) return "";
    seen.add(abs);
    try {
      return readFileSync(abs, "utf8")
        .replace(/<!--[^]*?-->/g, "")
        .replace(/^@(\S+)\s*$/gm, (line, to: string) => read(path.join(path.dirname(abs), to), depth + 1) || line)
        .trim();
    } catch {
      return "";
    }
  };
  const project = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].map((f) => read(f, 0));
  const mine = [path.join(path.dirname(userConfigFile()), "AGENTS.md"), path.join(home, ".claude", "CLAUDE.md")].find((f) => existsSync(f));
  let own = "";
  try {
    own = mine ? readFileSync(mine, "utf8").trim() : "";
  } catch {
    // The project's own do without it.
  }
  return [own && `# The user's own, for every project\n\n${own}`, ...project].filter(Boolean).join("\n\n").slice(0, MAX_INSTRUCTIONS);
}

/** More would cost every call more than the look around it saves. */
const MAX_LISTED = 200;
/** The project's files by name, so that the first step can be reading the right ones; "" when there are too many. */
export function fileList(root: string): string {
  try {
    const guard = new WriteGuard(root, []);
    const all = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0");
    const names = [...new Set(all)].filter((f) => f && !f.startsWith(".mandrill/") && !/[\x00-\x1f<>]/.test(f));
    return names.length > MAX_LISTED ? "" : names.filter((f) => guard.checkRead(f).ok).sort().join("\n");
  } catch {
    return ""; // too much for git to say, or none here
  }
}

/** Holds the checkout from the first change on, copies files before an edit, and lets nothing change in plan mode. */
class TalkGuard extends FolderGuard {
  constructor(root: string, writes: string[], before: string, private readonly hold: () => string | null) {
    super(root, writes, before);
  }
  override check(file: string): WriteCheck {
    // Looked at first without the copy, so that a refused write takes no lock.
    const reason = this.hold();
    return reason ? { ok: false, reason } : super.check(file);
  }
}

export async function runTurn(paths: MandrillPaths, config: MandrillConfig, d: TurnDeps, asked: TurnAsked, o: { session: string; signal?: AbortSignal; /** Only have the agent started: what is asked comes later. */ ahead?: boolean }): Promise<{ stopped: boolean }> {
  const { root } = paths;
  const { signal } = o;
  const runId = newRunId(new Date());
  const model = config.chat.model ?? config.model;
  const of = externalModel(modelNow(model))?.provider.name ?? "claude";
  const known = loadChat(root, o.session);
  const state: ChatState = known?.of === of ? known : { of, past: null, turns: [] };

  // Whoever changes files here has the checkout to themselves; the crew takes it for itself.
  let release: (() => void) | null = null;
  const letGo = () => {
    release?.();
    release = null;
  };
  const hold = (): string | null => {
    if (asked.planMode) return "plan mode is on, so nothing is changed now";
    if (release || paths.plain) return null;
    const got = takeLock(paths, CHECKOUT, "mandrill");
    if ("holder" in got) return `another Mandrill is changing files in this checkout (${sayHolder(got.holder)}). Use delegate with where "worktree", or tell the user`;
    release = got.release;
    return null;
  };
  const before = beforeDir(root, runId);
  const guard = new TalkGuard(root, ["**"], before, hold);

  const { gates } = config.work;
  const checks = !paths.plain && !asked.planMode && gates.length > 0;
  const snapshot = () => (checks ? snapshotDirty(root) : new Map<string, string>());
  const print = (s: Map<string, string>) => JSON.stringify([...s].sort());
  const start = o.ahead || asked.aside ? new Map<string, string>() : snapshot();
  /** The files as they were when the checks last passed. */
  let good = print(start);
  /** And when they last failed: without a change since, they would only fail again. */
  let bad = "";
  /** The files as they were when a check passed, whoever ran it. */
  const passed = new Map<string, string>();
  let repairs = 0;
  /** What failed, or null. */
  const check = async (): Promise<string | null> => {
    const now = print(snapshot());
    for (const command of gates) {
      if (passed.get(command) === now) continue;
      d.tell({ kind: "doing", text: `checking: ${command}` });
      const r = await d.command(command, root, config.work.gateTimeoutSec * 1000, signal);
      if (signal?.aborted) return null;
      d.tell({ kind: "tool", tool: { title: `Check(${command})`, detail: r.passed ? "passed" : `${r.timedOut ? "timed out" : `exit code ${r.exitCode}`}\n${r.outputTail.trim()}`, ...(r.passed ? {} : { bad: true }) } });
      if (r.passed) passed.set(command, print(snapshot()));
      else bad = print(snapshot());
      if (!r.passed) return `$ ${command}\n${r.timedOut ? "timed out" : `exited with ${r.exitCode}`}. Output (tail):\n${r.outputTail}`;
    }
    good = print(snapshot());
    return null;
  };

  const skills = loadSkills(paths, config);
  const memory = paths.plain ? undefined : memoryAccess(paths, config);
  const { mode } = config.work.shell;
  /** A check Mandrill ran itself need not run again at the end. */
  const command: CommandRunner = async (line, ...rest) => {
    const r = await d.command(line, ...rest);
    if (checks && r.passed && gates.includes(line)) passed.set(line, print(snapshot()));
    return r;
  };
  const tools = [
    ...(mode === "off" ? [] : [shellTool(freeShell(paths, config, { ...d, command }, { agent: "Mandrill", guard, task: asked.text, signal, onEvent: (e) => d.tell({ kind: "line", text: e }), hold }))]),
    ...(checks ? [tool("run_gates", "Runs the project's checks in order, up to the first failure, and returns its output.", {}, async () => {
      const failed = await check();
      return { content: [{ type: "text" as const, text: failed ?? "All passed." }] };
    })] : []),
    ...(memory ? [recallTool(memory.recall)] : []),
    ...(skills.length ? [skillTool(skills)] : []),
    ...crewTools({
      cli: async (args) => {
        letGo();
        d.tell({ kind: "crew", args });
        const r = await d.cli(args).finally(() => d.tell({ kind: "crewDone" }));
        // What the crew left has passed its own checks, or it said which did not.
        if (args[0] === "do" || args[0] === "merge") good = print(snapshot());
        return r;
      },
      ask: d.ask,
      tell: d.tell,
      dirty: () => snapshotDirty(root).size > 0,
      plain: !!paths.plain,
      planMode: !!asked.planMode,
    }),
  ];

  const list = skillList(skills);
  const systemPrompt = [
    TALK_SYSTEM_PROMPT,
    "",
    paths.plain ? "This folder is no git repository. The user is here to set something up or configure it, or to work on files. Nothing but your copies brings a file back, so look before you change, and copy what you change with commands. Install a program only when it is asked for or needed, and say from where. What needs administrator rights cannot run here: give the user the command. Never put a password, key or token into a command or a file.\n" : "",
    ...section("commands", mode === "off" ? "You have no shell." : freeShellNote(config, d.permissions)),
    ...section("checks", checks ? gates.join("\n") : undefined),
    ...section("skills", list && `${list}\nSkills say how a certain kind of work is done well. When one fits what the user asks, or they name it, read it with the skill tool first and follow it.`),
    ...section("project_instructions", instructions(root)),
  ].join("\n");

  const files = () => guard.changed().map((p) => ({ path: p, was: existsSync(path.join(before, p)), left: printOf(path.join(root, p)) }));
  const { past } = state;
  const turn = { prompt: asked.typed ?? asked.text, past: past && ("messages" in past ? { count: past.messages.length } : { session: past.session, at: past.at }), before, files: [] as ReturnType<typeof files> };
  if (!asked.compact) state.turns.push(turn as ChatState["turns"][number]);
  const keep = () => {
    turn.files = files();
    saveChat(root, o.session, state);
  };
  const compose = (fresh: boolean) =>
    [
      ...(fresh ? section("project_memory", memory?.brief(asked.text)) : []),
      ...(fresh && !paths.plain && !asked.compact ? section("files", fileList(root)) : []),
      ...section(fresh ? "conversation" : "since_your_last_turn", fresh ? asked.talk : asked.since),
      ...section("situation", asked.situation),
      ...(asked.planMode ? [PLAN_MODE, ""] : []),
      asked.text,
    ].join("\n");

  const meter: Meter = { usage: null, window: null, apiMs: 0, added: 0, removed: 0, ...known?.meter, session: null };
  state.meter = meter;
  if (known?.of !== of) meter.window = null;
  const apiBefore = meter.apiMs;
  const metered = () => d.tell({ kind: "meter", meter: { ...meter } });

  const effort = effortOf(config);
  const learned = state.effort?.model === model && state.effort.asked === effort ? state.effort : null;
  let calling = "";
  let wrote = 0;
  let waited = 0;
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  const agent = {
    cwd: root,
    systemPrompt,
    guard,
    model,
    effort: learned ? (learned.got ?? undefined) : effort,
    // One that keeps the whole conversation reads as it sees fit; the tool has limits of its own.
    largeFileBytes: Infinity,
    tools,
    signal,
  };
  /** A side question: answered from the past as it stands, of which nothing is changed or kept. */
  const beside = async (earlier: NonNullable<TurnAsked["aside"]>): Promise<{ stopped: boolean }> => {
    let said = false;
    const ask = (from: ChatState["past"]) =>
      d.talk({
        ...agent,
        prompt: [
          ...(from ? [] : [...section("project_memory", memory?.brief(asked.text)), ...section("conversation", asked.talk)]),
          ...section("happening_now", asked.situation),
          ...section("earlier_side_questions", earlier.map((e) => `Q: ${e.question}\nA: ${e.answer}`).join("\n\n")),
          ASIDE,
          "",
          asked.text,
        ].join("\n"),
        talk: {
          ...(from ? { past: from } : {}),
          aside: true,
          heard: () => [],
          next: async () => null,
          onText: (text, start) => d.tell({ kind: "text", text, ...(start ? { start } : {}) }),
          onSaid: (text) => {
            said = true;
            d.tell({ kind: "said", text });
          },
          onCall: () => {},
          onResult: () => {},
          onPast: () => {},
          onCompacted: () => {},
        },
      });
    try {
      return await ask(past);
    } catch (err) {
      if (signal?.aborted) return { stopped: true };
      if (said) return { stopped: false }; // it wanted to go on with a tool; what it said stands
      // A past in the middle of a step is not taken by every provider: the transcript then does.
      if (!past) throw err;
      return ask(null);
    }
  };
  const go = (from: ChatState["past"]) =>
    d.talk({
      ...agent,
      prompt: compose(from === null),
      talk: {
        ...(from ? { past: from } : {}),
        compact: asked.compact,
        heard: () => {
          const said = d.heard();
          if (said.length) d.tell({ kind: "heard", count: said.length });
          return said;
        },
        next: async () => {
          if (!checks) return null;
          const now = print(snapshot());
          if (now === good) return null;
          if (now === bad) {
            d.tell({ kind: "bad", text: "The checks still fail; the changes are in your folder as they are." });
            return null;
          }
          const failed = await check();
          if (!failed || signal?.aborted) return null;
          if (repairs++ >= config.work.maxRepairs) {
            d.tell({ kind: "bad", text: "The checks still fail; the changes are in your folder as they are." });
            return null;
          }
          return `Mandrill ran the project's checks on the changes, and one failed. Fix the cause, or if it failed before your change too, say so.\n\n${failed}`;
        },
        onText: (text, start) => d.tell({ kind: "text", text, ...(start ? { start } : {}) }),
        onThought: (text) => d.tell({ kind: "thought", text }),
        onCalling: (name, args) => {
          const text = callingShown(name, args, root);
          if (text !== calling) d.tell({ kind: "doing", text: (calling = text) });
        },
        onEffort: (asked, got) => {
          state.effort = { model, asked, got };
          keep();
          d.tell({ kind: "info", text: effortNote(model, asked, got) });
        },
        onSaid: (text) => d.tell({ kind: "said", text }),
        onCall: (c) => {
          calling = "";
          calls.set(c.id, c);
          for (const e of callShown(c.name, c.input, root)) d.tell(e);
        },
        onResult: (r) => {
          const c = calls.get(r.id);
          const shown = c && resultShown(c.name, c.input, r, root);
          if (shown) d.tell({ kind: "tool", tool: shown });
          if (!shown?.diff) return;
          for (const l of shown.detail.split("\n")) l.startsWith("+") ? meter.added++ : l.startsWith("-") && meter.removed++;
          metered();
        },
        onUsed: (u) => {
          if (u.usage) meter.usage = u.usage;
          if (u.reply) {
            wrote += u.reply.usage.output;
            waited += u.reply.ms;
            if (wrote && waited) meter.speed = Math.round((wrote / waited) * 10_000) / 10;
            keepCall(root, o.session, model, u.reply);
          }
          if (u.window) meter.window = u.window;
          if (u.apiMs) meter.apiMs = apiBefore + u.apiMs;
          if (u.limit) meter.limits = { ...meter.limits, [u.limit.of]: { used_percentage: u.limit.percent, ...(u.limit.resetsAt ? { resets_at: u.limit.resetsAt } : {}) } };
          metered();
        },
        onPast: (p) => {
          state.past = p;
          meter.session = "session" in p ? p.session : null;
          keep();
        },
        // The messages before it are gone, and with them the places to go back to.
        onCompacted: () => {
          if (of !== "claude") state.turns.length = 0;
          meter.usage = null;
          keep();
          d.tell({ kind: "info", text: "The conversation so far was summed up, to make room." });
        },
      },
    });
  if (o.ahead) return go(past);
  if (asked.aside) return beside(asked.aside);
  try {
    if (asked.compact && !past) {
      d.tell({ kind: "info", text: "There is nothing to sum up yet." });
      return { stopped: false };
    }
    return await withCtx({ runId }, () =>
      go(past).catch((err: Error) => {
        // Claude Code clears old sessions away; the transcript stands in for one.
        if (!past || asked.compact || !/no (?:conversation|message) found/i.test(err.message)) throw err;
        return go(null);
      }),
    );
  } finally {
    letGo();
    if (!asked.compact) keep();
  }
}

