/** Finds what to retry in a session, and what happened since. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isReadOnlyCommand } from "./readonly.ts";

/** Marks where a turn begins: the next user message on the branch is its prompt. */
export const TURN = "pi-again-turn";
/** Marks where a turn ended, so a later message without a marker isn't taken for part of it. */
export const END = "pi-again-end";
export const REVIEW = "pi-again-review";
export const NOTE = "pi-again-note";

export interface Marker {
  id: string;
}

type MessageEntry = Extract<SessionEntry, { type: "message" }>;
type UserMessage = Extract<MessageEntry["message"], { role: "user" }>;

export interface Turn {
  entryId: string;
  content: UserMessage["content"];
  /** Undefined for a turn that ran without this extension. */
  marker?: Marker;
  /** When it began and ended, in milliseconds. It has no end if Pi was killed. */
  started: number;
  ended?: number;
}

export const messageText = (content: string | { type: string; text?: string }[]) =>
  typeof content === "string"
    ? content
    : content
        .map((part) => part.text ?? (part.type === "image" ? "[image]" : ""))
        .filter(Boolean)
        .join("\n");

/** Lists the turns on a branch. A message sent while the agent worked belongs to its turn. */
export function listTurns(branch: SessionEntry[]): Turn[] {
  const turns: Turn[] = [];
  let marker: Marker | undefined;
  let running = false;
  let started = 0;
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === TURN) {
      marker = entry.data as Marker;
      started = Date.parse(entry.timestamp);
    } else if (entry.type === "custom" && entry.customType === END) {
      const last = turns.at(-1);
      if (last && running) last.ended = Date.parse(entry.timestamp);
      running = false;
    } else if (entry.type === "custom_message" && entry.customType === REVIEW) {
      running = true;
    } else if (entry.type === "message" && entry.message.role === "user") {
      if (running && !marker) continue;
      if (!marker) started = Date.parse(entry.timestamp);
      turns.push({ entryId: entry.id, content: entry.message.content, marker, started });
      running = marker !== undefined;
      marker = undefined;
    }
  }
  return turns;
}

/** Whether the agent has answered everything so far, so that a new message starts a new turn. */
export function hasFinished(branch: SessionEntry[]): boolean {
  const last = branch.findLast((entry) => entry.type === "message");
  return (
    last?.type === "message" &&
    last.message.role === "assistant" &&
    // After an error, Pi may still try again.
    !["error", "aborted", "length"].includes(last.message.stopReason) &&
    !last.message.content.some((part) => part.type === "toolCall")
  );
}

const after = (branch: SessionEntry[], turn: Turn) =>
  branch.slice(branch.findIndex((entry) => entry.id === turn.entryId) + 1);

/** What the user said after the failed prompt, which the fork would lose. */
export function laterMessages(branch: SessionEntry[], turn: Turn): string[] {
  return after(branch, turn).flatMap((entry) =>
    entry.type === "message" && entry.message.role === "user"
      ? [messageText(entry.message.content)]
      : [],
  );
}

/** The images among those messages. */
export function laterImages(branch: SessionEntry[], turn: Turn) {
  return after(branch, turn).flatMap((entry) =>
    entry.type === "message" &&
    entry.message.role === "user" &&
    typeof entry.message.content !== "string"
      ? entry.message.content.filter((part) => part.type === "image")
      : [],
  );
}

/** Whether there are prompts on abandoned branches that didn't come after this one. */
export function hasOtherPrompts(
  entries: SessionEntry[],
  branch: SessionEntry[],
  turn: Turn,
): boolean {
  const known = new Set([...branch, ...entriesSince(entries, turn)].map(({ id }) => id));
  return entries.some(
    (entry) => entry.type === "message" && entry.message.role === "user" && !known.has(entry.id),
  );
}

/** The notes of earlier retries since the prompt, which the fork would lose too. */
export function earlierNotes(branch: SessionEntry[], turn: Turn): string[] {
  return after(branch, turn).flatMap((entry) =>
    entry.type === "custom_message" && entry.customType === NOTE
      ? [messageText(entry.content)]
      : [],
  );
}

/** Everything that came after the prompt, on this branch and on abandoned ones. */
export function entriesSince(entries: SessionEntry[], turn: Turn): SessionEntry[] {
  const known = new Set([turn.entryId]);
  return entries.filter((entry) => {
    if (!entry.parentId || !known.has(entry.parentId)) return false;
    known.add(entry.id);
    return true;
  });
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** Tools that act only by calling other tools, each of which is checked by itself. */
const RELAY_TOOLS = new Set(["codemode", "tool_search"]);

export function isReadOnlyCall(name: string, input: unknown, hinted = false): boolean {
  if (READ_TOOLS.has(name) || RELAY_TOOLS.has(name)) return true;
  if (name === "bash") {
    const command = (input as { command?: unknown } | undefined)?.command;
    return typeof command === "string" && isReadOnlyCommand(command);
  }
  return hinted;
}

/** Shows a tool call, and with `full`, what a write or edit would put in the file. */
export function describeCall(name: string, input: unknown, full = false): string {
  const args = (input ?? {}) as Record<string, unknown>;
  if ((name === "bash" || name === "powershell") && typeof args.command === "string") {
    return args.command;
  }
  if ((name === "write" || name === "edit") && typeof args.path === "string") {
    const { path, ...rest } = args;
    const title = `${name} ${path}`;
    if (!full) return title;
    const isPlain = name === "write" && typeof rest.content === "string";
    const body =
      isPlain && Object.keys(rest).length === 1 ? rest.content : JSON.stringify(rest, null, 2);
    return `${title}\n\n${body}`;
  }
  return `${name} ${JSON.stringify(input ?? {})}`;
}

/** Lists every call that may have changed something, oldest first. */
export function listActions(entries: SessionEntry[]): string[] {
  const actions: string[] = [];
  const failed = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    if (entry.message.isError) failed.add(entry.message.toolCallId);
  }
  const add = (name: string, input: unknown, error: boolean) => {
    if (isReadOnlyCall(name, input)) return;
    actions.push(describeCall(name, input) + (error ? "  (reported an error)" : ""));
  };
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") add(part.name, part.arguments, failed.has(part.id));
      }
    } else if (message.role === "toolResult" && message.nestedCalls) {
      for (const call of message.nestedCalls.calls) {
        add(call.name, call.arguments, call.status === "error");
      }
      if (!message.nestedCalls.complete)
        actions.push(`more calls by ${message.toolName}, not kept`);
    }
  }
  return actions;
}
