import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { extract } from "tar";
import type { Claude } from "./shared.js";

/**
 * Claude Code's own program, which the agents run. It is Anthropic's, so the installer leaves it out and the app fetches
 * it from npm when it first starts, as `npm install` would. build.mjs writes which package, and its hash.
 */

export interface ClaudePackage {
  version: string;
  url: string;
  /** As npm writes it: "sha512-<base64>". */
  integrity: string;
}

/** A download that gets nothing for this long is given up. */
const STALL_MS = 60_000;
const TELL_MS = 250;

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export class ClaudeProgram {
  state: Claude;
  private getting: Promise<void> | null = null;
  private readonly home: string;
  private readonly program: string;

  /** `pkg` is undefined in a build from source, where the program is installed already. */
  constructor(
    private readonly dir: string,
    private readonly pkg: ClaudePackage | undefined,
    private readonly fetch: Fetch,
    private readonly tell: (state: Claude) => void,
    private readonly stallMs = STALL_MS,
  ) {
    this.home = path.join(dir, pkg?.version ?? "");
    this.program = path.join(this.home, process.platform === "win32" ? "claude.exe" : "claude");
    this.state = { state: !pkg || existsSync(this.program) ? "ready" : "getting", share: null };
  }

  /** Where it is, once fetched; undefined leaves it to the Agent SDK to find. */
  get path(): string | undefined {
    return this.pkg && this.state.state === "ready" ? this.program : undefined;
  }

  /** Fetches it unless it is here. Never rejects: what went wrong is in the state. */
  get(): Promise<void> {
    if (this.state.state === "ready") return Promise.resolve();
    return (this.getting ??= this.download(this.pkg!)
      .then(
        () => this.set({ state: "ready", share: null }),
        (err: Error) => this.set({ state: "failed", share: null, reason: reason(err) }),
      )
      .finally(() => (this.getting = null)));
  }

  private set(state: Claude): void {
    this.state = state;
    this.tell(state);
  }

  private async download(pkg: ClaudePackage): Promise<void> {
    this.set({ state: "getting", share: null });
    const part = path.join(this.dir, "part"); // one app runs at a time, so what is there was left by a broken download
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { recursive: true });
    const stalled = new AbortController();
    const stall = setTimeout(() => stalled.abort(new Error("the connection stopped answering")), this.stallMs);
    try {
      const response = await this.fetch(pkg.url, { signal: stalled.signal });
      if (!response.ok || !response.body) throw new Error(`npm answered ${response.status}`);
      const size = Number(response.headers.get("content-length")) || null;
      const hash = createHash("sha512");
      let got = 0;
      let told = 0;
      const measure = new Transform({
        transform: (chunk: Buffer, _, done) => {
          stall.refresh();
          hash.update(chunk);
          got += chunk.length;
          if (size && Date.now() - told > TELL_MS) {
            told = Date.now();
            this.set({ state: "getting", share: Math.min(got / size, 1) });
          }
          done(null, chunk);
        },
      });
      const file = path.join(part, "package.tgz");
      await pipeline(Readable.fromWeb(response.body as never), measure, createWriteStream(file), { signal: stalled.signal });
      if (`sha512-${hash.digest("base64")}` !== pkg.integrity) throw new Error("what came is not what was published");
      const unpacked = path.join(part, "unpacked");
      mkdirSync(unpacked);
      await extract({ file, cwd: unpacked, strip: 1 });
      if (!existsSync(path.join(unpacked, path.basename(this.program)))) throw new Error("the program is not in the package");
      // Moved into place whole, so what is there is always complete.
      rmSync(this.home, { recursive: true, force: true });
      for (let left = 5; ; left--) {
        try {
          renameSync(unpacked, this.home);
          break;
        } catch (err) {
          // Windows refuses while a virus scanner still reads the new files.
          if (process.platform !== "win32" || !left) throw err;
          await wait(1000);
        }
      }
    } catch (err) {
      throw stalled.signal.aborted ? stalled.signal.reason : err;
    } finally {
      clearTimeout(stall);
      // Also the versions before this one, which no app uses any more. What cannot be removed now is next time.
      const keep = existsSync(this.program) ? [pkg.version] : readdirSync(this.dir).filter((f) => f !== "part");
      for (const f of readdirSync(this.dir)) {
        if (keep.includes(f)) continue;
        try {
          rmSync(path.join(this.dir, f), { recursive: true, force: true });
        } catch {}
      }
    }
  }
}

function reason(err: Error & { code?: string }): string {
  if (err.code === "ENOSPC") return "the disk is full";
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|fetch failed/.test(err.message)) return "there is no connection to npm";
  return err.message;
}
