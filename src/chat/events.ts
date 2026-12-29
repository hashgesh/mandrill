import type { Usage } from "../obs/ledger.js";
import type { Working } from "../tui/agents.js";
import type { Asked } from "../tui/commands.js";

/** What passes between `mandrill chat` and the screen that started it. */

export interface TodoItem {
  text: string;
  status: "open" | "now" | "done";
}

/** One tool call worth seeing: a change to a file, a command, a check. */
export interface ToolShown {
  /** e.g. "Update(src/a.ts)" */
  title: string;
  /** The change as lines that start with "+", "-" or " ", or the end of the output. */
  detail: string;
  diff?: boolean;
  bad?: boolean;
}

/** What the conversation has used, for the status line. */
export interface Meter {
  /** Claude Code's session, when the model is Claude. */
  session: string | null;
  /** Of the last reply: what the model had before it, and wrote. */
  usage: Usage | null;
  /** How much the model can hold at once, when that is known. */
  window: number | null;
  apiMs: number;
  /** Tokens a second in the last turn: what the model wrote, over the time it was waited for. */
  speed?: number;
  /** Lines Mandrill's own edits put in and took out. */
  added: number;
  removed: number;
  /** How much of a Claude plan's allowance is used, in the words of Claude Code's status line. */
  limits?: Partial<Record<"five_hour" | "seven_day", { used_percentage: number; resets_at?: number }>>;
}

export type ChatEvent =
  /** It can be told what to do. */
  | { kind: "ready" }
  /** Text as it is written; "said" brings each piece once whole. */
  | { kind: "text"; text: string; /** A new reply begins; what was written of the last one goes. */ start?: boolean }
  | { kind: "said"; text: string }
  /** Its thinking in words, as it comes, for a model that shows it; empty when it only thinks. */
  | { kind: "thought"; text: string }
  /** What it is at right now. */
  | { kind: "doing"; text: string }
  /** A quiet line, such as a file read. */
  | { kind: "line"; text: string }
  | { kind: "tool"; tool: ToolShown }
  | { kind: "todo"; items: TodoItem[] }
  /** The crew starts on a command of Mandrill, and is done with it. */
  | { kind: "crew"; args: string[] }
  | { kind: "crewDone" }
  /** Who of the crew is at work now. */
  | { kind: "working"; working: Working[] }
  | { kind: "plan"; id: string }
  | { kind: "ask"; id: number; asked: Asked }
  | { kind: "meter"; meter: Meter }
  /** Carries out a setting the user agreed to that belongs to the screen. */
  | { kind: "perform"; command: string }
  /** So many of the messages typed meanwhile had not, and will not now: the user took them back. */
  | { kind: "unsaid"; count: number }
  /** What the user typed meanwhile has reached the agent. */
  | { kind: "heard"; count: number }
  | { kind: "info"; text: string }
  | { kind: "bad"; text: string };

export interface ChatMessage {
  type: "chat";
  event: ChatEvent;
}
/** The other way. The first "say" starts the turn. */
export type ToChat =
  | { type: "say"; text: string }
  /** Takes back what was said and not heard yet. */
  | { type: "unsay" }
  | { type: "start"; turn: TurnAsked }
  /** One answer for each question. */
  | { type: "answer"; id: number; answers: string[] }
  | { type: "interrupt" };

export interface TurnAsked {
  text: string;
  /** As it stands in the transcript, when that is not `text`. */
  typed?: string;
  /** The transcript so far, for an agent that has no past of its own, and what was added since it last spoke. */
  talk: string;
  since: string;
  /** What is on screen: a plan, a change on a branch of its own. */
  situation?: string;
  /** Look and think, change nothing. */
  planMode?: boolean;
  compact?: boolean;
  /** A question beside the conversation, with the ones before it. */
  aside?: { question: string; answer: string }[];
}
