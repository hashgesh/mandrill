import type { ProviderEdit, ProviderView } from "../../src/core/provider-edit.js";
import type { Theme } from "../../src/core/theme.js";
import type { Scope, SettingView, Value } from "../../src/core/settings.js";
import type { Asked, MenuItem, ModelGroup } from "../../src/tui/commands.js";
import type { ConversationState, Entry } from "../../src/tui/conversation.js";
import type { PlanRow, Snapshot } from "../../src/tui/data.js";
import type { PanelRow, Tab } from "../../src/tui/panel.js";
import type { SessionInfo } from "../../src/tui/session.js";
import type { PermissionAnswer } from "../../src/work/shell.js";

/** What passes between the main process, which holds the conversation, and a window, which only draws it. */

/** A folder at work, without its conversation's entries: those come as they are said. */
export interface Project extends Pick<ConversationState, "model" | "verbose" | "models" | "busy" | "working" | "steers" | "crew" | "graphShown" | "writing" | "thought" | "todo" | "queued" | "hurries" | "recapping" | "asides" | "aside" | "mode" | "bar" | "permit" | "isRepo" | "session"> {
  root: string;
  name: string;
  /** The model for work without the internet, and whether the user chose to work so. */
  standIn: { model: string | null; chosen: boolean };
  plans: PlanRow[];
  sessions: SessionInfo[];
  /** The plan shown, or the steps of the change under way. */
  graph: (Snapshot & { steps: boolean; workers: Record<string, string> }) | null;
  /** The shown plan's branch while there is one, and where it can be merged now: null when it cannot. */
  branch: { into: string | null } | null;
  /** What waits for an answer in the conversation. */
  asking: (Asked & { /** Tells one asking from the next. */ id: string }) | null;
  /** What plain text goes on with: a plan under review, a change just made. */
  stage: "reviewing" | "following" | null;
  /** The change being followed is on a branch of its own, not in the folder. */
  apart: boolean;
}

/** `from` is where `entries` go in the conversation; 0 starts it anew. */
export interface Said {
  from: number;
  entries: Entry[];
}

export interface ChangedFile {
  path: string;
  /** Its name before, when it was renamed. */
  from?: string;
  status: "added" | "changed" | "deleted" | "renamed";
  added: number;
  removed: number;
  /** Its hunks as git writes them; null for what is not text, or too long to show. */
  patch: string | null;
  /** Lines of the patch left out at its end. */
  more: number;
}
export interface Changes {
  files: ChangedFile[];
  /** Files left out of the list. */
  hidden: number;
}

/** A newer version: "install" is downloaded and waits for a restart, "page" is only there to be fetched by hand. */
export interface Update {
  version: string;
  how: "install" | "page";
}

/** Claude Code's program, fetched when the app first starts. `share` of it is here, null when that is not known. */
export interface Claude {
  state: "getting" | "failed" | "ready";
  share: number | null;
  reason?: string;
}

export interface SettingsOf {
  views: SettingView[];
  /** The project they can be set for besides; null = for the user only. */
  project: string | null;
  /** Why they cannot be read, as when a config file is broken. */
  problem: string;
}

export interface ThemesOf {
  themes: Theme[];
  /** The one in use. */
  now: string;
}

export interface Bridge {
  platform: string;
  version(): Promise<string>;
  /** The folders opened before, newest first. */
  recent(): Promise<string[]>;
  /** Opens a folder, asking for one without a path. Null when none was picked, else what went wrong or "". */
  open(folder?: string): Promise<string | null>;
  /** The user's home folder, for work that belongs to no project. */
  openHome(): Promise<string | null>;
  /** What stands in the input, so that a turn can get ready for it. */
  typing(text: string): Promise<void>;
  submit(text: string): Promise<void>;
  /** To what is asked, one for each question. */
  answer(answers: string[]): Promise<void>;
  interrupt(): Promise<void>;
  /** Stops what Mandrill is at, for what waits. */
  sendNow(): Promise<void>;
  /** Puts what waits back into the input. */
  takeBack(): Promise<void>;
  /** Shows a side question; null closes it. */
  showAside(at: number | null): Promise<void>;
  leave(): Promise<void>;
  settle(answer: PermissionAnswer): Promise<void>;
  setMode(mode: "build" | "plan"): Promise<void>;
  setVerbose(on: boolean): Promise<void>;
  showGraph(on: boolean): Promise<void>;
  showPlan(id: string): Promise<void>;
  loadModels(): Promise<void>;
  menu(text: string): Promise<MenuItem[]>;
  history(): Promise<string[]>;
  /** How many files have uncommitted changes. */
  changed(): Promise<number>;
  /** The uncommitted changes, or with a plan's id what its branch adds. */
  changes(plan?: string): Promise<Changes>;
  /** Commits these of the changed files; the commit's short name. */
  commit(what: { message: string; files: string[] }): Promise<string>;
  copy(text: string): Promise<void>;
  /** The files dropped on the window, as the project's own paths; those outside it are left out. */
  dropped(files: File[]): Promise<string[]>;
  /** Opens the first folder among what was dropped. */
  openDropped(files: File[]): Promise<string | null>;
  /** Restarts into the newer version, or shows where it is. */
  update(): Promise<void>;
  panel(tab: Tab): Promise<PanelRow[]>;
  /** The model providers beside Claude; their keys never come here. */
  providers(): Promise<ProviderView[]>;
  /** What is wrong with it, or "". */
  saveProvider(edit: ProviderEdit): Promise<string>;
  removeProvider(name: string): Promise<string>;
  testProvider(name: string): Promise<{ ok: boolean; said: string }>;
  onProviders(listener: () => void): void;
  /** Opens the settings in a window of their own. */
  openSettings(): Promise<void>;
  /** What there is to set in the folder of the window these settings were opened from. */
  settings(): Promise<SettingsOf>;
  /** Sets one, or with null takes back what was set. `said` is what is wrong, or what to know besides. */
  saveSetting(what: { scope: Scope; path: string; value: Value | null }): Promise<{ ok: boolean; said: string }>;
  /** Whether the model in use can be reached with the certificates and proxy as they are. */
  tryConnection(): Promise<{ ok: boolean; said: string }>;
  modelNames(): Promise<string[]>;
  /** Asks for a file; its path, or null. */
  pickFile(): Promise<string | null>;
  /** The settings may have changed elsewhere; or a section of them is asked for. */
  onSettings(listener: (section: string | null) => void): void;
  themes(): Promise<ThemesOf>;
  /** Shows one on every window without keeping it; null goes back to the one in use. */
  tryTheme(theme: Theme | null): Promise<void>;
  /** Keeps one of the user's own and uses it. What is wrong with it, or "". */
  saveTheme(theme: Theme): Promise<string>;
  removeTheme(id: string): Promise<string>;
  /** Asks for a file, takes it in and uses it; null when none was picked. */
  addTheme(): Promise<string | null>;
  showThemeFile(id: string): Promise<void>;
  onTheme(listener: (theme: Theme) => void): void;
  /** All of it at first, then what changed. */
  onProject(listener: (p: Partial<Project>) => void): void;
  onSaid(listener: (s: Said) => void): void;
  /** Text to have in the input, such as a message taken back. */
  onDraft(listener: (text: string) => void): void;
  onPanel(listener: (tab: Tab) => void): void;
  /** Tries again to fetch Claude Code. */
  getClaude(): Promise<void>;
  onClaude(listener: (c: Claude) => void): void;
  onUpdate(listener: (u: Update) => void): void;
}

export type { Asked, Entry, MenuItem, ModelGroup, PanelRow, PermissionAnswer, PlanRow, ProviderEdit, ProviderView, Scope, SessionInfo, SettingView, Value, Snapshot, Tab };
