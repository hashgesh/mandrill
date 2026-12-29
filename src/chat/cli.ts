import { spawn } from "node:child_process";
import { runCommandGate } from "../work/gates.js";
import { permissions } from "../work/shell.js";
import { dropAhead } from "../agents/sdk.js";
import { talkAhead, talkWith } from "../agents/talk.js";
import { vervet } from "../agents/vervet.js";
import { ASK_ENV, askInTerminal, asker, type ApartMessage, type PermissionMessage, type PermissionReply, type WorkingMessage } from "../cli-ask.js";
import { loadConfig, readyModels, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import type { ChatEvent, ChatMessage, ToChat, TurnAsked } from "./events.js";
import type { Asked } from "../tui/commands.js";
import type { CrewDeps } from "./tools.js";
import { runTurn } from "./turn.js";

/** `mandrill chat`: one turn, with the TUI or the desktop app at the other end of the IPC channel, or in a plain terminal. */

/** Runs a command of this CLI; what its agents ask is put to the user here. */
function runSelf(root: string, signal: AbortSignal, tell: (e: ChatEvent) => void): CrewDeps["cli"] {
  return (args) =>
    new Promise((resolve) => {
      const ask = asker();
      const proc = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], {
        cwd: root,
        windowsHide: true,
        // In the desktop app this program is Electron, which only so runs as Node.
        env: { ...process.env, NO_COLOR: "1", ...(ask ? { [ASK_ENV]: "1" } : {}), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      const stop = () => void proc.kill("SIGINT");
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      proc.on("message", (m: PermissionMessage | ApartMessage | WorkingMessage) => {
        if (m?.type === "working") return tell({ kind: "working", working: m.working });
        if (m?.type !== "permission") return;
        const reply = (answer: PermissionReply["answer"]) => void proc.send?.({ type: "permission", id: m.id, answer } satisfies PermissionReply, () => {});
        if (!ask) return reply({ allow: false });
        void ask(m.question, signal).then(reply, () => reply({ allow: false }));
      });
      let stdout = "";
      let said = "";
      let rest = "";
      proc.stdout!.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      proc.stderr!.setEncoding("utf8").on("data", (c: string) => {
        said = (said + c).slice(-8000);
        const lines = (rest + c).split(/\r?\n/);
        rest = lines.pop()!;
        for (const l of lines) if (l.trim()) tell({ kind: "line", text: l });
      });
      const done = (code: number | null) => {
        signal.removeEventListener("abort", stop);
        if (rest.trim()) tell({ kind: "line", text: rest });
        resolve({ code, stdout, said });
      };
      proc.on("close", done);
      proc.on("error", (err) => {
        said = err.message;
        done(2);
      });
    });
}

const deps = (paths: MandrillPaths, ac: AbortController) => ({ talk: talkWith, command: runCommandGate, permissions: permissions(paths.root, asker()), look: vervet, signal: ac.signal });

/**
 * With a screen at the other end. What the user types meanwhile comes in at any time. `ahead`: the user has only begun
 * to type, so all that a turn needs is made ready, and what they sent comes later.
 */
export async function chatThroughScreen(paths: MandrillPaths, config: MandrillConfig, session: string, ahead: { planMode: boolean } | null = null): Promise<void> {
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("disconnect", () => ac.abort()); // the screen is gone
  if (!process.connected) ac.abort();
  const tell = (event: ChatEvent) => void (process.connected && process.send?.({ type: "chat", event } satisfies ChatMessage, () => {}));
  let heard: string[] = [];
  let asks = 0;
  const waiting = new Map<number, (answers: string[]) => void>();
  const turn = await new Promise<TurnAsked | null>((begin) => {
    if (ac.signal.aborted) begin(null);
    ac.signal.addEventListener("abort", () => begin(null), { once: true });
    process.on("message", (m: ToChat) => {
      if (m?.type === "start") begin(m.turn);
      else if (m?.type === "say") heard.push(m.text);
      else if (m?.type === "unsay") tell({ kind: "unsaid", count: heard.splice(0).length });
      else if (m?.type === "interrupt") ac.abort();
      else if (m?.type === "answer") waiting.get(m.id)?.(m.answers);
    });
    tell({ kind: "ready" });
    if (ahead && !ac.signal.aborted)
      void runTurn(paths, config, { ...deps(paths, ac), talk: talkAhead, cli: async () => ({ code: 2, stdout: "", said: "" }), ask: async () => [], tell: () => {}, heard: () => [] }, { text: "", talk: "", since: "", planMode: ahead.planMode }, { session, ahead: true })
        .catch(() => {}); // the turn itself says what is wrong
  });
  if (!turn) return dropAhead();
  if (ahead) {
    // The settings as they are now.
    const now = loadConfig(paths.config);
    if (JSON.stringify(now) !== JSON.stringify(config)) {
      dropAhead();
      config = now;
      await readyModels(config, "chat", (l) => console.error(l));
    }
  }
  const ask = (asked: Asked) =>
    new Promise<string[]>((resolve) => {
      const id = ++asks;
      const answer = (answers: string[]) => {
        waiting.delete(id);
        resolve(answers);
      };
      waiting.set(id, answer);
      ac.signal.addEventListener("abort", () => answer(asked.questions.map(() => "(the user stopped the work)")), { once: true });
      tell({ kind: "ask", id, asked });
    });
  const { stopped } = await runTurn(paths, config, { ...deps(paths, ac), cli: runSelf(paths.root, ac.signal, tell), ask, tell, heard: () => heard.splice(0) }, turn, { session, signal: ac.signal }).finally(dropAhead);
  if (stopped) process.exitCode = 130;
}

/** In a terminal or a pipe: the answer on stdout, everything else on stderr. */
export async function chatInTerminal(paths: MandrillPaths, config: MandrillConfig, session: string, turn: TurnAsked): Promise<void> {
  const ac = new AbortController();
  process.once("SIGINT", () => ac.abort());
  const tell = (e: ChatEvent) => {
    if (e.kind === "said") console.log(`${e.text}\n`);
    else if (e.kind === "line" || e.kind === "info" || e.kind === "bad") console.error(e.text);
    else if (e.kind === "tool") console.error(`${e.tool.bad ? "✘" : "●"} ${e.tool.title}${e.tool.bad ? `\n${e.tool.detail}` : ""}`);
    else if (e.kind === "todo") console.error(e.items.map((i) => `${i.status === "done" ? "☒" : i.status === "now" ? "▸" : "☐"} ${i.text}`).join("\n"));
    else if (e.kind === "perform") console.error(`In mandrill's own window: ${e.command}`);
  };
  const ask = process.stdin.isTTY && process.stderr.isTTY ? (a: Asked) => askInTerminal(a, ac.signal) : null;
  const { stopped } = await runTurn(paths, config, { ...deps(paths, ac), cli: runSelf(paths.root, ac.signal, tell), ask, tell, heard: () => [] }, turn, { session, signal: ac.signal });
  if (stopped) process.exitCode = 130;
}
