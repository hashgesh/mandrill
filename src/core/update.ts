import { execFile, spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** `mandrill update` and the TUI's notice of a new version. Both ask npm, which knows the user's registry and proxy. */

const CHECK_EVERY_MS = 24 * 3_600_000;

export class UpdateError extends Error {}

/** Whether version `a` is later than `b`; a pre-release comes before its release. */
export function newer(a: string, b: string): boolean {
  const parts = (v: string) => {
    const [main = "", pre] = v.trim().replace(/^v/, "").split("+")[0]!.split(/-(.*)/s);
    return [...main.split(".").map(Number), pre ? 0 : 1];
  };
  const [x, y] = [parts(a), parts(b)];
  if (x.length !== 4 || [...x, ...y].some(Number.isNaN)) return false;
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! > (y[i] ?? 0);
  return false;
}

export type Install =
  /** A global npm install, in `prefix`. */
  | { kind: "npm"; prefix: string; writable: boolean }
  | { kind: "other" };

/** How this copy was installed, from where it lies: npm puts global packages in <prefix>/lib/node_modules (Windows: <prefix>/node_modules). */
export function installOf(packageDir: string, name: string, platform = process.platform): Install {
  const modules = path.dirname(packageDir);
  if (path.basename(packageDir) !== name || path.basename(modules) !== "node_modules") return { kind: "other" };
  const above = path.dirname(modules);
  if (platform !== "win32" && path.basename(above) !== "lib") return { kind: "other" };
  let writable = true;
  try {
    accessSync(modules, constants.W_OK);
  } catch {
    writable = false;
  }
  return { kind: "npm", prefix: platform === "win32" ? above : path.dirname(above), writable };
}

// From the home directory: the .npmrc of the repository at hand must not choose where this package comes from.
const npmOptions = { cwd: homedir(), shell: process.platform === "win32" };
/** npm is a script on Windows, so its arguments pass through a shell: a path such as C:/Users/Ada Lovelace must stay one. */
export const npmArgs = (args: string[], platform: string = process.platform): string[] =>
  platform === "win32" ? args.map((a) => (/^[\w@.:\\/=-]+$/.test(a) ? a : `"${a}"`)) : args;

export type Npm = (args: string[]) => Promise<string>;
const askNpm: Npm = (args) =>
  new Promise((resolve, reject) =>
    execFile("npm", npmArgs(args), { ...npmOptions, timeout: 20_000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout))),
  );

/** Asks beside other work: a network that does not answer never keeps this program from ending. */
const askBeside: Npm = (args) =>
  new Promise((resolve, reject) => {
    const npm = spawn("npm", npmArgs(args), { ...npmOptions, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const stop = () => void npm.kill();
    const late = setTimeout(stop, 20_000).unref();
    process.once("exit", stop);
    let out = "";
    npm.stdout.on("data", (d) => (out += d));
    npm.unref();
    (npm.stdout as unknown as { unref: () => void }).unref();
    npm.on("error", reject).on("close", (code) => {
      clearTimeout(late);
      process.off("exit", stop);
      code === 0 ? resolve(out) : reject(new Error(`npm ended with ${code}`));
    });
  });

export async function latestVersion(name: string, npm: Npm = askNpm): Promise<string> {
  let out: string;
  try {
    out = await npm(["view", `${name}@latest`, "version"]);
  } catch (err) {
    const said = (err as Error).message;
    throw new UpdateError(/E404/.test(said) ? `${name} is not on npm yet.` : `npm could not say which version is the latest: ${said.split("\n").slice(0, 3).join(" ")}`);
  }
  const version = out.trim();
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new UpdateError(`npm answered something that is not a version: ${version.slice(0, 80)}`);
  return version;
}

export interface UpdateOptions {
  name: string;
  current: string;
  /** Where this copy lies. */
  packageDir: string;
  checkOnly?: boolean;
  npm?: Npm;
  /** Runs npm with its output on the terminal; resolves to its exit code. */
  install?: (args: string[]) => Promise<number | null>;
}

const installNpm = (args: string[]) =>
  new Promise<number | null>((resolve, reject) => spawn("npm", npmArgs(args), { ...npmOptions, stdio: ["ignore", "inherit", "inherit"] }).on("error", reject).on("close", resolve));

/** Installs the latest version over this one; returns what to tell the user. */
export async function update(o: UpdateOptions): Promise<string> {
  const latest = await latestVersion(o.name, o.npm);
  if (!newer(latest, o.current)) return `mandrill ${o.current} is the latest version.`;
  const by = (command: string) => `mandrill ${latest} is out (this is ${o.current}).${command}`;
  if (o.checkOnly) return by(" mandrill update installs it.");
  const how = installOf(realpathSync(o.packageDir), o.name);
  const args = ["install", "-g", `${o.name}@${latest}`];
  if (how.kind === "other") throw new UpdateError(by(` This copy was not installed with npm install -g, so update it the way you installed it, or run: npm ${args.join(" ")}`));
  // npm may be set to another prefix than the one this copy is in; a second copy would then hide behind this one.
  const placed = [...args, "--prefix", how.prefix];
  if (!how.writable) throw new UpdateError(by(` Its folder belongs to another user, so run: sudo npm ${placed.join(" ")}`));
  const code = await (o.install ?? installNpm)(placed);
  if (code !== 0) throw new UpdateError(`npm install ended with ${code}; mandrill ${o.current} stays.`);
  return `Updated mandrill from ${o.current} to ${latest}. Start it again to use it.`;
}

const stateDir = () => path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "mandrill");

/**
 * The newer version to tell the user about, or null. Asks npm at most once a day and never fails.
 * NO_UPDATE_NOTIFIER, as other npm tools take it, and CI turn it off.
 */
export async function updateNotice(name: string, current: string, npm: Npm = askBeside, now = Date.now()): Promise<string | null> {
  if (process.env.NO_UPDATE_NOTIFIER || process.env.CI) return null;
  const file = path.join(stateDir(), "update.json");
  let known: { at?: number; latest?: string | null } = {};
  try {
    known = JSON.parse(readFileSync(file, "utf8")) as typeof known;
  } catch {
    // Not asked before.
  }
  if (typeof known.at !== "number" || now - known.at >= CHECK_EVERY_MS || known.at > now) {
    const keep = () => {
      try {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(known) + "\n");
      } catch {
        // Asked again next time.
      }
    };
    known = { at: now, latest: null };
    keep(); // first, as it may be quit before the answer
    known.latest = await latestVersion(name, npm).catch(() => null);
    keep();
  }
  return typeof known.latest === "string" && newer(known.latest, current) ? known.latest : null;
}
