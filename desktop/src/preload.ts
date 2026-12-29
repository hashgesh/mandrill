import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { Bridge } from "./shared.js";

/** All a window can do: named calls to the main process. It gets neither Node nor ipcRenderer itself. */

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke("mandrill", name, ...args);
const on = (channel: string) => (listener: (value: never) => void) => void ipcRenderer.on(channel, (_, value) => listener(value as never));

const calls = ["version", "recent", "open", "openHome", "typing", "submit", "answer", "interrupt", "sendNow", "takeBack", "showAside", "leave", "settle", "setMode", "setVerbose", "showGraph", "showPlan", "loadModels", "menu", "history", "panel", "update", "getClaude", "changed", "changes", "commit", "copy", "providers", "saveProvider", "removeProvider", "testProvider", "openSettings", "settings", "saveSetting", "tryConnection", "modelNames", "pickFile", "themes", "tryTheme", "saveTheme", "removeTheme", "addTheme", "showThemeFile"] as const;
/** Only files a person dropped have a path; the page cannot name one of its own. */
const paths = (files: File[]) => files.map((f) => webUtils.getPathForFile(f)).filter(Boolean);
contextBridge.exposeInMainWorld("mandrill", {
  platform: process.platform,
  ...Object.fromEntries(calls.map((c) => [c, call(c)])),
  dropped: (files: File[]) => call("inProject")(paths(files)),
  openDropped: (files: File[]) => call("openAny")(paths(files)),
  onProject: on("project"),
  onSaid: on("said"),
  onPanel: on("panel"),
  onDraft: on("draft"),
  onProviders: on("providers"),
  onSettings: on("settings"),
  onTheme: on("theme"),
  onUpdate: on("update"),
  onClaude: on("claude"),
} as unknown as Bridge);
