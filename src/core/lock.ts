import { mkdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { MandrillPaths } from "./paths.js";

/**
 * Who is at work in a project, among every Mandrill that has it open: terminals, the TUI, the desktop app.
 * A lock is a file in .mandrill/cache/locks/ naming its process. One whose process died counts for nothing.
 */

/** The user's own checkout: whoever changes files or moves HEAD there. */
export const CHECKOUT = "checkout";
/** The project's memory and kept agents, which are read, thought about and written back. */
export const MEMORY = "memory";

export interface Holder {
  /** What it is doing: the command, e.g. "mandrill do". */
  what: string;
  pid: number;
  since: string;
}
interface LockFile extends Holder {
  id: string;
  /** Where the pid means something: not the same in a container or in WSL as beside it. */
  place: string;
}

const BEAT_MS = 5_000;
/** Without a beat for this long it is given up: its pid is another program's by now, or cannot be looked up from here. */
const LOST_MS = 120_000;

const place = ((): string => {
  let ns = "";
  try {
    ns = readlinkSync("/proc/self/ns/pid");
  } catch {
    // not Linux
  }
  return [process.platform, hostname(), ns].join(" ");
})();

const fileOf = (paths: MandrillPaths, name: string) => path.join(paths.cache, "locks", `${name.replace(/[^\w.-]/g, "_")}.json`);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"; // EPERM: someone else's, but there
  }
}

/** What the file says, whether it still counts, or null without one. */
function look(file: string): { lock: LockFile | null; held: boolean } | null {
  let beat: number;
  let lock: LockFile | null = null;
  try {
    beat = statSync(file).mtimeMs;
    lock = JSON.parse(readFileSync(file, "utf8")) as LockFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    beat ??= Date.now(); // there, and perhaps still being written
  }
  return { lock, held: Date.now() - beat < LOST_MS && !(lock?.place === place && !alive(lock.pid)) };
}

const UNKNOWN: Holder = { what: "mandrill", pid: 0, since: "" };

/** Who holds it now, or null. */
export function holderOf(paths: MandrillPaths, name: string): Holder | null {
  const now = look(fileOf(paths, name));
  return now?.held ? (now.lock ?? UNKNOWN) : null;
}

/** Takes the lock and returns what gives it back, or says who has it. It is given back when the process ends, too. */
export function takeLock(paths: MandrillPaths, name: string, what: string): { release: () => void } | { holder: Holder } {
  const file = fileOf(paths, name);
  mkdirSync(path.dirname(file), { recursive: true });
  const mine: LockFile = { id: randomUUID(), what, pid: process.pid, since: new Date().toISOString(), place };
  for (let tries = 0; tries < 5; tries++) {
    try {
      writeFileSync(file, JSON.stringify(mine), { flag: "wx" });
      return { release: hold(file, mine) };
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      // Windows says EPERM or the like for a file that is just being deleted.
      if (process.platform === "win32" && tries < 4 && ["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) continue;
      if (code !== "EEXIST") throw err;
    }
    const now = look(file);
    if (now?.held) return { holder: now.lock ?? UNKNOWN };
    if (now) clear(file);
  }
  return { holder: look(file)?.lock ?? UNKNOWN };
}

/** Takes a dead process's lock away. Only one process at a time may, or the second would take away the first one's new lock. */
function clear(file: string): void {
  const guard = `${file}.clearing`;
  try {
    writeFileSync(guard, "", { flag: "wx" });
  } catch {
    // Held for an instant only; one left by a process that died there is in the way of nobody for long.
    const since = statSync(guard, { throwIfNoEntry: false })?.mtimeMs;
    if (since !== undefined && Date.now() - since > LOST_MS) rmSync(guard, { force: true });
    return;
  }
  try {
    if (look(file)?.held === false) rmSync(file, { force: true });
  } finally {
    rmSync(guard, { force: true });
  }
}

function hold(file: string, mine: LockFile): () => void {
  const isMine = () => look(file)?.lock?.id === mine.id;
  const beat = setInterval(() => {
    try {
      if (isMine()) utimesSync(file, new Date(), new Date());
    } catch {
      // the next beat may do
    }
  }, BEAT_MS);
  beat.unref();
  const release = () => {
    clearInterval(beat);
    process.off("exit", release);
    try {
      if (isMine()) rmSync(file, { force: true });
    } catch {
      // it lapses with this process
    }
  };
  process.on("exit", release);
  return release;
}

/** Does `work` with the lock, waiting for it up to `waitMs`; then goes on without it, since it only orders what is worth ordering. */
export async function inTurn<T>(paths: MandrillPaths, name: string, what: string, work: () => Promise<T>, opts: { signal?: AbortSignal; waitMs?: number } = {}): Promise<T> {
  const until = Date.now() + (opts.waitMs ?? 300_000);
  let got = takeLock(paths, name, what);
  while ("holder" in got && Date.now() < until && !opts.signal?.aborted) {
    await sleep(250);
    got = takeLock(paths, name, what);
  }
  try {
    return await work();
  } finally {
    if ("release" in got) got.release();
  }
}

/** "mandrill do, since 14:03 (process 4711)" */
export function sayHolder(h: Holder): string {
  const at = new Date(h.since);
  return `${h.what}${Number.isNaN(at.getTime()) ? "" : `, since ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`}${h.pid ? ` (process ${h.pid})` : ""}`;
}
