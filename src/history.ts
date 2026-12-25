/**
 * Records where a repository's branches, tags, stashes and unfinished merges
 * are, and moves them back. What they no longer lead to stays in Git's object
 * store for at least two weeks, so none of this is final.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git, gitBytes, maybe } from "./git.ts";

export interface GitState {
  head?: string;
  /** The checked-out branch, unless HEAD is detached. */
  branch?: string;
  /** Local branches, tags and the marks of a bisect, with what they're at. */
  refs: Record<string, string>;
  /** What was last known of the branches on remotes. */
  remotes: Record<string, string>;
  /** Stashes, newest first. */
  stashes: string[];
  /** A merge, rebase or the like that isn't finished. */
  operation?: { name: Operation; commit?: string };
  /** The files in which Git keeps track of that, in base64. Undefined if there's too much. */
  unfinished?: Record<string, string>;
  /** Other working folders of the same repository, and the branches checked out there. */
  worktrees: number;
  elsewhere: string[];
  /** Tells whether two staging areas hold the same, with the same flags. */
  staged?: string;
}

export type Operation = "merge" | "cherry-pick" | "revert" | "rebase" | "am" | "bisect";

const OPERATIONS: [file: string, name: Operation][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply/applying", "am"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
];

const UNFINISHED = [
  "MERGE_HEAD",
  "MERGE_MSG",
  "MERGE_MODE",
  "MERGE_RR",
  "MERGE_AUTOSTASH",
  "AUTO_MERGE",
  "SQUASH_MSG",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "rebase-merge",
  "rebase-apply",
  "BISECT_START",
  "BISECT_LOG",
  "BISECT_NAMES",
  "BISECT_TERMS",
  "BISECT_EXPECTED_REV",
  "BISECT_ANCESTORS_OK",
  "BISECT_HEAD",
  "BISECT_RUN",
  "BISECT_FIRST_PARENT",
];
const MAX_COMMITS = 20;
const MAX_UNFINISHED_BYTES = 10 * 1024 * 1024;

const lines = (text = "") => text.split("\n").filter(Boolean);

export async function readGitState(top: string, gitDir: string): Promise<GitState> {
  const place = { top };
  const format = "--format=%(refname) %(objectname) %(symref)";
  const all = ["refs/heads", "refs/tags", "refs/bisect", "refs/remotes"];
  const [head, branch, refList, stashes, staged, folders] = await Promise.all([
    maybe(place, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    maybe(place, ["symbolic-ref", "--quiet", "HEAD"]),
    git(place, ["for-each-ref", format, ...all]),
    maybe(place, ["stash", "list", "--format=%H"]),
    gitBytes(place, ["ls-files", "--stage", "-v", "-z"]),
    maybe(place, ["worktree", "list", "--porcelain"]),
  ]);
  const state: GitState = {
    head,
    branch,
    refs: {},
    remotes: {},
    stashes: lines(stashes),
    unfinished: await readUnfinished(gitDir),
    worktrees: 0,
    elsewhere: [],
    staged: createHash("sha256").update(staged).digest("hex"),
  };
  for (const line of lines(refList)) {
    const [name = "", target = "", symref] = line.split(" ");
    if (!symref) state[name.startsWith("refs/remotes/") ? "remotes" : "refs"][name] = target;
  }
  const ownGitDir = await realpath(gitDir);
  for (const folder of folders?.split("\n\n") ?? []) {
    const path = folder.match(/^worktree (.*)$/m)?.[1] ?? "";
    // A folder that was deleted without telling Git can't be in use.
    const real = await realpath(path).catch(() => undefined);
    // Git names a submodule by its Git folder. A bare repository has no files anyone works on.
    if (!real || real === top || real === ownGitDir || /^bare$/m.test(folder)) continue;
    state.worktrees++;
    const used = folder.match(/^branch (.*)$/m)?.[1];
    if (used) state.elsewhere.push(used);
  }
  const operation = OPERATIONS.find(([file]) => existsSync(join(gitDir, file)));
  if (operation) {
    const [file, name] = operation;
    const commit = file.endsWith("_HEAD") ? await readFile(join(gitDir, file), "utf8") : undefined;
    state.operation = { name, commit: lines(commit)[0] };
  }
  return state;
}

async function readUnfinished(gitDir: string): Promise<Record<string, string> | undefined> {
  const found: Record<string, string> = {};
  let bytes = 0;
  const read = async (path: string): Promise<void> => {
    const full = join(gitDir, path);
    const info = await lstat(full).catch(() => undefined);
    if (info?.isDirectory()) {
      for (const name of await readdir(full)) await read(`${path}/${name}`);
    } else if (info?.isFile()) {
      bytes += info.size;
      if (bytes <= MAX_UNFINISHED_BYTES) found[path] = (await readFile(full)).toString("base64");
    }
  };
  for (const name of UNFINISHED) await read(name);
  return bytes <= MAX_UNFINISHED_BYTES ? found : undefined;
}

/** What tells whether someone changed the repository's history. */
export const historyKey = (state?: GitState) =>
  JSON.stringify(
    state && [state.head, state.branch, state.refs, state.stashes, state.unfinished ?? null],
  );

/** Whether anything moved elsewhere than to where it was before the failed attempt. */
export function isMovedAway(before?: GitState, last?: GitState, now?: GitState): boolean {
  if (!before || !last || !now) return historyKey(last) !== historyKey(now);
  const isAway = (pick: (state: GitState) => unknown) => {
    const [was, from, to] = [before, last, now].map((state) => JSON.stringify(pick(state) ?? null));
    return to !== from && to !== was;
  };
  return (
    isAway(({ head, branch }) => [head, branch]) ||
    isAway(({ unfinished }) => unfinished) ||
    changedRefs(last, now).some((ref) => isAway(({ refs }) => refs[ref])) ||
    missingStashes(now, last).some((stash) => !before.stashes.includes(stash)) ||
    missingStashes(last, now).some((stash) => before.stashes.includes(stash))
  );
}

/**
 * Works out how far a repository can be moved back without disturbing its other
 * working folders, where someone else may be at work, or losing the stashes to `keep`.
 */
export function planGit(before: GitState, now: GitState, keep: string[] = []): GitState {
  const elsewhere = new Set([...before.elsewhere, ...now.elsewhere]);
  if (before.branch && elsewhere.has(before.branch)) return now;
  const isShared = before.worktrees + now.worktrees > 0;
  if (isShared) {
    // Someone may have made these from another folder, unless they were checked out here.
    const inWay = (a: string, b: string) => a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    for (const ref of changedRefs(before, now)) {
      const isOurs = ref === before.branch || ref === now.branch || ref.startsWith("refs/bisect/");
      // Putting back what is gone takes nothing from anyone, unless Git has no room for it.
      const isGone = !now.refs[ref] && !Object.keys(now.refs).some((other) => inWay(ref, other));
      if (!isOurs && !isGone) elsewhere.add(ref);
    }
  }
  const refs = { ...before.refs };
  for (const ref of elsewhere) {
    const target = now.refs[ref];
    if (target) refs[ref] = target;
    else delete refs[ref];
  }
  const stashes = isShared ? now.stashes : [...keep, ...before.stashes];
  return { ...now, head: before.head, branch: before.branch, refs, stashes, ...onlyFiles(before) };
}

const onlyFiles = ({ operation, unfinished }: GitState) => ({ operation, unfinished });

/**
 * Leaves out of a plan the commits that no longer exist, and says what they were.
 * Without a repository, that's all of them.
 */
export async function findLost(top: string, plan: GitState, now?: GitState) {
  const wanted = [plan.head, ...Object.values(plan.refs), ...plan.stashes];
  const all = [...new Set(wanted.filter((commit) => commit !== undefined))];
  const args = ["cat-file", "--batch-check=%(objectname)"];
  const found = now ? lines(await git({ top }, args, `${all.join("\n")}\n`)) : [];
  const isLost = (commit?: string) => commit !== undefined && !found.includes(commit);
  const lost: string[] = [];
  const refs: Record<string, string> = {};
  for (const [ref, commit] of Object.entries(plan.refs)) {
    if (!isLost(commit)) refs[ref] = commit;
    else {
      lost.push(`${ref} at ${commit}`);
      const is = now?.refs[ref];
      if (is) refs[ref] = is;
    }
  }
  if (isLost(plan.head) && !plan.branch) lost.push(`HEAD at ${plan.head}`);
  const gone = plan.stashes.filter(isLost);
  lost.push(...gone.map((stash) => `The stash ${stash}`));
  const stashes = plan.stashes.filter((stash) => !gone.includes(stash));
  const place = isLost(plan.head) ? { head: now?.head, branch: now?.branch } : {};
  // The branch that stays checked out has to stay.
  const current = place.branch;
  const at = current && now?.refs[current];
  if (current && at) refs[current] = at;
  return { plan: { ...plan, refs, stashes, ...place }, lost };
}

/**
 * Moves HEAD, branches, tags, stashes and unfinished merges to where they are in
 * `to`, provided that they're still where they are in `from`.
 */
export async function moveGit(
  top: string,
  gitDir: string,
  from: GitState,
  to: GitState,
): Promise<void> {
  if (historyKey(await readGitState(top, gitDir)) !== historyKey(from)) {
    throw new Error("something else changed the Git repository just now");
  }
  try {
    await move(top, gitDir, from, to);
  } catch (error) {
    await move(top, gitDir, await readGitState(top, gitDir), from);
    throw error;
  }
}

async function move(top: string, gitDir: string, from: GitState, to: GitState): Promise<void> {
  const place = { top };
  const reason = ["-m", "pi-again: undo"];

  if (from.unfinished && to.unfinished)
    await writeUnfinished(gitDir, from.unfinished, to.unfinished);
  if (to.branch && to.branch !== from.branch) {
    await git(place, ["symbolic-ref", ...reason, "HEAD", to.branch]);
  } else if (!to.branch && to.head && (from.branch || to.head !== from.head)) {
    await git(place, ["update-ref", ...reason, "--no-deref", "HEAD", to.head]);
  }

  // Each line names what it expects to find, so nothing newer is overwritten.
  const deletions: string[] = [];
  const updates: string[] = [];
  for (const ref of changedRefs(from, to)) {
    const [was, is] = [from.refs[ref], to.refs[ref]];
    if (!is) deletions.push(`delete ${ref} ${was}\n`);
    else updates.push(was ? `update ${ref} ${is} ${was}\n` : `create ${ref} ${is}\n`);
  }
  // Git can't delete `a/b` and create `a` in one go.
  for (const commands of [deletions, updates]) {
    if (commands.length === 0) continue;
    await git(place, ["update-ref", ...reason, "--stdin"], commands.join(""));
  }

  // One can only be put on top, so those above the first difference make way for it.
  let same = 0;
  const oldest = (stashes: string[]) => stashes[stashes.length - 1 - same];
  while (oldest(from.stashes) && oldest(from.stashes) === oldest(to.stashes)) same++;
  for (let i = from.stashes.length - same; i > 0; i--) {
    await git(place, ["stash", "drop", "--quiet", "stash@{0}"]);
  }
  for (const stash of to.stashes.slice(0, to.stashes.length - same).toReversed()) {
    const title = await maybe(place, ["log", "-1", "--format=%s", stash]);
    await git(place, ["stash", "store", "-m", title ?? "Put back by pi-again", stash]);
  }
}

async function writeUnfinished(
  gitDir: string,
  from: Record<string, string>,
  to: Record<string, string>,
) {
  const names = new Set([...Object.keys(from), ...Object.keys(to)]);
  const changed = [...names].filter((name) => from[name] !== to[name]);
  for (const top of new Set(changed.map((name) => name.split("/")[0] ?? ""))) {
    // What is only partly there would confuse Git, so each of these is written anew.
    await rm(join(gitDir, top), { recursive: true, force: true });
    for (const [name, content] of Object.entries(to)) {
      if (name !== top && !name.startsWith(`${top}/`)) continue;
      await mkdir(dirname(join(gitDir, name)), { recursive: true });
      await writeFile(join(gitDir, name), Buffer.from(content, "base64"));
    }
  }
}

/** Puts back a copy of the index file, which also holds conflicts and flags. */
export async function writeIndex(top: string, gitDir: string, index: Buffer): Promise<void> {
  const lock = join(gitDir, "index.lock");
  // Fails if another Git command is at work.
  await writeFile(lock, index, { flag: "wx" });
  await rename(lock, join(gitDir, "index"));
  await maybe({ top }, ["update-index", "-q", "--refresh"]);
}

export const isSameHead = (a: GitState, b: GitState) => a.head === b.head && a.branch === b.branch;

export const changedRefs = (a: GitState, b: GitState) =>
  [...new Set([...Object.keys(a.refs), ...Object.keys(b.refs)])].filter(
    (ref) => a.refs[ref] !== b.refs[ref],
  );

export const missingStashes = (from?: GitState, now?: GitState) =>
  now ? (from?.stashes.filter((stash) => !now.stashes.includes(stash)) ?? []) : [];

export interface Push {
  remote: string;
  branch: string;
  /** What was there just before the first push, going by the last fetch. */
  was?: string;
  /** Undefined if the branch was deleted. */
  is?: string;
  /** Whether someone else pushed there too, as far as can be told. */
  isShared: boolean;
}

/** Finds what was pushed since, going by Git's own log of the remote's branches. */
export async function findPushes(top: string, before: GitState, now: GitState): Promise<Push[]> {
  const pushes: Push[] = [];
  const remotes = lines(await maybe({ top }, ["remote"]));
  const split = (ref: string) => {
    const remote = remotes.find((name) => ref.startsWith(`refs/remotes/${name}/`));
    return remote && { remote, branch: ref.slice(`refs/remotes/${remote}/`.length) };
  };
  for (const [ref, was] of Object.entries(before.remotes)) {
    const place = split(ref);
    if (place && !now.remotes[ref]) pushes.push({ ...place, was, isShared: false });
  }
  for (const [ref, current] of Object.entries(now.remotes)) {
    const known = before.remotes[ref];
    if (known === current) continue;
    // Newest first, and a fetch can come after a push.
    const log = lines(await maybe({ top }, ["reflog", "show", "--format=%H %gs", ref]));
    const old = log.findIndex((line) => known && line.startsWith(known));
    const since = old < 0 ? log : log.slice(0, old);
    const place = split(ref);
    const isPush = (line: string) => line.endsWith(" update by push");
    const first = since.findLastIndex(isPush);
    if (!place || first < 0) continue;
    // What was there before the first push can be newer than what was known when the turn began.
    const prior = await maybe({ top }, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}@{${first + 1}}`,
    ]);
    const was = prior ? (/^0+$/.test(prior) ? undefined : prior) : known;
    const is = since.find(isPush)?.split(" ")[0];
    const isShared = !since.slice(0, first + 1).every(isPush);
    if (was !== current) pushes.push({ ...place, was, is, isShared });
  }
  return pushes;
}

/** Lists what moving from one state to the other took out of the repository. */
export async function describeErased(top: string, from: GitState, to: GitState): Promise<string[]> {
  const erased: string[] = [];
  const refs = changedRefs(from, to);
  const old = [from.head, ...refs.map((ref) => from.refs[ref])].filter(Boolean);
  // What a remote has isn't gone.
  const kept = [to.head, ...Object.values(to.refs), ...Object.values(to.remotes)]
    .filter(Boolean)
    .map((commit) => `^${commit}`);
  const args = ["log", "--no-walk=unsorted", "--stdin"];
  const gone = await git({ top }, ["rev-list", "--stdin"], [...old, ...kept].join("\n")).catch(
    () => "",
  );
  if (gone) {
    const named = await git({ top }, [...args, "--format=%h %s"], gone).catch(() => "");
    const commits = lines(named).map((commit) => `The commit ${commit}`);
    erased.push(...commits.slice(0, MAX_COMMITS));
    if (commits.length > MAX_COMMITS) erased.push(`${commits.length - MAX_COMMITS} more commits`);
  }
  for (const ref of refs.filter((name) => !name.startsWith("refs/bisect/"))) {
    const name = ref.replace(/^refs\/(heads|tags)\//, "");
    const kind = ref.startsWith("refs/tags/") ? "local tag" : "branch";
    if (!to.refs[ref]) erased.push(`The ${kind} ${name}`);
    else if (!from.refs[ref]) erased.push(`The deletion of the ${kind} ${name}`);
    else if (!gone) erased.push(`The move of the ${kind} ${name}`);
  }
  for (const stash of missingStashes(from, to)) erased.push(`The stash ${stash}`);
  for (const stash of missingStashes(to, from)) erased.push(`The loss of the stash ${stash}`);
  if (from.operation && from.operation.name !== to.operation?.name) {
    erased.push(`The unfinished ${from.operation.name}`);
  }
  if (to.operation && to.operation.name !== from.operation?.name) {
    erased.push(`The end of the ${to.operation.name} that was in progress`);
  }
  return erased;
}
