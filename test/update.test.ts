import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installOf, latestVersion, newer, npmArgs, update, updateNotice } from "../src/core/update.js";

afterEach(() => vi.unstubAllEnvs());

/** A copy as npm install -g leaves it; on Windows there is no lib in between. */
function installed(platform: string = process.platform, name = "mandrill-cli"): { prefix: string; dir: string } {
  const prefix = realpathSync(mkdtempSync(path.join(tmpdir(), "mandrill-prefix-")));
  const dir = path.join(prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules", name);
  mkdirSync(dir, { recursive: true });
  return { prefix, dir };
}
const npm = (version: string) => vi.fn(async () => `${version}\n`);

it("keeps a Windows folder with a space in it one argument", () => {
  const args = ["install", "-g", "mandrill-cli@0.3.0", "--prefix", "C:\\Users\\Ada Lovelace\\npm"];
  expect(npmArgs(args, "win32")).toEqual(["install", "-g", "mandrill-cli@0.3.0", "--prefix", '"C:\\Users\\Ada Lovelace\\npm"']);
  expect(npmArgs(args, "linux")).toEqual(args);
});

it("compares versions by number", () => {
  expect([newer("0.10.0", "0.9.1"), newer("0.2.0", "0.2.0"), newer("0.2.0", "0.3.0"), newer("1.0.0", "1.0.0-beta.1"), newer("1.0.0-beta.1", "1.0.0"), newer("junk", "0.1.0")]).toEqual([true, false, false, true, false, false]);
});

it("tells a global npm install from other copies", () => {
  for (const platform of ["linux", "win32"] as const) {
    const { prefix, dir } = installed(platform);
    expect(installOf(dir, "mandrill-cli", platform)).toEqual({ kind: "npm", prefix, writable: true });
  }
  expect(installOf("/home/me/src/mandrill", "mandrill-cli", "linux")).toEqual({ kind: "other" });
  expect(installOf("/home/me/app/node_modules/mandrill-cli", "mandrill-cli", "linux")).toEqual({ kind: "other" });
});

describe("update", () => {
  it("installs the latest version over the copy that runs", async () => {
    const { prefix, dir } = installed();
    const install = vi.fn(async () => 0);
    const o = { name: "mandrill-cli", current: "0.2.0", packageDir: dir, install };
    expect(await update({ ...o, npm: npm("0.2.0") })).toBe("mandrill 0.2.0 is the latest version.");
    expect(await update({ ...o, npm: npm("0.3.0"), checkOnly: true })).toContain("0.3.0 is out");
    expect(install).not.toHaveBeenCalled();
    expect(await update({ ...o, npm: npm("0.3.0") })).toContain("from 0.2.0 to 0.3.0");
    expect(install).toHaveBeenCalledWith(["install", "-g", "mandrill-cli@0.3.0", "--prefix", prefix]);
  });

  it("says what to do when it cannot", async () => {
    const o = { name: "mandrill-cli", current: "0.2.0", npm: npm("0.3.0") };
    await expect(update({ ...o, packageDir: mkdtempSync(path.join(tmpdir(), "mandrill-src-")) })).rejects.toThrow("npm install -g mandrill-cli@0.3.0");
    await expect(update({ ...o, packageDir: installed().dir, install: async () => 1 })).rejects.toThrow("0.2.0 stays");
    await expect(latestVersion("mandrill-cli", () => Promise.reject(new Error("npm error code E404")))).rejects.toThrow("not on npm yet");
    await expect(latestVersion("mandrill-cli", async () => "1.0.0; rm -rf /")).rejects.toThrow("not a version");
  });
});

it("looks for a new version at most once a day, and never fails", async () => {
  vi.stubEnv("XDG_STATE_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-state-")));
  vi.stubEnv("CI", "");
  vi.stubEnv("NO_UPDATE_NOTIFIER", "");
  const ask = npm("0.3.0");
  const day = 86_400_000;
  expect(await updateNotice("mandrill-cli", "0.2.0", ask, day)).toBe("0.3.0");
  expect(await updateNotice("mandrill-cli", "0.3.0", ask, day + 1000)).toBeNull(); // updated since
  expect(ask).toHaveBeenCalledTimes(1);
  expect(await updateNotice("mandrill-cli", "0.2.0", () => Promise.reject(new Error("offline")), 2 * day)).toBeNull();
  vi.stubEnv("NO_UPDATE_NOTIFIER", "1");
  expect(await updateNotice("mandrill-cli", "0.2.0", ask, 9 * day)).toBeNull();
  expect(ask).toHaveBeenCalledTimes(1);
});
