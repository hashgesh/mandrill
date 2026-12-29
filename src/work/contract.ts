import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, type Dirent } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { userConfigDir, userStateDir } from "../core/paths.js";
import { SECRET_EXCLUDE } from "../index/files.js";

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
/** Case tells no files apart on Windows and macOS. */
const sameCase = (p: string) => (process.platform === "linux" ? p : p.toLowerCase());
const within = (abs: string, dir: string) => sameCase(`${abs}${path.sep}`).startsWith(sameCase(`${dir}${path.sep}`));
/** Mandrill's own files of this user, which a folder such as the home directory holds: with them an agent could allow itself anything. */
const own = () => ({ config: real(userConfigDir()), state: real(userStateDir()) });

/** More than this is not looked through for secret-looking files; a search over it is refused instead. */
const MAX_WALK = 20_000;

/** Never readable: git internals hold remote URLs with tokens and credential-helper data. */
const READ_PROTECTED = [".git", ".git/**", "**/.git", "**/.git/**"];

/** What a search leaves out, as ripgrep takes it: every secret-looking name, and Mandrill never sees a match in one. */
export const HIDE_FROM_SEARCH: string[] = [...SECRET_EXCLUDE, "**/.git"].map((g) => `!${g}`);

/** Paths no worker may write, whatever the node's `writes` says. */
export const PROTECTED_PATHS = ["**/.git", "**/.git/**", ".mandrill/**", ...SECRET_EXCLUDE];

export type WriteCheck = { ok: true; rel: string } | { ok: false; reason: string; /** Not in the repository at all. */ outside?: true };

/**
 * Enforces a node's `writes` contract. A path is writable when it resolves inside
 * the repository (symlinks included), matches one of `writes`, and is not protected.
 */
export class WriteGuard {
  protected readonly realRoot: string;
  private readonly own = own();
  private readonly allowed: (p: string) => boolean;
  private readonly isProtected: (p: string) => boolean;
  private readonly isSecret: (p: string) => boolean;
  private readonly isReadProtected: (p: string) => boolean;
  private secretFiles?: string[] | null;
  private readonly walked = new Map<string, string[]>();

  constructor(
    readonly root: string,
    readonly writes: string[],
  ) {
    this.realRoot = realpathSync(root);
    this.allowed = picomatch(writes, { dot: true });
    this.isProtected = picomatch(PROTECTED_PATHS, { dot: true });
    this.isSecret = picomatch(SECRET_EXCLUDE, { dot: true });
    this.isReadProtected = picomatch(READ_PROTECTED, { dot: true });
  }

  /**
   * Secret-looking files under `dirRel` ("" = whole repository): tracked, untracked
   * and gitignored ones. Listed once per guard; agents cannot create secret files.
   */
  secretsUnder(dirRel: string): string[] {
    if (this.secretFiles === undefined) {
      const res = spawnSync(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-standard", "--directory"],
        { cwd: this.root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      );
      if (res.status !== 0) this.secretFiles = null; // git cannot tell
      const ignored = res.status === 0 ? res.stdout.split("\0").filter(Boolean) : [];
      const all = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: this.root,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      const visible = all.status === 0 ? all.stdout.split("\0").filter(Boolean) : [];
      if (this.secretFiles !== null) this.secretFiles = [...new Set([...ignored, ...visible])].filter((p) => this.hides(p.replace(/\/$/, "")));
    }
    if (!this.secretFiles) return this.walk(dirRel === "." ? "" : dirRel.replace(/\/$/, ""));
    const prefix = dirRel === "" || dirRel === "." ? "" : `${dirRel.replace(/\/$/, "")}/`;
    return this.secretFiles.filter((p) => p.startsWith(prefix));
  }

  /**
   * Whether nothing that has to stay hidden lies below `dir`: among the files git keeps, those it would show, or all there
   * are, as a plain recursive search reads them.
   */
  clean(dir: string, what: "tracked" | "visible" | "all"): boolean {
    const rel = this.relative(dir);
    if (rel === null) return false;
    if (what !== "all" && (what === "tracked" || rel === "" || !this.isIgnored(rel))) {
      const res = spawnSync("git", ["ls-files", "-z", "--cached", ...(what === "visible" ? ["--others", "--exclude-standard"] : []), "--", rel || "."], { cwd: this.root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      if (res.status === 0) return !res.stdout.split("\0").some((p) => p && this.hides(p));
      if (what === "tracked") return false;
    }
    return !existsSync(path.join(this.realRoot, rel, ".git")) && this.walk(rel).length === 0;
  }

  /** Whether Mandrill's own keys or conversations lie below `rel`. */
  holdsOwn(rel: string): boolean {
    const abs = path.join(this.realRoot, rel);
    return within(this.own.config, abs) || within(this.own.state, abs);
  }

  private isOwn(rel: string): boolean {
    const abs = path.join(this.realRoot, rel);
    return within(abs, this.own.config) || within(abs, this.own.state);
  }
  /** The keys, and what was said in every project. */
  private isOwnSecret(rel: string): boolean {
    const abs = path.join(this.realRoot, rel);
    return within(abs, path.join(this.own.config, "keys.json")) || within(abs, this.own.state);
  }
  private hides(rel: string): boolean {
    return this.isSecret(rel) || this.isOwnSecret(rel);
  }

  /** The same without git. Links are not followed, as a search does not follow them, and packages are public. */
  private walk(dirRel: string): string[] {
    const known = this.walked.get(dirRel);
    if (known) return known;
    const found: string[] = [];
    const open = [dirRel];
    let seen = 0;
    while (open.length && !found.length) {
      const dir = open.pop()!;
      let entries: Dirent[];
      try {
        entries = readdirSync(path.join(this.realRoot, dir), { withFileTypes: true });
      } catch {
        continue; // nor can a search read it
      }
      if ((seen += entries.length) > MAX_WALK) found.push(`more than ${MAX_WALK} files, too many to look through`);
      for (const e of entries) {
        if (e.name === ".git" || e.name === "node_modules") continue; // a search leaves out the first
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (this.hides(rel)) found.push(rel);
        else if (e.isDirectory()) open.push(rel);
      }
    }
    this.walked.set(dirRel, found);
    return found;
  }

  /** True when git would ignore `rel`; such edits would be invisible to diffs and review. */
  protected isIgnored(rel: string): boolean {
    const res = spawnSync("git", ["check-ignore", "-q", "--no-index", "--", rel], { cwd: this.root });
    if (res.status === 1) return false;
    return true; // 0 = ignored; anything else (error) fails closed
  }

  /** Repository-relative path, or null when `filePath` resolves outside the repository. */
  private relative(filePath: string): string | null {
    const real = this.realPath(path.resolve(this.root, filePath));
    const rel = path.relative(this.realRoot, real).split(path.sep).join("/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return null;
    return rel;
  }

  /** Reads: anywhere inside the repository except secret-looking files. */
  checkRead(filePath: string): WriteCheck {
    const rel = this.relative(filePath);
    if (rel === null) return { ok: false, reason: `${filePath} is outside the repository`, outside: true };
    if (rel !== "" && this.isSecret(rel)) return { ok: false, reason: `${rel} looks like a secret` };
    if (this.isOwnSecret(rel)) return { ok: false, reason: `${rel} is Mandrill's own (keys, conversations)` };
    if (this.isReadProtected(rel)) return { ok: false, reason: `${rel} is git internals` };
    return { ok: true, rel };
  }

  /** Resolves through the deepest existing ancestor so a symlinked directory cannot escape the repo. */
  private realPath(abs: string): string {
    let existing = abs;
    const rest: string[] = [];
    while (!existsSync(existing)) {
      rest.unshift(path.basename(existing));
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    return path.join(realpathSync(existing), ...rest);
  }

  check(filePath: string): WriteCheck {
    const rel = this.relative(filePath);
    if (rel === null || rel === "") return { ok: false, reason: `${filePath} is outside the repository` };
    if (this.isProtected(rel)) return { ok: false, reason: `${rel} is protected (git internals, Mandrill state or a secret-looking file)` };
    if (this.isOwn(rel)) return { ok: false, reason: `${rel} is Mandrill's own; the user changes it with /config, /permissions, /providers and /skills` };
    if (!this.allowed(rel)) return { ok: false, reason: `${rel} is outside this node's writes: ${this.writes.join(", ")}` };
    if (this.isIgnored(rel)) return { ok: false, reason: `${rel} is gitignored, so the change would be invisible to review` };
    return { ok: true, rel };
  }
}

/** How many runs' earlier versions a folder keeps. */
const KEPT_RUNS = 30;

/** For a folder that is no git repository: nothing there is ignored, and each file is copied before it is changed. */
export class FolderGuard extends WriteGuard {
  /** What each file touched was; null = it was not there. */
  private readonly was = new Map<string, Buffer | null>();
  private saved = false;

  constructor(
    root: string,
    writes: string[],
    private readonly beforeDir: string,
  ) {
    super(root, writes);
  }

  protected override isIgnored(): boolean {
    return false;
  }

  /** Where the copies are, once there is one. */
  get kept(): string | null {
    return this.saved ? this.beforeDir : null;
  }

  override check(filePath: string): WriteCheck {
    const c = super.check(filePath);
    if (!c.ok || this.was.has(c.rel)) return c;
    const abs = path.join(this.realRoot, c.rel);
    try {
      const now = existsSync(abs) ? readFileSync(abs) : null;
      if (now) {
        const copy = path.join(this.beforeDir, c.rel);
        if (!this.saved) this.prune();
        mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
        copyFileSync(abs, copy);
        this.saved = true;
      }
      this.was.set(c.rel, now);
      return c;
    } catch (err) {
      return { ok: false, reason: `${c.rel} could not be copied before the change: ${(err as Error).message}` };
    }
  }

  /** The files that are not what they were. */
  changed(): string[] {
    return [...this.was].filter(([rel, was]) => {
      const abs = path.join(this.realRoot, rel);
      const now = existsSync(abs) ? readFileSync(abs) : null;
      return was === null ? now !== null : !now?.equals(was);
    }).map(([rel]) => rel).sort();
  }

  private prune(): void {
    const all = path.dirname(this.beforeDir);
    if (!existsSync(all)) return;
    for (const old of readdirSync(all).sort().slice(0, -(KEPT_RUNS - 1))) rmSync(path.join(all, old), { recursive: true, force: true }); // named by their time
  }
}
