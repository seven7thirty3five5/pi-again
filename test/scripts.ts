/** What the end-to-end tests have in common. */
import type { TestContext } from "node:test";
import { Pi, type Reply, type Request } from "./harness.ts";

const LESSON = "Reading.\n<retry-note>\n## What went wrong\nTHE-LESSON\n</retry-note>";
export const NOTE = `<undo-report>\n</undo-report>\n${LESSON}`;
/** A note that comes with a report on how well things were undone. */
export const reported = (...lines: string[]) =>
  `<undo-report>\n${lines.join("\n")}\n</undo-report>\n${LESSON}`;
export const bash = (command: string): Reply => ({ tool: "bash", args: { command } });

export const isReview = ({ messages }: Request) =>
  messages.some((m) => m.includes("The user ran /"));
export const isRetry = ({ messages }: Request) =>
  messages.some((m) => m.includes("was tried before"));

/** Answers each run with its steps in order, one per request. */
export function steps(...replies: Reply[]) {
  let i = 0;
  return () => replies[Math.min(i++, replies.length - 1)] as Reply;
}

export async function setUp(t: TestContext) {
  const pi = new Pi();
  t.after(() => pi.close());
  return pi;
}
