import { execFile } from "node:child_process";
import { userInfo } from "node:os";

/**
 * An app opened from the dock or a menu does not get what the user's shell sets up: PATH (git, node, the gates' tools)
 * and keys such as ANTHROPIC_API_KEY. This asks the login shell once, as editors do.
 */
export async function shellEnv(env: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  if (process.platform === "win32" || env.TERM) return {}; // Windows gives apps the same; a terminal already has it
  const shell = env.SHELL || userInfo().shell || "/bin/sh";
  const mark = `mandrill-${Math.random().toString(36).slice(2)}`;
  const print = `"${process.execPath}" -e 'process.stdout.write("${mark}" + JSON.stringify(process.env) + "${mark}")'`;
  const out = await new Promise<string>((resolve) => {
    // A shell's start-up files can print anything, fail or wait for a key: what is between the marks counts, and not for long.
    const child = execFile(shell, ["-ilc", print], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 8_000, maxBuffer: 8 * 1024 * 1024 }, (_, stdout) => resolve(stdout));
    child.stdin?.end();
  });
  return pick(out.split(mark)[1], env);
}

/** The shell's PATH, and whatever else this process lacks. */
export function pick(json: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  try {
    const theirs = JSON.parse(json ?? "") as Record<string, string>;
    const left = Object.entries(theirs).filter(([k]) => k === "PATH" || (env[k] === undefined && !/^(?:ELECTRON_|_$|SHLVL$|PWD$|OLDPWD$)/.test(k)));
    return Object.fromEntries(left);
  } catch {
    return {};
  }
}
