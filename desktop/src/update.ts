import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AppUpdater } from "electron-updater";
import type { Update } from "./shared.js";

/** Newer versions of the app, from the project's GitHub releases. */

const FIRST_MS = 15_000;
const EVERY_MS = 6 * 60 * 60_000;

type Updater = Pick<AppUpdater, "autoDownload" | "autoInstallOnAppQuit" | "logger" | "isUpdaterActive" | "checkForUpdates" | "downloadUpdate" | "quitAndInstall">;

export class Updates {
  found: Update | null = null;
  private looking: Promise<string> | null = null;

  constructor(
    private readonly updater: Updater,
    private readonly how: Update["how"],
    private readonly tell: (update: Update) => void,
    /** Remembers the version last handed to its installer. */
    private readonly file: string,
  ) {
    updater.autoDownload = false; // look() does it, once it knows which version it is
    updater.autoInstallOnAppQuit = how === "install";
    updater.logger = null;
  }

  /** Looks now and then, saying nothing unless there is something. */
  /** `offline`: the user works without the internet, so nothing is looked for. */
  start(offline: () => boolean = () => false): void {
    if (!this.updater.isUpdaterActive()) return;
    const look = () => void (offline() || this.look());
    setTimeout(look, FIRST_MS).unref?.();
    setInterval(look, EVERY_MS).unref?.();
  }

  /** Resolves once a new version waits, with what to say when none does. Never rejects. */
  look(): Promise<string> {
    return (this.looking ??= this.ask().finally(() => (this.looking = null)));
  }

  private async ask(): Promise<string> {
    if (!this.updater.isUpdaterActive()) return "This copy was not installed from a release, so it does not update itself.";
    try {
      const result = await this.updater.checkForUpdates();
      if (!result?.isUpdateAvailable) return "Mandrill is up to date.";
      const { version } = result.updateInfo;
      if (this.found?.version === version) return "";
      // This version was installed before and yet an older one runs: trying again would go on at every start.
      const how = this.how === "install" && this.tried() === version ? "page" : this.how;
      if (how === "install") await this.updater.downloadUpdate();
      this.tell((this.found = { version, how }));
      return "";
    } catch {
      return "Could not get the update. Check the connection and try again later.";
    }
  }

  private tried(): string | null {
    try {
      const { tried } = JSON.parse(readFileSync(this.file, "utf8")) as { tried?: unknown };
      return typeof tried === "string" ? tried : null;
    } catch {
      return null;
    }
  }

  /** The app is quitting, which installs a version that waits. */
  quitting(): void {
    if (this.found?.how !== "install") return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ tried: this.found.version }));
    } catch {
      // Then a failed update is tried again.
    }
  }

  install(): void {
    this.updater.quitAndInstall(true, true);
  }
}
