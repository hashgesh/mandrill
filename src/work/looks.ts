import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sessionsDir } from "../core/paths.js";
import type { Look, Ruling } from "../core/topics.js";
import { redact } from "../memory/store.js";
import { SESSION_ENV } from "../obs/ledger.js";

/**
 * What became of the commands Vervet looked at in a project: so that the same command is not looked at twice in a
 * conversation, and the user can see what ran and why. Outside the repository, as the user's rules are.
 */

export interface Looked {
  at: string;
  session: string;
  /** Tells the same command in the same circumstances. */
  key: string;
  task: string;
  command: string;
  look: Look;
  decision: Ruling["decision"];
  label: string;
  /** What the user said when asked. */
  answer?: "yes" | "no";
}

const KEEP = 200;
const alone = `alone-${process.pid}-${Date.now()}`;
const session = () => process.env[SESSION_ENV] || alone;
export const sameAs = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
export const looksFile = (root: string): string => path.join(sessionsDir(root), "commands.jsonl");

/** Newest last. */
export function readLooks(root: string): Looked[] {
  let text = "";
  try {
    text = readFileSync(looksFile(root), "utf8");
  } catch {
    return []; // none yet
  }
  return text.split("\n").flatMap((l) => {
    try {
      const e = JSON.parse(l) as Looked;
      return typeof e?.command === "string" && Array.isArray(e.look?.kinds) ? [e] : [];
    } catch {
      return [];
    }
  });
}

export interface Looks {
  /** What was said of this command earlier in the conversation, the last time. */
  before(key: string): Looked | undefined;
  /** The commands that were refused in it, newest last. */
  refused(): string[];
  keep(e: Pick<Looked, "key" | "task" | "command" | "look" | "decision" | "label" | "answer">): void;
}

export function looksOf(root: string): Looks {
  const mine = () => readLooks(root).filter((e) => e.session === session());
  return {
    before: (key) => mine().findLast((e) => e.key === key),
    refused: () => [...new Set(mine().filter((e) => e.decision === "deny" || e.answer === "no").map((e) => e.command))].slice(-5),
    keep(e) {
      const entry: Looked = { at: new Date().toISOString(), session: session(), ...e, command: redact(e.command).slice(0, 300), look: { ...e.look, reason: redact(e.look.reason) } };
      try {
        mkdirSync(path.dirname(looksFile(root)), { recursive: true });
        const all = readLooks(root);
        if (all.length >= 2 * KEEP) writeFileSync(looksFile(root), [...all.slice(-KEEP), entry].map((x) => JSON.stringify(x) + "\n").join(""));
        else appendFileSync(looksFile(root), JSON.stringify(entry) + "\n");
      } catch {
        // Only a record; the command was judged all the same.
      }
    },
  };
}
