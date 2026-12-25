/** The text the agent reads: the review it does after a failure, and the note its successor gets. */
import { basename } from "node:path";
import type { Backup } from "./backups.ts";
import { changedRefs, type GitState, isSameHead, missingStashes, type Push } from "./history.ts";
import type { Report } from "./report.ts";

const MAX_MESSAGE_CHARS = 2000;
const MAX_LATER_CHARS = 8000;
const MAX_LISTED = 20;

const list = (items: string[]) => items.map((item) => `- ${item}`).join("\n");

/** Names files, but not too many. Names that many folders have, such as caches, come last. */
export function nameSome(paths: string[]): string {
  const counts = new Map<string, number>();
  const count = (path: string) => counts.get(basename(path)) ?? 0;
  for (const path of paths) counts.set(basename(path), count(path) + 1);
  const shown = paths.toSorted((a, b) => count(a) - count(b)).slice(0, MAX_LISTED);
  const more = paths.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

export interface Review {
  command: "redo" | "restart";
  /** What the user typed after the command. */
  hint: string;
  prompt: string;
  /** The folder whose files are put back, if there is a snapshot of it. */
  top?: string;
  /** Why there is no snapshot, if there is none. */
  noSnapshot?: string;
  /** Whether commits, branches, tags and stashes are put back too. */
  isGitPutBack?: boolean;
  /** What else changed in Git, and how to change it back. */
  git?: string[];
  /** What isn't in the snapshot, and is gone. */
  gone?: string[];
  /** Files that Git tracks, but that aren't in the snapshot. */
  unsaved?: string[];
  backups: Backup[];
  actions: string;
  sessionFile?: string;
  /** Whether an earlier retry since the prompt left a note. */
  retriedBefore: boolean;
}

export function describeBackup({ path, copy, existed }: Backup): string {
  if (!existed) return `${path} didn't exist`;
  return copy ? `${path} was copied to ${copy}` : `${path} existed, but was too big to copy`;
}

export function reviewPrompt(review: Review): string {
  const { command, hint, prompt, top, noSnapshot, backups, actions } = review;
  const { git = [], gone = [], unsaved = [] } = review;
  const scope = command === "redo" ? "your last turn" : "this whole session";
  const history = review.isGitPutBack
    ? `, and so are local commits, branches, tags, stashes and merges${
        git.length > 0 ? ", except for those listed further down" : ""
      }`
    : "";
  const undo = [
    top
      ? `The files in ${top} are put back automatically once you finish${history}, so leave all of \
that alone. It doesn't cover files Git ignores, \`node_modules\`, \`.venv\`, files over 10 MB that \
Git doesn't track, Git repositories nested inside it, permissions of folders, or Git's config \
(which has each branch's upstream) and hooks${
          unsaved.length > 0 ? `, nor these: ${nameSome(unsaved)}` : ""
        }. If you changed any of those, undo it yourself.`
      : `There is no snapshot of the project's files (${noSnapshot}), so undo your changes to them \
yourself, by reversing the edits you made.`,
    `Undo every other lasting effect: installed packages (without changing files like \
\`package.json\`, if those are put back), processes still running, files elsewhere (also those \
you moved into the project), databases, containers, remote services, tags you pushed. Work through \
this list of the calls that may have changed something:\n\n<calls>\n${actions || "(none)"}\n</calls>\n`,
  ];
  if (review.sessionFile) {
    undo.push(
      `If you no longer see all of it, the full record, with every call's arguments and output, is \
in ${review.sessionFile}. Search it for what you need.`,
    );
  }
  if (review.retriedBefore) {
    undo.push(
      "An earlier retry left a note in this session. Check what it lists as not undone as well.",
    );
  }
  undo.push(...git);
  if (gone.length > 0) {
    undo.push(
      `These are gone, and won't be put back for you: ${nameSome(gone)}. If you deleted, moved or \
committed one that an install or a build can't make again, put it back, and if you can't, report it \
as permanent.`,
    );
  }
  if (backups.length > 0) {
    undo.push(
      `This is how some files outside the snapshot were just before your write or edit tool first \
touched them. If a shell command changed one earlier, or the user changed it since, it isn't the \
right version, so compare before you put it back:\n${backups
        .map((backup) => `  - ${describeBackup(backup)}`)
        .join("\n")}`,
    );
  }
  undo.push(
    `Undoing means making it as if it never happened, not covering it up. For each effect, use the \
best of these that works:
  - erased: no trace is left. Remove what you added, rather than add something that cancels it.
  - reversed: the result is right, but a trace remains, such as a revert commit on a branch that \
others already use.
  - manual: only the user can undo it, because it needs their hands, their account or their \
judgement, or because they declined.
  - permanent: nobody can undo it, such as an email that was read. Don't make up for it by doing \
something new.`,
    `First check that an effect is still there and that you caused it. If you can't tell, leave it \
and report it as manual, with what to check.`,
    `A command that may not be reversible pauses for the user's approval by itself, so don't ask in \
your reply: say in one line what it undoes, then run it. Undo one thing per command. To put back or \
delete single files, use plain \`cp\` and \`rm\` with full paths, or your write and edit tools. If \
the user declines, don't try another way.`,
  );

  return `The user ran /${command}: ${scope} went wrong. It will be tried again from scratch, by an \
agent that sees nothing of this attempt except the note you write now. Don't fix or continue the \
work.${hint ? `\n\nThe user says: ${hint}` : ""}

This request will be tried again, and everything done since is in question:

<request>
${prompt}
</request>

1. Find out what went wrong. Go through everything that happened since that request, and look at the \
evidence (files, logs, Git history) rather than guess. Do this before undoing anything.

2. Undo what you changed since that request, and nothing else.
${list(undo)}

3. End with a report for the user and a note for the next attempt, in exactly this form. In the \
report, give each effect one line that starts with how well it was undone. Leave out what is put \
back automatically, and any line you don't need. For manual, say exactly what to do and where. For \
permanent, say what stays. The note has to make sense to someone who saw none of this. Mark a cause \
you didn't confirm as a guess.

<undo-report>
erased: ...
reversed: ...
manual: ...
permanent: ...
</undo-report>
<retry-note>
## What went wrong
## Avoid
(what not to do again, and why)
## Worth knowing
(facts you confirmed that save time)
</retry-note>`;
}

/** Takes the note out of a reply. */
export function findNote(reply: string): string | undefined {
  const start = reply.lastIndexOf("<retry-note>");
  if (start < 0) return undefined;
  const rest = reply.slice(start + "<retry-note>".length);
  return rest.split("</retry-note>")[0]?.trim() || undefined;
}

/** Keeps the start and end of each message, and as many of the newest as fit. */
function shorten(messages: string[]): string {
  const half = MAX_MESSAGE_CHARS / 2;
  const kept: string[] = [];
  let length = 0;
  for (const message of messages.toReversed()) {
    const short =
      message.length > MAX_MESSAGE_CHARS
        ? `${message.slice(0, half)}\n(part left out)\n${message.slice(-half)}`
        : message;
    length += short.length;
    if (length > MAX_LATER_CHARS) {
      kept.unshift("(earlier messages left out)");
      break;
    }
    kept.unshift(short);
  }
  return kept.join("\n\n---\n\n");
}

export interface Outcome {
  command: "redo" | "restart";
  note: string;
  hint: string;
  later: string[];
  earlierNotes: string[];
  report: Report;
  /** What the user undid by hand. */
  doneByUser: string[];
  /** What the extension itself knows is still different from before. */
  remaining: string[];
  /** How the files were that the agent replaced or deleted during the review. */
  replaced: Backup[];
}

export function retryNote(outcome: Outcome): string {
  const { command, note, hint, later, earlierNotes, remaining, report, doneByUser } = outcome;
  const parts = [
    `The user's next message was tried before. That attempt went wrong, so its changes were undone, \
except where this note says otherwise. This is what the agent that made it reported. Do the request \
afresh, and don't repeat the mistake. The agent may have misjudged the cause, so check what you \
rely on.`,
    note,
  ];
  if (hint) parts.push(`## What the user said went wrong\n${hint}`);
  const undone: [string, string[]][] = [
    ["Gone, as if it never happened", report.erased],
    ["Undone by the user", doneByUser],
    ["Undone, but a trace remains", report.reversed],
    ["Still there, since only the user can undo it", report.manual],
    ["Can't be undone, so don't cause it a second time without asking the user", report.permanent],
    ["It isn't clear whether this was undone, so check", report.unread],
  ];
  const tiers = undone.filter(([, effects]) => effects.length > 0);
  if (tiers.length > 0) {
    const text = tiers.map(([title, effects]) => `${title}:\n${list(effects)}`).join("\n\n");
    parts.push(`## What was undone\n${text}`);
  }
  if (remaining.length > 0) parts.push(`## Still different from before\n${list(remaining)}`);
  if (outcome.replaced.length > 0) {
    parts.push(
      `## Files replaced to undo things\nBefore that, in case the user misses something:\n${list(outcome.replaced.map(describeBackup))}`,
    );
  }
  if (later.length > 0) {
    const about =
      command === "redo"
        ? "The user added this to the failed attempt."
        : "The user sent this later in the failed session. Follow the corrections and preferences \
in it, but leave further tasks until the user asks again.";
    parts.push(`## Later messages\n${about}\n\n${shorten(later)}`);
  }
  if (earlierNotes.length > 0) {
    parts.push(`## Notes from earlier retries in the failed session\n${shorten(earlierNotes)}`);
  }
  return parts.join("\n\n");
}

const short = (commit?: string) => commit?.slice(0, 12) ?? "no commit";
const place = ({ head, branch }: GitState) =>
  `${short(head)} on ${branch?.replace("refs/heads/", "") ?? "no branch"}`;

/**
 * Says what changed in Git and how to change it back. The commands leave files
 * and the staging area alone, since those are put back separately.
 */
export function describeGit(before: GitState, now: GitState, mixed: boolean): string[] {
  const facts: string[] = [];
  const { operation } = now;
  if (operation && operation.name !== before.operation?.name) {
    const end = operation.name === "bisect" ? "bisect reset HEAD" : `${operation.name} --quit`;
    facts.push(
      `A ${operation.name} is in progress that wasn't before. End it first, with \`git ${end}\`.`,
    );
  }
  if (!isSameHead(before, now)) {
    const commands: string[] = [];
    if (before.branch !== now.branch && before.branch) {
      commands.push(`git symbolic-ref HEAD ${before.branch}`);
    }
    const flag = before.branch ? "" : "--no-deref ";
    commands.push(
      before.head ? `git update-ref ${flag}HEAD ${before.head}` : "git update-ref -d HEAD",
    );
    facts.push(
      `HEAD was at ${place(before)} and is now at ${place(now)}. To put it back: \`${commands.join(" && ")}\`.`,
    );
  }
  for (const ref of changedRefs(before, now)) {
    if (ref === before.branch || ref.startsWith("refs/bisect/")) continue;
    const [was, is] = [before.refs[ref], now.refs[ref]];
    const isTag = ref.startsWith("refs/tags/");
    const name = ref.replace(/^refs\/(heads|tags)\//, "");
    const kind = isTag ? "tag" : "branch";
    if (!was) {
      facts.push(
        `The ${kind} ${name} is new. To delete it: \`git ${kind} ${isTag ? "-d" : "-D"} ${name}\`.`,
      );
    } else {
      facts.push(
        `The ${kind} ${name} was at ${was} and ${is ? `is now at ${is}` : "is gone"}. To put it back: \`git update-ref ${ref} ${was}\`.`,
      );
    }
  }
  // Oldest first, since dropping one renumbers those before it, and storing one puts it on top.
  for (const [i, stash] of [...now.stashes.entries()].toReversed()) {
    if (!before.stashes.includes(stash)) {
      facts.push(`The stash ${short(stash)} is new. To drop it: \`git stash drop stash@{${i}}\`.`);
    }
  }
  for (const stash of missingStashes(before, now).toReversed()) {
    facts.push(`The stash ${short(stash)} is gone. To put it back: \`git stash store ${stash}\`.`);
  }
  if (facts.length > 0 && mixed) {
    facts.push(
      "Some of these changes in Git were made while you weren't working, so they may be the user's. Undo only those you made, and adjust the commands to that.",
    );
  }
  return facts;
}

/** Says which stashes have something the snapshot doesn't, and how to get it from there. */
export const describeHeld = (held: Map<string, string[]>) =>
  [...held].map(
    ([stash, paths]) =>
      `The stash ${short(stash)} is kept, since it has these, which aren't in the snapshot and are missing or different on disk: ${nameSome(paths)}. If the stash has the right version of one, get it with \`git restore --overlay --source=${stash}^3 -- :/:<path>\`, or with \`--source=${stash}\` if that fails. Don't drop the stash before that.`,
  );

/** Says how to take back what was pushed. */
export function describePush({ remote, branch, was, is, isShared }: Push): string {
  if (!is) {
    return `${branch} on ${remote}, which was at ${was}, is no longer known here. If you deleted it there, put it back: \`git push ${remote} ${was}:refs/heads/${branch}\`.`;
  }
  const revert =
    "push a revert, from a temporary worktree made with `git worktree add --detach` so that the project's files and branches stay alone, and report it as reversed";
  if (isShared) {
    return `${branch} was pushed to ${remote}, and someone else has pushed there since. Don't force-push, which would erase their commits. If you made the push that ended at ${is}, ${revert}.`;
  }
  const target = `${was ?? ""}:refs/heads/${branch}`;
  return `${branch} was pushed to ${remote}, where it ${was ? `was at ${was}` : "didn't exist"} and is now at ${is}. If you did that and nobody uses it yet, erase it: \`git push --force-with-lease=${branch}:${is} ${remote} ${target}\`. It fails if someone has pushed since. If it fails, or others may have the commits, don't force it: ${revert}.`;
}

/** Says what is still different in Git after everything was put back. */
export function describeGitLeft(before: GitState, now: GitState, isIndexBack: boolean): string[] {
  const left: string[] = [];
  if (!isSameHead(before, now)) left.push(`HEAD is at ${place(now)}. It was at ${place(before)}.`);
  for (const ref of changedRefs(before, now)) {
    if (ref === before.branch && !isSameHead(before, now)) continue;
    if (ref.startsWith("refs/bisect/")) continue;
    left.push(`${ref} is at ${short(now.refs[ref])}. It was at ${short(before.refs[ref])}.`);
  }
  const gone = missingStashes(before, now);
  if (gone.length > 0) {
    left.push(
      `Stashes are gone, which \`git stash store <commit>\` puts back: ${gone.join(", ")}.`,
    );
  }
  const added = missingStashes(now, before);
  if (added.length > 0) {
    left.push(`These stashes weren't there before: ${added.map(short).join(", ")}.`);
  }
  if (before.operation?.name !== now.operation?.name) {
    if (before.operation) {
      const { name, commit } = before.operation;
      left.push(`A ${name}${commit ? ` of ${commit}` : ""} was in progress, and no longer is.`);
    }
    if (now.operation) {
      left.push(
        `A ${now.operation.name} is in progress that wasn't before. A commit would complete it.`,
      );
    }
  }
  if (!isIndexBack && before.staged !== now.staged) {
    left.push(
      "The staging area wasn't put back, so it may hold changes from the failed attempt. Check it before committing.",
    );
  }
  return left;
}
