import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { SECRET_EXCLUDE } from "../index/files.js";

/** Never readable: git internals hold remote URLs with tokens and credential-helper data. */
const READ_PROTECTED = [".git", ".git/**"];

/** Paths no worker may write, whatever the node's `writes` says. */
export const PROTECTED_PATHS = [".git/**", ".mandrill/**", ...SECRET_EXCLUDE];

export type WriteCheck = { ok: true; rel: string } | { ok: false; reason: string; /** Not in the repository at all. */ outside?: true };

/**
 * Enforces a node's `writes` contract. A path is writable when it resolves inside
 * the repository (symlinks included), matches one of `writes`, and is not protected.
 */
export class WriteGuard {
  private readonly realRoot: string;
  private readonly allowed: (p: string) => boolean;
  private readonly isProtected: (p: string) => boolean;
  private readonly isSecret: (p: string) => boolean;
  private readonly isReadProtected: (p: string) => boolean;
  private secretFiles?: string[];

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
    if (!this.secretFiles) {
      const res = spawnSync(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--ignored", "--exclude-standard", "--directory"],
        { cwd: this.root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      );
      const ignored = res.status === 0 ? res.stdout.split("\0").filter(Boolean) : [];
      const all = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: this.root,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      const visible = all.status === 0 ? all.stdout.split("\0").filter(Boolean) : [];
      this.secretFiles = [...new Set([...ignored, ...visible])].filter((p) => this.isSecret(p.replace(/\/$/, "")));
    }
    const prefix = dirRel === "" || dirRel === "." ? "" : `${dirRel.replace(/\/$/, "")}/`;
    return this.secretFiles.filter((p) => p.startsWith(prefix));
  }

  /** True when git would ignore `rel`; such edits would be invisible to diffs and review. */
  private isIgnored(rel: string): boolean {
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
    if (!this.allowed(rel)) return { ok: false, reason: `${rel} is outside this node's writes: ${this.writes.join(", ")}` };
    if (this.isIgnored(rel)) return { ok: false, reason: `${rel} is gitignored, so the change would be invisible to review` };
    return { ok: true, rel };
  }
}
