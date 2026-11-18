import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";

export interface SourceFile {
  path: string; // repository-relative, forward slashes
  bytes: number;
  lines: number;
  hash: string; // sha256 of the content
  text: string;
}

export type SkipReason = "excluded" | "symlink" | "binary" | "too-large" | "unreadable";

export class ScanError extends Error {}

export interface FileScan {
  files: SourceFile[];
  skipped: { path: string; reason: SkipReason }[];
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Tracked files plus untracked files that are not gitignored. */
export function listRepoFiles(root: string): string[] {
  const res = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (res.error) throw new ScanError(`git ls-files failed: ${res.error.message}`);
  if (res.status !== 0) throw new ScanError(`git ls-files failed: ${res.stderr.trim()}`);
  return [...new Set(res.stdout.split("\0").filter(Boolean))].sort();
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * Files that look like secrets. Always excluded, whatever `index.exclude` says,
 * so a project config written by an older Mandrill still gets new patterns.
 */
export const SECRET_EXCLUDE = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*.jks",
  "**/*.keystore",
  "**/id_rsa*",
  "**/id_dsa*",
  "**/id_ecdsa*",
  "**/id_ed25519*",
  "**/.npmrc",
  "**/.netrc",
  "**/.pypirc",
  "**/*.tfvars",
  "**/credentials",
  "**/credentials.json",
  "**/apikey*",
  "**/api_key*",
  "**/*.secret",
  "**/secrets.*",
];

export function scanFiles(root: string, opts: { exclude: string[]; maxFileBytes: number }): FileScan {
  const isExcluded = picomatch([...SECRET_EXCLUDE, ...opts.exclude], { dot: true });
  const files: SourceFile[] = [];
  const skipped: FileScan["skipped"] = [];

  for (const rel of listRepoFiles(root)) {
    if (isExcluded(rel)) {
      skipped.push({ path: rel, reason: "excluded" });
      continue;
    }
    const abs = path.join(root, rel);
    let buf: Buffer;
    try {
      // lstat, not stat: a symlink could point at a secret or outside the repository.
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        skipped.push({ path: rel, reason: "symlink" });
        continue;
      }
      // ls-files also lists submodules; skip anything that is not a regular file.
      if (!st.isFile()) continue;
      if (st.size > opts.maxFileBytes) {
        skipped.push({ path: rel, reason: "too-large" });
        continue;
      }
      buf = readFileSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      skipped.push({ path: rel, reason: "unreadable" });
      continue;
    }
    if (looksBinary(buf)) {
      skipped.push({ path: rel, reason: "binary" });
      continue;
    }
    const text = buf.toString("utf8");
    files.push({ path: rel, bytes: buf.length, lines: text.split("\n").length, hash: sha256(buf), text });
  }
  return { files, skipped };
}
