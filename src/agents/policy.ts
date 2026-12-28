import { statSync } from "node:fs";
import path from "node:path";
import type { CanUseTool, HookCallbackMatcher, HookEvent } from "@anthropic-ai/claude-agent-sdk";
import type { WriteGuard } from "../work/contract.js";

/**
 * The one place that decides whether an agent's tool call may run. It is applied
 * twice: as a PreToolUse hook, which runs for every call (auto-approved reads
 * included), and as canUseTool for anything that reaches a permission check.
 *
 * - Read: the file must be inside the repository and not secret-looking. A large file
 *   (over `largeFileBytes`) is read in ranges of at most `maxRangeLines` lines, found
 *   first with Grep; reading all of it would fill every later turn's context.
 * - Glob: lists names only; the pattern may not be absolute or climb out with "..".
 * - Grep: may return content only from a single readable file. Across a directory
 *   it may list matching files (the default mode), and only where the directory
 *   holds no secret-looking files; the agent then Reads them, and each Read is checked.
 * - Edit/Write: only for agents that write, and only within the writes contract.
 * - StructuredOutput: the SDK's own tool for returning the final report; always allowed.
 * - run_gates: only for workers given the tool; it runs the node's own gate commands, never the agent's.
 * - bash: only for workers given the tool; which command may run is decided in src/work/shell.ts, where the user is asked.
 * - recall: only for agents given the project memory; it searches Mandrill's own notes, never files.
 * - skill: only for agents given skills; it reads files of those skills, never others.
 * - Anything else: refused.
 */

/** The in-process tool worker.ts gives Capuchin and Macaque (server "mandrill", tool "run_gates"). */
export const GATE_TOOL = "mcp__mandrill__run_gates";

/** The in-process shell worker.ts gives Capuchin and Macaque. */
export const SHELL_TOOL = "mcp__mandrill__bash";

/** The in-process tool that searches the project memory (src/agents/recall.ts). */
export const RECALL_TOOL = "mcp__mandrill__recall";

/** The in-process tool that reads skills (src/agents/skill.ts). */
export const SKILL_TOOL = "mcp__mandrill__skill";

/** How the Agent SDK delivers `outputFormat` results; refusing it makes every run fail. */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

export type Decision = { allow: true } | { allow: false; reason: string };

export interface PolicyOptions {
  allowWrites: boolean;
  /** Files larger than this may only be read in ranges. */
  largeFileBytes?: number;
  maxRangeLines?: number;
  /** The worker has the run_gates tool (src/agents/worker.ts). */
  gateTool?: boolean;
  /** The worker has the bash tool. */
  shellTool?: boolean;
  /** The agent has the recall tool. */
  recallTool?: boolean;
  /** The agent has the skill tool. */
  skillTool?: boolean;
  /** Mandrill's own tools in a conversation (src/chat/tools.ts), as this turn offers them. */
  crewTools?: string[];
}

export const DEFAULT_LARGE_FILE_BYTES = 32_000;
export const DEFAULT_MAX_RANGE_LINES = 400;

function fileSize(root: string, p: string): number | null {
  try {
    const st = statSync(path.resolve(root, p));
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function isRegularFile(root: string, p: string): boolean {
  try {
    return statSync(path.resolve(root, p)).isFile();
  } catch {
    return false;
  }
}

export function decideToolCall(guard: WriteGuard, toolName: string, input: Record<string, unknown>, opts: PolicyOptions): Decision {
  const refuse = (reason: string): Decision => ({ allow: false, reason });
  const read = (p: string): Decision => {
    const c = guard.checkRead(p);
    return c.ok ? { allow: true } : refuse(c.reason);
  };

  switch (toolName) {
    case STRUCTURED_OUTPUT_TOOL:
      return { allow: true };
    case GATE_TOOL:
      return opts.allowWrites && opts.gateTool ? { allow: true } : refuse(`${toolName} is not available to this agent`);
    case SHELL_TOOL:
      return opts.allowWrites && opts.shellTool ? { allow: true } : refuse(`${toolName} is not available to this agent`);
    case RECALL_TOOL:
      return opts.recallTool ? { allow: true } : refuse(`${toolName} is not available to this agent`);
    case SKILL_TOOL:
      return opts.skillTool ? { allow: true } : refuse(`${toolName} is not available to this agent`);
    case "Read": {
      const file = str(input.file_path) ?? "";
      const allowed = read(file);
      if (!allowed.allow) return allowed;
      const size = fileSize(guard.root, file);
      const largeBytes = opts.largeFileBytes ?? DEFAULT_LARGE_FILE_BYTES;
      const maxLines = opts.maxRangeLines ?? DEFAULT_MAX_RANGE_LINES;
      if (size !== null && size > largeBytes) {
        const limit = typeof input.limit === "number" ? input.limit : null;
        if (limit === null || limit > maxLines) {
          return refuse(
            `${path.relative(guard.root, path.resolve(guard.root, file))} is ${Math.round(size / 1000)} KB, too large to read whole. ` +
              `Find the lines you need with Grep on this file (output_mode "content", with -n for line numbers), ` +
              `then Read that part with offset and a limit of at most ${maxLines} lines.`,
          );
        }
      }
      return { allow: true };
    }
    case "Glob": {
      const pattern = str(input.pattern) ?? "";
      if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
        return refuse(`glob pattern ${pattern} reaches outside the repository; use a relative pattern`);
      }
      return read(str(input.path) ?? ".");
    }
    case "Grep": {
      const target = str(input.path) ?? ".";
      const c = guard.checkRead(target);
      if (!c.ok) return refuse(c.reason);
      // Even file-name results leak content one guess at a time, so no Grep over secret files.
      if (!isRegularFile(guard.root, target)) {
        const secrets = guard.secretsUnder(c.rel);
        if (secrets.length > 0) {
          return refuse(
            `Grep over ${c.rel || "the repository root"} would search secret-looking files (${secrets.slice(0, 3).join(", ")}${secrets.length > 3 ? ", …" : ""}); search a narrower path`,
          );
        }
      }
      const mode = str(input.output_mode) ?? "files_with_matches";
      if (mode !== "files_with_matches" && !isRegularFile(guard.root, target)) {
        return refuse(
          `Grep may show matching lines only within one file. Search with output_mode "files_with_matches", then Read the files you need.`,
        );
      }
      return { allow: true };
    }
    case "Edit":
    case "Write": {
      if (!opts.allowWrites) return refuse(`${toolName} is not available to this agent`);
      const c = guard.check(str(input.file_path) ?? "");
      return c.ok ? { allow: true } : refuse(c.reason);
    }
    default:
      if (opts.crewTools?.includes(toolName)) return { allow: true };
      return refuse(`tool ${toolName} is not available to this agent`);
  }
}

/** Hooks + permission callback that apply `decideToolCall`, recording every refusal in `denied`. */
export function enforcePolicy(
  guard: WriteGuard,
  opts: PolicyOptions,
  denied: string[],
): { hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>; canUseTool: CanUseTool } {
  const decide = (toolName: string, input: Record<string, unknown>): Decision => {
    const d = decideToolCall(guard, toolName, input, opts);
    if (!d.allow) denied.push(`${toolName}: ${d.reason}`);
    return d;
  };
  return {
    hooks: {
      PreToolUse: [
        {
          onFailure: "block", // if the hook itself fails, the call does not run
          hooks: [
            async (hookInput) => {
              if (hookInput.hook_event_name !== "PreToolUse") return {};
              const input = (hookInput.tool_input ?? {}) as Record<string, unknown>;
              const d = decide(hookInput.tool_name, input);
              if (d.allow) return {};
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: `Refused by the node contract: ${d.reason}`,
                },
              };
            },
          ],
        },
      ],
    },
    // The hook has already refused anything disallowed; this only answers what is left.
    canUseTool: async (toolName, input) => {
      const d = decideToolCall(guard, toolName, input, opts);
      return d.allow
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: `Refused by the node contract: ${d.reason}` };
    },
  };
}
