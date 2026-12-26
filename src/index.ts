/** /redo and /restart: undo what went wrong, then try again in a fork that knows what to avoid. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  getAgentDir,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type Backup, backUp, listBackups, pruneBackups } from "./backups.ts";
import { listPaths, succeeds } from "./git.ts";
import {
  describeErased,
  findLost,
  findPushes,
  type GitState,
  historyKey,
  isMovedAway,
  isSameHead,
  missingStashes,
  moveGit,
  planGit,
  readGitState,
} from "./history.ts";
import { findFile } from "./paths.ts";
import {
  describeBackup,
  describeGit,
  describeGitLeft,
  describeHeld,
  describePush,
  findNote,
  nameSome,
  retryNote,
  reviewPrompt,
} from "./prompts.ts";
import { replacedFiles } from "./recoverable.ts";
import { emptyReport, findReport, type Report } from "./report.ts";
import {
  describeCall,
  END,
  earlierNotes,
  entriesSince,
  hasFinished,
  hasOtherPrompts,
  isReadOnlyCall,
  laterImages,
  laterMessages,
  listActions,
  listTurns,
  type Marker,
  messageText,
  NOTE,
  REVIEW,
  TURN,
  type Turn,
} from "./session.ts";
import {
  apply,
  type Change,
  compare,
  covers,
  findLeftOut,
  findMissing,
  findMoved,
  load,
  openStore,
  projectGitDir,
  prune,
  resolveReal,
  restoreIndex,
  type Snapshot,
  type Store,
  save,
  take,
} from "./snapshots.ts";

type Command = "redo" | "restart";
type ForkOptions = NonNullable<Parameters<ExtensionCommandContext["fork"]>[1]>;
type ForkContext = Parameters<NonNullable<ForkOptions["withSession"]>>[0];

/** The model picked in the failed session, for the fork's own copy of this extension. */
const HANDOFF = Symbol.for("pi-again.handoff");
interface Handoff {
  model: ExtensionContext["model"];
  thinkingLevel: ReturnType<ExtensionAPI["getThinkingLevel"]>;
}
const shared = globalThis as { [HANDOFF]?: Handoff };

const MAX_INLINE_ACTIONS = 12_000;
const STATUS = "pi-again";
const STOP = "Stop, and stay in this session";
const UNTOUCHED = "What the agent already undid stays undone. Nothing else was put back.";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Shows control characters instead of letting them disguise a command. */
const visible = (text: string) =>
  text.replace(
    /[\0-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** What Pi draws around a dialog's text: borders, options, the key hints and the footer. */
const ROWS_AROUND = 17;
const MAX_ROWS = 12;

/**
 * Cuts text to the rows a dialog has room for in the terminal, since Pi doesn't
 * scroll one that is too tall. Other clients show dialogs their own way.
 */
function fit(text: string, ctx: ExtensionContext, taken = 0) {
  if (ctx.mode !== "tui") return { text, isCut: false, isCramped: false };
  const { columns = 80, rows = 24 } = process.stdout;
  const room = Math.min(MAX_ROWS, rows - ROWS_AROUND - taken);
  const lines = wrapTextWithAnsi(text.replaceAll("\t", "   "), Math.max(1, columns - 2));
  const isCut = lines.length > Math.max(1, room);
  const shown = lines.slice(0, Math.max(0, room - 1));
  if (isCut) shown.push(`... and ${lines.length - shown.length} more lines`);
  return { text: isCut ? shown.join("\n") : text, isCut, isCramped: room < 1 };
}

/** A turn of the agent, while Pi runs. */
interface Running {
  id: string;
  /** Whether its prompt is in the session yet. */
  prompted: boolean;
  /** Whether the agent has finished it. Changes after that aren't the turn's. */
  done: boolean;
  /** Whether it called a tool that may have changed something. */
  acted: boolean;
  before: Promise<Snapshot | undefined>;
}

/** The agent's review of the failed turns, while it runs. */
interface Review {
  id: string;
  stopped: boolean;
  files?: Files;
  /** Files the failed attempt's write and edit tools changed outside the snapshot. */
  known: Set<string>;
}

/** The project's files, compared with how they were before the failed turns. */
interface Files {
  store: Store;
  before: Snapshot;
  now: Snapshot;
  /** What the snapshots before these turns left out. */
  leftOut: Set<string>;
  /** Files that changed while the agent wasn't working, their ids in Git, and new stashes. */
  others: Set<string>;
  /** Files that changed between the turns, with the last snapshot that has them like that. */
  edited: Map<string, Snapshot>;
  /** Whether the staging area, or the rest of Git, changed while the agent wasn't working. */
  indexTouched: boolean;
  gitTouched: boolean;
}

export default function (pi: ExtensionAPI) {
  const stateDir = join(getAgentDir(), "pi-again");
  let store: Store | undefined;
  let noSnapshot = "none was taken, or it was deleted to save space";
  let opened: Promise<void> = Promise.resolve();

  let turn: Running | undefined;
  /** The newest snapshot, so that the next one covers the same files. */
  let latest: Snapshot | undefined;
  let settled: Promise<unknown> = Promise.resolve();
  let warned = false;
  let cleaned = false;
  /** For each tool call since the agent last spoke, whether it ends the run. */
  let endings: boolean[] = [];

  /** Set while the agent reviews a failure, when a change that may be final needs approval. */
  let review: Review | undefined;
  let busy = false;

  async function snapshot(ctx: ExtensionContext, ended?: number): Promise<Snapshot | undefined> {
    try {
      if (store) {
        // Another session may have cleaned up the last one.
        const isKept = latest && (await succeeds(store, ["cat-file", "-e", latest.commit]));
        latest = await take(store, latest && isKept ? [latest] : [], ended);
        return latest;
      }
    } catch (error) {
      noSnapshot = errorText(error);
    }
    if (!warned) {
      ctx.ui.notify(`/redo won't be able to put your files back here: ${noSnapshot}`, "warning");
    }
    warned = true;
    return undefined;
  }

  async function record(id: string, slot: string, taken: Snapshot | undefined) {
    if (!store || !taken) return;
    try {
      await save(store, id, slot, taken);
    } catch (error) {
      noSnapshot = errorText(error);
    }
  }

  /** Starts a turn, whose prompt has to be the next message in the session. */
  function startTurn(prompted: boolean, state: Promise<Snapshot | undefined>) {
    const id = randomUUID();
    const before = state.then(async (taken) => {
      await record(id, "before", taken);
      return taken;
    });
    // Cleaning up isn't urgent, and mustn't delete what the first snapshot builds on.
    const cleanUp = () => Promise.all([prune(stateDir), pruneBackups(stateDir)]);
    if (!cleaned) before.then(cleanUp).catch(() => {});
    cleaned = true;
    turn = { id, prompted, done: false, acted: false, before };
    pi.appendEntry<Marker>(TURN, { id });
  }

  pi.on("session_start", async (event, ctx) => {
    opened = openStore(ctx.cwd, stateDir).then(
      (result) => {
        store = result;
      },
      (error) => {
        noSnapshot = errorText(error);
      },
    );

    const handoff = shared[HANDOFF];
    delete shared[HANDOFF];
    if (event.reason === "fork" && handoff) {
      if (handoff.model) await pi.setModel(handoff.model);
      pi.setThinkingLevel(handoff.thinkingLevel);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return;
    await opened;
    // The snapshot is taken while the model answers, and the first tool call waits for it.
    startTurn(false, snapshot(ctx));
  });

  // Pi doesn't announce messages that were queued while the agent worked. One that
  // arrives after the agent's reply is a turn of its own, and any other is part of the turn.
  pi.on("message_start", async (event, ctx) => {
    if (event.message.role === "assistant") endings = [];
    if (event.message.role !== "user" || review) return;
    if (turn && !turn.prompted) {
      turn.prompted = true;
      return;
    }
    const previous = turn?.done ? undefined : turn;
    const isEnded = endings.length > 0 && endings.every(Boolean);
    if (previous && !isEnded && !hasFinished(ctx.sessionManager.getBranch())) return;
    await opened;
    const before = await previous?.before;
    const taken = await snapshot(ctx);
    if (previous) await record(previous.id, "after", previous.acted ? taken : before);
    startTurn(true, Promise.resolve(taken));
  });

  pi.on("tool_execution_end", (event) => {
    if (!event.parentToolCallId) endings.push(event.result?.terminate === true);
  });

  // The note can be complete when the user stops Pi, so its reply doesn't tell.
  pi.on("session_before_compact", (event) => {
    const current = review;
    if (!current) return;
    event.signal.addEventListener("abort", () => {
      current.stopped = true;
    });
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (review && event.aborted) review.stopped = true;
    if (review || !turn || turn.done) return;
    const current = turn;
    current.done = true;
    const ended = Date.now();
    pi.appendEntry(END);
    // If the agent only read, what changed meanwhile isn't its doing.
    settled = current.before.then(async (before) =>
      record(current.id, "after", current.acted ? await snapshot(ctx, ended) : before),
    );
    await settled;
  });

  pi.on("session_shutdown", async () => {
    await turn?.before;
    await settled;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (review) return approve(event.toolName, event.input, ctx, review);
    if (!turn) return;
    turn.acted ||= !onlyReads(event.toolName, event.input);
    const before = await turn.before;
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const path = findFile(event.toolName, event.input, ctx.cwd);
    if (!path || (store && before && (await covers(store, before, ctx.cwd, path)))) return;
    try {
      await backUp(stateDir, turn.id, path);
    } catch (error) {
      ctx.ui.notify(`pi-again couldn't back up ${path}: ${errorText(error)}`, "warning");
    }
  });

  const findTool = (name: string) => pi.getAllTools().find((tool) => tool.name === name);
  const onlyReads = (name: string, input: unknown) =>
    isReadOnlyCall(name, input, findTool(name)?.annotations?.readOnlyHint === true);

  /** Lets through what only reads or can be reversed, and asks the user about the rest. */
  async function approve(name: string, input: unknown, ctx: ExtensionContext, current: Review) {
    const block = (reason: string) => ({ block: true, reason });
    if (current.stopped) return block("The user stopped the review.");
    if (onlyReads(name, input)) return;
    // Another extension's version of a tool may work on another machine.
    const isBuiltIn = findTool(name)?.sourceInfo.source === "builtin";
    const replaced = isBuiltIn ? replacedFiles(name, input, ctx.cwd) : undefined;
    if (replaced) {
      const { files } = current;
      for (const path of files ? replaced : []) {
        if (files && (await covers(files.store, files.before, ctx.cwd, path))) {
          return block(`${path} is put back automatically. Leave it alone.`);
        }
      }
      if (await keepCopies(replaced, current)) return;
    }
    if (!ctx.hasUI) return block("Nobody is here to approve this. Report it as manual.");

    const choice = await askToAllow(visible(describeCall(name, input, true)), ctx);
    if (choice === "Allow") return;
    if (choice === "Don't allow") {
      return block("The user declined. Report it as manual, and move on.");
    }
    current.stopped = true;
    ctx.abort();
    return block("The user stopped the review.");
  }

  /** Copies files that are about to be replaced, or returns false if that isn't enough to go on. */
  async function keepCopies(paths: string[], current: Review): Promise<boolean> {
    const agentDir = await resolveReal(getAgentDir());
    for (const path of paths) {
      const real = await resolveReal(path);
      // Pi runs what is in these once the new session starts.
      const isPis = [path, real].some((name) => /[\\/]\.(pi|agents)([\\/]|$)/i.test(name));
      if (isPis || real.startsWith(agentDir + sep)) return false;
      const inside = store && real.startsWith(store.top + sep) && !/[\\/]\.git([\\/]|$)/.test(real);
      if (!inside && !current.known.has(real)) return false;
      const info = await lstat(path).catch(() => undefined);
      if (info && !info.isFile()) return false;
    }
    try {
      const copies = await Promise.all(
        paths.map((path) => backUp(stateDir, current.id, path, true)),
      );
      return copies.every(({ existed, copy }) => !existed || copy !== undefined);
    } catch {
      return false;
    }
  }

  /** Asks about a call, and offers to allow it only once the user could see all of it. */
  async function askToAllow(call: string, ctx: ExtensionContext) {
    const { text, isCut, isCramped } = fit(call, ctx);
    const title = `This may not be reversible. The agent wants to run it to undo the failed attempt:\n\n${text}\n`;
    // If the options don't fit on the screen, pressing Enter has to be harmless.
    const ask = (yes: string) =>
      ctx.ui.select(title, isCramped ? ["Don't allow", yes, STOP] : [yes, "Don't allow", STOP]);
    if (!isCut) return ask("Allow");
    const show = "Show all of it";
    const choice = await ask(show);
    if (choice !== show) return choice;
    await ctx.ui.editor("Read it, then close this. Changes you make here are ignored.", call);
    return ask("Allow");
  }

  async function retry(command: Command, hint: string, ctx: ExtensionCommandContext) {
    if (!ctx.isIdle()) ctx.abort();
    await ctx.waitForIdle();
    await opened;
    await settled;

    const turns = listTurns(ctx.sessionManager.getBranch());
    const target = command === "redo" ? turns.at(-1) : turns[0];
    if (!target) return ctx.ui.notify("There's nothing to try again yet.", "warning");

    const files = await inspectFiles(turns.slice(turns.indexOf(target)));
    if (!files) {
      ctx.ui.notify(
        `Your files can't be put back automatically (${noSnapshot}). The agent will undo its edits by hand. It asks you first, unless a copy of the file is kept.`,
        "warning",
      );
    }
    const review = await runReview(command, hint, ctx, target, files);
    if (!review) return;
    const { note, replaced } = review;
    const lost = files ? await describeLost(files) : [];
    const report = { ...review.report, permanent: [...lost, ...review.report.permanent] };
    const doneByUser = await goThrough(report, ctx);
    if (!doneByUser) {
      const text = `/${command} stopped. ${UNTOUCHED}`;
      return ctx.ui.notify(text, "warning");
    }
    const undone = files && (await restoreFiles(files, target, ctx));
    if (files && !undone) return;

    const branch = ctx.sessionManager.getBranch();
    const remaining = undone?.remaining ?? [];
    if (command === "restart" && hasOtherPrompts(ctx.sessionManager.getEntries(), branch, target)) {
      const text =
        "Changes made on branches that were left with /tree before the first prompt weren't undone.";
      remaining.push(text);
      ctx.ui.notify(text, "warning");
    }
    const text = retryNote({
      command,
      note,
      hint,
      later: laterMessages(branch, target),
      earlierNotes: earlierNotes(branch, target),
      report: {
        ...report,
        erased: [...(undone?.erased ?? []), ...report.erased],
        manual: report.manual.filter((effect) => !doneByUser.includes(effect)),
      },
      doneByUser,
      remaining,
      replaced,
    });
    const images = laterImages(branch, target);
    const content = images.length > 0 ? [{ type: "text" as const, text }, ...images] : text;
    const failedSession = ctx.sessionManager.getSessionFile();
    // Holds messages Pi took out of its queue, and anything typed meanwhile.
    const draft = ctx.ui.getEditorText();
    let fresh: ForkContext | undefined;
    let problem: string | undefined;
    shared[HANDOFF] = { model: ctx.model, thinkingLevel: pi.getThinkingLevel() };
    try {
      await ctx.fork(target.entryId, {
        withSession: async (next) => {
          fresh = next;
          await next.sendMessage({ customType: NOTE, content, display: true });
        },
      });
    } finally {
      delete shared[HANDOFF];
      if (!fresh) problem = await undone?.rollBack().then(() => undefined, errorText);
    }
    if (!fresh) {
      const text = problem
        ? `Another extension stopped the fork. The failed attempt stays undone, because ${problem}.`
        : `Another extension stopped the fork. ${UNTOUCHED}`;
      return ctx.ui.notify(text, "error");
    }
    // Pi puts the forked prompt in the editor, but it's about to be sent.
    fresh.ui.setEditorText(draft ?? "");
    if (failedSession) {
      fresh.ui.notify(`Trying again. The failed attempt is kept in ${failedSession}`, "info");
    }
    try {
      // Another extension may have started a run when the session opened.
      await fresh.waitForIdle();
      await fresh.sendUserMessage(target.content, { deliverAs: "followUp" });
    } catch (error) {
      const prompt = messageText(target.content);
      fresh.ui.setEditorText([prompt, draft].filter(Boolean).join("\n\n"));
      fresh.ui.notify(`Couldn't send your prompt again: ${errorText(error)}`, "error");
    }
  }

  /**
   * Shows what only the user can undo as a list to tick off, along with what
   * nobody can. Returns what they did, or undefined if they'd rather stop.
   */
  async function goThrough(report: Report, ctx: ExtensionContext): Promise<string[] | undefined> {
    const { manual, permanent, unread } = report;
    if (!ctx.hasUI) return [];
    const goOn = "Go on with the new attempt";
    // Kept apart from the list below, whose options could push it off the screen.
    const facts: string[] = [];
    if (permanent.length > 0) {
      facts.push(`This can't be undone:\n${permanent.map((effect) => `- ${effect}`).join("\n")}`);
    }
    if (unread.length > 0) {
      facts.push(`Check this, since it isn't clear whether it was undone:\n${unread.join("\n")}`);
    }
    if (facts.length > 0) {
      const choice = await selectBelow(facts.join("\n\n"), [goOn, STOP], ctx);
      if (choice !== goOn) return undefined;
    }
    if (manual.length === 0) return [];
    const steps = manual.map((effect, i) => `${i + 1}. ${effect}`).join("\n");
    const text = `Only you can undo this. Do what you want now, and tick it off:\n${steps}`;
    const done = new Set<number>();
    const label = (i: number) => {
      const step = visible((manual[i] ?? "").replace(/\s+/g, " "));
      const label = `[${done.has(i) ? "x" : " "}] ${i + 1}. ${step}`;
      return ctx.mode === "tui"
        ? truncateToWidth(label, (process.stdout.columns ?? 80) - 6)
        : label;
    };
    const all = manual.map((_, i) => i);
    let isRead = false;
    while (true) {
      // What is left comes first, so that Enter ticks off one after the other.
      const open = all.filter((i) => !done.has(i)).map(label);
      const options = [...open, goOn, STOP, ...all.filter((i) => done.has(i)).map(label)];
      const choice = await selectBelow(text, options, ctx, isRead);
      isRead = true;
      if (choice === goOn) return manual.filter((_, i) => done.has(i));
      const picked = all.find((i) => label(i) === choice);
      if (picked === undefined) return undefined;
      if (!done.delete(picked)) done.add(picked);
    }
  }

  /** Shows a text and options, and offers to show all of the text if it doesn't fit. */
  async function selectBelow(
    text: string,
    options: string[],
    ctx: ExtensionContext,
    isRead = false,
  ): Promise<string | undefined> {
    const show = "Show all of it";
    let wasShown = isRead;
    while (true) {
      const { text: shown, isCut } = fit(visible(text), ctx, Math.min(options.length + 1, 10) - 3);
      // First until it was read, so that Enter doesn't skip what isn't on the screen.
      const all = !isCut ? options : wasShown ? [...options, show] : [show, ...options];
      const choice = await ctx.ui.select(`${shown}\n`, all);
      if (choice !== show) return choice;
      await ctx.ui.editor(
        "Read it, then close this. Changes you make here are ignored.",
        visible(text),
      );
      wasShown = true;
    }
  }

  /** Works out what changed since the first of these turns, and what the agent didn't change. */
  async function inspectFiles(turns: Turn[]): Promise<Files | undefined> {
    const first = turns[0]?.marker;
    if (!first) noSnapshot = "the turn ran without pi-again";
    if (!first || !store) return undefined;
    try {
      const before = await load(store, first.id, "before");
      if (!before) return undefined;
      const last = turns.at(-1)?.marker;
      const latest = last && (await load(store, last.id, "after"));
      const now = await take(store, latest ? [before, latest] : [before]);
      const others = new Set<string>();
      const edited = new Map<string, Snapshot>();
      const leftOut = new Set(before.leftOut);
      let indexTouched = false;
      let gitTouched = false;
      for (const [i, { marker }] of turns.entries()) {
        const next = turns[i + 1];
        const after = marker && (await load(store, marker.id, "after"));
        const later = next ? next.marker && (await load(store, next.marker.id, "before")) : now;
        if (!after || !later) {
          // Without both snapshots, any change could be the user's.
          for (const { path } of await compare(store, now, before)) others.add(path);
          indexTouched = gitTouched = true;
          continue;
        }
        for (const { path, is } of await compare(store, after, later)) {
          others.add(path);
          if (is) others.add(is);
          if (next && is) edited.set(path, later);
          else edited.delete(path);
        }
        for (const path of after.late) others.add(path);
        if (next) for (const path of later.leftOut) leftOut.add(path);
        // What it left out may be the user's, even if a later turn made it visible to Git.
        for (const { path, was } of await compare(store, later, now)) {
          if (!was && findLeftOut(later.leftOut, path)) others.add(path);
        }
        indexTouched ||= after.git?.staged !== later.git?.staged;
        // A new stash can stay, so it's no reason to leave the rest of Git as it is.
        const own = missingStashes(later.git, after.git);
        for (const stash of own) others.add(stash);
        const stashes = later.git?.stashes.filter((stash) => !own.includes(stash)) ?? [];
        gitTouched ||= historyKey(after.git) !== historyKey(later.git && { ...later.git, stashes });
      }
      return { store, before, now, leftOut, others, edited, indexTouched, gitTouched };
    } catch (error) {
      noSnapshot = `comparing them with the snapshot failed: ${errorText(error)}`;
      return undefined;
    }
  }

  /** Has the agent find the cause and undo the rest, and returns its note. */
  async function runReview(
    command: Command,
    hint: string,
    ctx: ExtensionCommandContext,
    target: Turn,
    files: Files | undefined,
  ): Promise<{ note: string; report: Report; replaced: Backup[] } | undefined> {
    const session = ctx.sessionManager;
    const since = entriesSince(session.getEntries(), target);
    let actions = listActions(since)
      .map((action, i) => `${i + 1}. ${action}`)
      .join("\n");
    const backups = await collectBackups(target, since);
    const known = await Promise.all(backups.map(({ path }) => resolveReal(path)));
    const current: Review = { id: randomUUID(), stopped: false, files, known: new Set(known) };
    let folder: string | undefined;
    review = current;
    ctx.ui.setStatus(STATUS, `/${command}: finding out what went wrong`);
    try {
      if (actions.length > MAX_INLINE_ACTIONS) {
        folder = await mkdtemp(join(tmpdir(), "pi-again-"));
        const path = join(folder, "calls.txt");
        await writeFile(path, actions, { mode: 0o600 });
        actions = `The list is long, so it is in ${path}. Read all of it.`;
      }
      const content = reviewPrompt({
        command,
        hint,
        prompt: messageText(target.content),
        top: files?.store.top,
        noSnapshot,
        ...(files && (await inspectGit(files))),
        backups,
        actions,
        sessionFile: session.getSessionFile(),
        retriedBefore: earlierNotes(session.getBranch(), target).length > 0,
      });
      const start = session.getLeafId();
      pi.sendMessage({ customType: REVIEW, content, display: true }, { triggerTurn: true });
      await ctx.waitForIdle();
      const replaced = await listBackups(stateDir, current.id);
      if (replaced.length > 0) {
        const text = replaced.map((backup) => `- ${describeBackup(backup)}`).join("\n");
        ctx.ui.notify(`The agent replaced files to undo things. Before that:\n${text}`, "info");
      }
      const found = await readNote(command, ctx, start, current);
      return found && { ...found, replaced };
    } finally {
      review = undefined;
      ctx.ui.setStatus(STATUS, undefined);
      if (folder) await rm(folder, { recursive: true, force: true });
    }
  }

  /** Works out what the agent has to undo in Git, since most of it is put back for it. */
  async function inspectGit(files: Files) {
    const { store, before, now, leftOut, gitTouched } = files;
    const lost = (await describeLost(files)).map(
      (text) => `${text} If a remote or a copy still has it, get it from there.`,
    );
    const stashes = missingStashes(now.git, before.git);
    const { held, gone } = await findMissing(store, leftOut, stashes);
    if (!before.git || !now.git) {
      const found = `Git found no repository in ${store.top} before, so its \`.git\` isn't put back. If you made that and the user hasn't committed to it since, delete it. Otherwise, undo what you did in it.`;
      return { git: now.git ? [found] : lost, gone };
    }
    const tracked = await listPaths({ top: store.top }, []);
    const target = planGit(before.git, now.git);
    const pushes = await findPushes(store.top, before.git, now.git);
    const facts = describeGit(before.git, gitTouched ? now.git : target, gitTouched);
    if (facts.length > 0 && !gitTouched) {
      facts.push(
        "These may have been changed from another working folder of the repository. Undo only what you did yourself.",
      );
    }
    const lock = join((await projectGitDir(store.top)) ?? "", "index.lock");
    if (existsSync(lock)) {
      facts.push(
        `${lock} exists. Unless a Git command is still running, one was stopped and left it there. Delete it then, since nothing can be staged, committed or put back before that.`,
      );
    }
    return {
      isGitPutBack: !gitTouched && target !== now.git,
      git: [...lost, ...pushes.map(describePush), ...describeHeld(held), ...facts],
      gone,
      unsaved: tracked.paths.filter((path) => before.leftOut.has(path)),
    };
  }

  /** Says which commits that were in the repository are gone for good. */
  async function describeLost({ store, before }: Files): Promise<string[]> {
    if (!before.git) return [];
    const gitDir = await projectGitDir(store.top);
    const now = gitDir ? await readGitState(store.top, gitDir) : undefined;
    const { lost } = await findLost(store.top, before.git, now);
    if (lost.length === 0) return [];
    const what = now ? "These commits no longer exist" : "The project's Git repository is gone";
    return [`${what}. Before, there was: ${lost.join(", ")}.`];
  }

  /** Finds the oldest copy of each file that was backed up since the prompt. */
  async function collectBackups(target: Turn, since: SessionEntry[]): Promise<Backup[]> {
    const markers = since.flatMap((entry) =>
      entry.type === "custom" && entry.customType === TURN ? [entry.data as Marker] : [],
    );
    const backups = new Map<string, Backup>();
    for (const marker of [target.marker, ...markers]) {
      for (const backup of marker ? await listBackups(stateDir, marker.id) : []) {
        if (!backups.has(backup.path)) backups.set(backup.path, backup);
      }
    }
    return [...backups.values()];
  }

  async function readNote(
    command: Command,
    ctx: ExtensionCommandContext,
    start: string | null,
    current: { stopped: boolean },
  ): Promise<{ note: string; report: Report } | undefined> {
    const branch = ctx.sessionManager.getBranch();
    const replies = branch
      .slice(branch.findIndex((entry) => entry.id === start) + 1)
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
      );
    const last = replies.at(-1);
    if (current.stopped || !last || last.stopReason === "aborted" || last.stopReason === "error") {
      const why =
        last?.stopReason === "error" ? `, because the review failed: ${last.errorMessage}` : "";
      ctx.ui.notify(`/${command} stopped${why}. ${UNTOUCHED}`, "warning");
      return undefined;
    }
    // A message sent during the review can make the agent say more after its note.
    const texts = replies.map((reply) => messageText(reply.content));
    const note = texts.map(findNote).findLast((found) => found !== undefined);
    const missing =
      "The agent wrote no report, so something may not have been undone. Its replies above may say more.";
    const report = texts.map(findReport).findLast((found) => found !== undefined) ?? {
      ...emptyReport(),
      unread: [missing],
    };
    if (note) return { note, report };
    const text = texts.at(-1)?.trim();
    const useReply = "Use its last reply as the note, and try again";
    if (text && ctx.hasUI) {
      const title = "The agent finished without a note for the next attempt.";
      if ((await ctx.ui.select(title, [useReply, STOP])) === useReply)
        return { note: text, report };
    }
    ctx.ui.notify(`/${command} stopped, because the agent wrote no note.`, "warning");
    return undefined;
  }

  /** Puts the project's files back, and returns what's left and a way to reverse it. */
  async function restoreFiles(files: Files, target: Turn, ctx: ExtensionCommandContext) {
    const { store, before } = files;
    const howToSee = ({ commit }: Snapshot) =>
      `To see one as it was: \`git --git-dir=${store.gitDir} show ${commit}:<path>\`.`;
    const remaining: string[] = [];
    const erased: string[] = [];
    try {
      const others = new Set(files.others);
      let { indexTouched, gitTouched } = files;
      let failed = files.now;
      /** Looks again, since the user can edit files during the review or while a question is open. */
      const look = async () => {
        const last = failed;
        failed = await take(store, [before, last]);
        for (const { path } of await compare(store, last, failed)) others.add(path);
        indexTouched ||= last.git?.staged !== failed.git?.staged;
        gitTouched ||= isMovedAway(before.git, last.git, failed.git);

        const changes = await compare(store, failed, before);
        // These existed before, so the agent only made them visible to Git, or can't be read.
        const isLost = ({ path, is }: Change) =>
          (!is && findLeftOut(before.leftOut, path)) || failed.leftOut.has(path);
        // macOS takes names that differ only in case for the same.
        const fold = (path: string) => path.normalize().toLowerCase();
        const all = changes.filter((change) => !isLost(change));
        const moved = new Set(await findMoved(store, before, all));
        // The agent may also have moved a file that the user edited.
        const mixed = all.filter(
          ({ path, was = "", is }) =>
            others.has(path) || moved.has(path) || (!is && others.has(was)),
        );
        const names = new Set(mixed.map(({ path }) => fold(path)));
        return {
          lost: changes.filter(isLost),
          all,
          mixed,
          apart: all.filter(({ path }) => !names.has(fold(path))),
        };
      };

      const keep = "Leave these as they are";
      const putBack = "Put these back too";
      let choice: string | undefined = keep;
      let found = await look();
      // A process that keeps writing to a file mustn't bring the question back forever.
      const asked = new Set<string>();
      while (ctx.hasUI && found.mixed.some(({ path }) => !asked.has(path))) {
        const paths = found.mixed.map(({ path }) => path);
        // New ones first, since not all of them may fit on the screen.
        const isNew = (path: string) => Number(!asked.has(path));
        const names = paths.toSorted((a, b) => isNew(b) - isNew(a)).map((path) => `  ${path}`);
        for (const path of paths) asked.add(path);
        choice = await selectBelow(
          `You may have changed these files too, or the agent moved them here from elsewhere. Putting them back to before the failed attempt would lose that:\n\n${names.join("\n")}`,
          [keep, putBack, STOP],
          ctx,
        );
        if (choice !== keep && choice !== putBack) {
          ctx.ui.notify(`Stopped. ${UNTOUCHED}`, "warning");
          return undefined;
        }
        found = await look();
      }
      let changes = choice === putBack ? found.all : found.apart;
      if (choice === keep && found.mixed.length > 0) {
        const isOld = found.mixed.some(({ is }) => is);
        remaining.push(
          `These files may be the user's, so they were left as they are: ${nameSome(found.mixed.map(({ path }) => path))}.${isOld ? ` ${howToSee(before)}` : ""}`,
        );
      }
      for (const snapshot of new Set(files.edited.values())) {
        const paths = (await compare(store, snapshot, failed)).map(({ path }) => path);
        const changed = paths.filter((path) => files.edited.get(path) === snapshot);
        if (changed.length > 0) {
          remaining.push(
            `The user may have edited these between the turns, and a later turn changed or deleted them: ${nameSome(changed)}. ${howToSee(snapshot)}`,
          );
        }
      }
      if (found.lost.length > 0) {
        remaining.push(
          `These files may be the user's, but have no snapshot, so they were left as they are: ${nameSome(found.lost.map(({ path }) => path))}`,
        );
      }
      const unnamed = [...before.leftOut].filter((path) => path.includes("\ufffd"));
      if (unnamed.length > 0) {
        remaining.push(
          `Names that aren't valid UTF-8 can't be put back, so check whether these changed: ${unnamed.join(", ")}`,
        );
      }
      if (target.marker) await save(store, target.marker.id, `failed-${Date.now()}`, failed);

      const gitDir = await projectGitDir(store.top);
      let moved: GitState | undefined;
      let isIndexBack = false;
      const skipped = new Set<string>();
      const rollBack = async (expected?: Snapshot) => {
        // Goes first, since it fails if the user has been at work in the meantime.
        if (moved && gitDir && failed.git) await moveGit(store.top, gitDir, moved, failed.git);
        const inverse = changes
          .filter(({ path }) => !skipped.has(path))
          .map(({ path, was, is }) => ({ path, was: is, is: was }));
        await apply(store, failed, inverse, expected);
        if (isIndexBack) await restoreIndex(store, failed);
      };
      try {
        await apply(store, before, changes, failed, skipped);
        if (skipped.size > 0) {
          const isOld = changes.some(({ path, is }) => is && skipped.has(path));
          changes = changes.filter(({ path }) => !skipped.has(path));
          remaining.push(
            `These couldn't be put back, because they're protected or just changed, or something that isn't in the snapshot is in their place: ${nameSome([...skipped])}.${isOld ? ` ${howToSee(before)}` : ""}`,
          );
        }
        if (changes.length > 0) {
          erased.push(`Changes to ${nameSome(changes.map(({ path }) => path))}`);
        }
        const stashes = missingStashes(failed.git, before.git);
        const { held, gone } = await findMissing(store, files.leftOut, stashes);
        remaining.push(...describeHeld(held));
        if (gone.length > 0) {
          remaining.push(`These have no snapshot, and are gone: ${nameSome(gone)}`);
        }
        if (gitDir && before.git && failed.git) {
          let state: GitState = failed.git;
          if (!gitTouched && historyKey(before.git) !== historyKey(failed.git)) {
            const kept = stashes.filter((stash) => held.has(stash) || others.has(stash));
            const wanted = planGit(before.git, failed.git, kept);
            const { plan } = await findLost(store.top, wanted, failed.git);
            await moveGit(store.top, gitDir, failed.git, plan);
            state = moved = await readGitState(store.top, gitDir);
            erased.push(...(await describeErased(store.top, failed.git, state)));
          }
          if (
            before.git.staged !== state.staged &&
            isSameHead(before.git, state) &&
            !indexTouched
          ) {
            isIndexBack = await restoreIndex(store, before);
          }
          remaining.push(...describeGitLeft(before.git, state, isIndexBack));
          for (const { remote, branch, was, is } of await findPushes(
            store.top,
            before.git,
            state,
          )) {
            remaining.push(
              is
                ? `What was pushed to ${branch} on ${remote} is still in its history.`
                : `${branch} on ${remote}, which was at ${was}, is gone, or no longer known here.`,
            );
          }
        } else if (before.git) {
          remaining.push("The project was a Git repository, and no longer is.");
        } else if (gitDir) {
          remaining.push(`Git found no repository here before, and now finds ${gitDir}.`);
        }
      } catch (error) {
        const problem = await rollBack().then(() => undefined, errorText);
        if (!problem) throw error;
        throw new Error(
          `${errorText(error)}. Reversing that failed too (${problem}), so some files may be incomplete. pi-again's README says how to get them from ${store.gitDir}`,
        );
      }
      return { erased, remaining, rollBack: () => rollBack(before) };
    } catch (error) {
      ctx.ui.notify(
        `Stopped, because your files couldn't be put back: ${errorText(error)}`,
        "error",
      );
      return undefined;
    }
  }

  const register = (command: Command, description: string) =>
    pi.registerCommand(command, {
      description,
      handler: async (args, ctx) => {
        if (busy) return ctx.ui.notify("Already working on it.", "warning");
        busy = true;
        try {
          await retry(command, args.trim(), ctx);
        } finally {
          busy = false;
        }
      },
    });
  register("redo", "Undo the last turn, and try it again knowing what went wrong");
  register("restart", "Undo the whole session, and try again from your first prompt");

  pi.registerMessageRenderer(REVIEW, (entry, { expanded, outputPad, keyHint }, theme) => {
    const text = expanded
      ? messageText(entry.content)
      : `Finding out what went wrong, and undoing it (${keyHint("app.tools.expand", "to expand")})`;
    return new Text(theme.fg("accent", text), outputPad, 0);
  });
}
