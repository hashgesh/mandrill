import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sessionsDir } from "./paths.js";

/** The user's own word on agents' commands in one project. Outside the repository: it must not come with a clone. */

export const RULE_KINDS = ["allow", "ask", "deny"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
/** From the strictest on. ask = the user is asked; auto = Vervet looks first and the user is asked about the rest; allow = nobody is. */
export const SHELL_MODES = ["off", "ask", "auto", "allow"] as const;
export type ShellMode = (typeof SHELL_MODES)[number];

export interface PermissionRules extends Record<RuleKind, string[]> {
  /** Over the config's, when set. */
  mode?: ShellMode;
  /** The model that looks at commands in auto mode; over the config's too. */
  model?: string;
}

export const permissionsFile = (root: string): string => path.join(sessionsDir(root), "permissions.json");

export function readPermissions(root: string): PermissionRules {
  let raw: Record<string, unknown> = {};
  try {
    raw = (JSON.parse(readFileSync(permissionsFile(root), "utf8")) ?? {}) as Record<string, unknown>;
  } catch {
    // None given yet.
  }
  const list = (k: RuleKind) => (Array.isArray(raw[k]) ? raw[k].filter((r): r is string => typeof r === "string" && r.trim() !== "") : []);
  const mode = SHELL_MODES.find((m) => m === raw.mode);
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  return { allow: list("allow"), ask: list("ask"), deny: list("deny"), ...(mode ? { mode } : {}), ...(model ? { model } : {}) };
}

export function changePermissions(root: string, change: (now: PermissionRules) => PermissionRules): PermissionRules {
  const next = change(readPermissions(root));
  mkdirSync(path.dirname(permissionsFile(root)), { recursive: true });
  writeFileSync(permissionsFile(root), JSON.stringify(next, null, 2) + "\n");
  return next;
}

/** Puts a rule under one kind, taking it out of the others: the last word counts. */
export const addRules = (root: string, kind: RuleKind, rules: string[]): PermissionRules =>
  changePermissions(root, (now) => {
    const next = { ...now };
    for (const k of RULE_KINDS) next[k] = now[k].filter((r) => !rules.includes(r));
    next[kind] = [...next[kind], ...new Set(rules)];
    return next;
  });

/** Whether there was such a rule. */
export function removeRule(root: string, rule: string): boolean {
  const now = readPermissions(root);
  if (!RULE_KINDS.some((k) => now[k].includes(rule))) return false;
  changePermissions(root, (n) => ({ ...n, allow: n.allow.filter((r) => r !== rule), ask: n.ask.filter((r) => r !== rule), deny: n.deny.filter((r) => r !== rule) }));
  return true;
}
