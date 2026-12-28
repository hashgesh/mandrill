import { spawn } from "node:child_process";

/** Puts text on the clipboard: through the terminal, which also works over ssh, and through the system's own program. */

/** The system's program for it and what it is given, or null where only the terminal can. */
export function clipboardCommand(text: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; input: string } | null {
  if (env.SSH_CONNECTION || env.SSH_TTY) return null; // that clipboard is another machine's
  if (platform === "darwin") return { command: "pbcopy", args: [], input: text };
  if (platform === "win32") {
    // Base64, since a pipe into a Windows program passes through the console's code page.
    const set = "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))";
    return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", set], input: Buffer.from(text).toString("base64") };
  }
  if (env.WAYLAND_DISPLAY) return { command: "wl-copy", args: [], input: text };
  return env.DISPLAY ? { command: "xclip", args: ["-selection", "clipboard"], input: text } : null;
}

/** OSC 52: the terminal sets the clipboard. Those that do not know it ignore it. */
export const osc52 = (text: string): string => `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;

export function copy(text: string, write: (s: string) => void): void {
  write(osc52(text));
  const by = clipboardCommand(text);
  if (!by) return;
  const child = spawn(by.command, by.args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  child.on("error", () => {}); // not installed; the terminal was asked already
  child.stdin.on("error", () => {});
  child.stdin.end(by.input);
}
