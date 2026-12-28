import type { AskedQuestion } from "../tui/commands.js";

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

export type ChatEvent =
  /** It can be told what to do. */
  | { kind: "ready" }
  /** Text as it is written; "said" brings each piece once whole. */
  | { kind: "text"; text: string; /** A new reply begins; what was written of the last one goes. */ start?: boolean }
  | { kind: "said"; text: string }
  /** What it is at right now. */
  | { kind: "doing"; text: string }
  /** A quiet line, such as a file read. */
  | { kind: "line"; text: string }
  | { kind: "tool"; tool: ToolShown }
  | { kind: "todo"; items: TodoItem[] }
  /** The crew starts on a command of Mandrill, and is done with it. */
  | { kind: "crew"; args: string[] }
  | { kind: "crewDone" }
  | { kind: "plan"; id: string }
  | { kind: "ask"; id: number; question: AskedQuestion }
  /** Carries out a setting the user agreed to that belongs to the screen. */
  | { kind: "perform"; command: string }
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
  | { type: "start"; turn: TurnAsked }
  | { type: "answer"; id: number; text: string }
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
}
