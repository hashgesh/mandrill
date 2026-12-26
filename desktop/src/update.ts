import type { AppUpdater } from "electron-updater";
import type { Update } from "./shared.js";

/** Newer versions of the app, from the project's GitHub releases. */

const FIRST_MS = 15_000;
const EVERY_MS = 6 * 60 * 60_000;

type Updater = Pick<AppUpdater, "autoDownload" | "autoInstallOnAppQuit" | "logger" | "isUpdaterActive" | "checkForUpdates" | "quitAndInstall">;

export class Updates {
  found: Update | null = null;
  private looking: Promise<string> | null = null;

  constructor(
    private readonly updater: Updater,
    private readonly how: Update["how"],
    private readonly tell: (update: Update) => void,
  ) {
    updater.autoDownload = how === "install";
    updater.autoInstallOnAppQuit = how === "install";
    updater.logger = null;
  }

  /** Looks now and then, saying nothing unless there is something. */
  start(): void {
    if (!this.updater.isUpdaterActive()) return;
    setTimeout(() => void this.look(), FIRST_MS).unref?.();
    setInterval(() => void this.look(), EVERY_MS).unref?.();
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
      await result.downloadPromise;
      const { version } = result.updateInfo;
      if (this.found?.version !== version) this.tell((this.found = { version, how: this.how }));
      return "";
    } catch {
      return "Could not get the update. Check the connection and try again later.";
    }
  }

  install(): void {
    this.updater.quitAndInstall(true, true);
  }
}
