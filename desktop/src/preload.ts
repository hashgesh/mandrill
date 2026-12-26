import { contextBridge, ipcRenderer } from "electron";
import type { Bridge } from "./shared.js";

/** All a window can do: named calls to the main process. It gets neither Node nor ipcRenderer itself. */

const call = (name: string) => (...args: unknown[]) => ipcRenderer.invoke("mandrill", name, ...args);
const on = (channel: string) => (listener: (value: never) => void) => void ipcRenderer.on(channel, (_, value) => listener(value as never));

const calls = ["version", "recent", "open", "submit", "interrupt", "leave", "settle", "setVerbose", "showGraph", "showPlan", "loadModels", "menu", "history", "panel", "update", "getClaude"] as const;
contextBridge.exposeInMainWorld("mandrill", {
  platform: process.platform,
  ...Object.fromEntries(calls.map((c) => [c, call(c)])),
  onProject: on("project"),
  onSaid: on("said"),
  onPanel: on("panel"),
  onUpdate: on("update"),
  onClaude: on("claude"),
} as unknown as Bridge);
