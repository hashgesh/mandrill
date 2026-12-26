import type { AskedQuestion, MenuItem, ModelChoice } from "../../src/tui/commands.js";
import type { ConversationState, Entry } from "../../src/tui/conversation.js";
import type { PlanRow, Snapshot } from "../../src/tui/data.js";
import type { PanelRow, Tab } from "../../src/tui/panel.js";
import type { SessionInfo } from "../../src/tui/session.js";
import type { PermissionAnswer } from "../../src/work/shell.js";

/** What passes between the main process, which holds the conversation, and a window, which only draws it. */

/** A folder at work, without its conversation's entries: those come as they are said. */
export interface Project extends Pick<ConversationState, "model" | "verbose" | "models" | "busy" | "phases" | "planPhase" | "crew" | "graphShown" | "permit" | "isRepo" | "session"> {
  root: string;
  name: string;
  plans: PlanRow[];
  sessions: SessionInfo[];
  /** The plan shown, or the steps of the change under way. */
  graph: (Snapshot & { steps: boolean; workers: Record<string, string> }) | null;
  /** What waits for an answer in the conversation. */
  asking: AskedQuestion | null;
  /** What plain text goes on with: a plan under review, a change just made. */
  stage: "reviewing" | "following" | null;
}

/** `from` is where `entries` go in the conversation; 0 starts it anew. */
export interface Said {
  from: number;
  entries: Entry[];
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

export interface Bridge {
  platform: string;
  version(): Promise<string>;
  /** The folders opened before, newest first. */
  recent(): Promise<string[]>;
  /** Opens a folder, asking for one without a path. Null when none was picked, else what went wrong or "". */
  open(folder?: string): Promise<string | null>;
  submit(text: string): Promise<void>;
  interrupt(): Promise<void>;
  leave(): Promise<void>;
  settle(answer: PermissionAnswer): Promise<void>;
  setVerbose(on: boolean): Promise<void>;
  showGraph(on: boolean): Promise<void>;
  showPlan(id: string): Promise<void>;
  loadModels(): Promise<void>;
  menu(text: string): Promise<MenuItem[]>;
  history(): Promise<string[]>;
  /** Restarts into the newer version, or shows where it is. */
  update(): Promise<void>;
  panel(tab: Tab): Promise<PanelRow[]>;
  onProject(listener: (p: Project) => void): void;
  onSaid(listener: (s: Said) => void): void;
  onPanel(listener: (tab: Tab) => void): void;
  /** Tries again to fetch Claude Code. */
  getClaude(): Promise<void>;
  onClaude(listener: (c: Claude) => void): void;
  onUpdate(listener: (u: Update) => void): void;
}

export type { AskedQuestion, Entry, MenuItem, ModelChoice, PanelRow, PermissionAnswer, PlanRow, SessionInfo, Snapshot, Tab };
