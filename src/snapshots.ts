/**
 * Snapshots of the project's files. They are commits in a private Git repository
 * under Pi's folder, so the project's own repository is never touched, and they
 * hold each file's exact bytes, whatever the project's Git settings convert.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, type Stats } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { git, gitBytes, listPaths, maybe, type Place, splitNul, succeeds } from "./git.ts";
import { type GitState, readGitState, writeIndex } from "./history.ts";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Files that Git tracks can be bigger, up to this much together. */
const MAX_BIG_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_AGE_MS = 30 * DAY_MS;

/** Folders that are left out even if Git doesn't ignore them. */
const SKIP = ["--exclude=node_modules/", "--exclude=.venv/"];

/** Store bytes as they are: no line-ending conversion, filters or keywords. */
const ATTRIBUTES = "* -text !eol !ident !filter !working-tree-encoding\n";

export interface Store {
  /** The private repository. */
  gitDir: string;
  /** The folder it covers: the project's repository, or else Pi's working directory. */
  top: string;
  /** Set once storing big files failed, as it does if something keeps writing to one. */
  skipsBig?: boolean;
}

export interface Snapshot {
  commit: string;
  /** What existed but isn't in the snapshot. Folders end in a slash. */
  leftOut: Set<string>;
  /** Files that changed between the end of the turn and this snapshot of it. */
  late: string[];
  /** Permissions that Git doesn't keep, where they aren't the usual ones. */
  modes: Record<string, number>;
  /** Undefined if the project isn't a Git repository. */
  git?: GitState;
}

export interface Change {
  path: string;
  /** What Git calls the content before and after. Undefined if there's no such file then. */
  was?: string;
  is?: string;
}

/** Opens the store for the project at `cwd`, and creates it if needed. */
export async function openStore(cwd: string, stateDir: string): Promise<Store> {
  const project = await maybe({ top: cwd }, ["rev-parse", "--show-toplevel"]);
  const top = await realpath(project ?? cwd);
  const home = await realpath(homedir());
  if (home === top || home.startsWith(top.endsWith(sep) ? top : top + sep)) {
    throw new Error("home folders are too big to copy");
  }
  const name = createHash("sha256").update(top).digest("hex").slice(0, 16);
  const gitDir = join(stateDir, "repos", name);
  if (!existsSync(join(gitDir, "HEAD"))) {
    await mkdir(gitDir, { recursive: true, mode: 0o700 });
    await git({ top }, ["init", "--quiet", "--bare", gitDir]);
    await git({ top, gitDir }, ["config", "core.fsync", "none"]);
    await mkdir(join(gitDir, "info"), { recursive: true });
    await writeFile(join(gitDir, "info", "attributes"), ATTRIBUTES);
    await writeFile(join(gitDir, "description"), `${top}\n`);
  }
  // Marks it as in use, so that it isn't cleaned up.
  await utimes(gitDir, new Date(), new Date());
  return { gitDir, top };
}

/** Uses a scratch copy of the store's index, which lets Git skip files that didn't change. */
async function withIndex<T>(store: Store, use: (place: Place) => Promise<T>): Promise<T> {
  const shared = join(store.gitDir, "index");
  const index = join(store.gitDir, `${randomUUID()}.index`);
  try {
    if (existsSync(shared)) {
      await copyFile(shared, index);
      // Git compares times to spot files changed right after the index was written.
      const time = (await stat(shared)).mtimeMs / 1000 - 1;
      await utimes(index, time, time);
    }
    return await use({ ...store, index });
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
  }
}

export async function projectGitDir(top: string): Promise<string | undefined> {
  const out = await maybe({ top }, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  const [found, gitDir] = out?.split("\n") ?? [];
  return found && gitDir && (await realpath(found)) === top ? gitDir : undefined;
}

/** Lists the files to store, and what exists besides them. */
async function listFiles(store: Store, project: boolean, bases: Snapshot[], ended: number) {
  // The project's repository knows what to ignore. Without one, an empty index stands in.
  const place: Place = project
    ? { top: store.top }
    : { ...store, index: join(store.gitDir, "no-index") };
  const others = ["--others", "--exclude-standard", ...SKIP];
  const [tracked, untracked, ignored] = await Promise.all([
    project ? listPaths(place, []) : { paths: [], unreadable: [] },
    listPaths(place, others),
    listPaths(place, [...others, "--ignored", "--directory"]),
  ]);
  const inGit = new Set(tracked.paths);
  const listed = new Set([...tracked.paths, ...untracked.paths]);
  // A file from an earlier snapshot stays in, even if it's now ignored or has grown.
  const kept = new Set<string>();
  for (const base of bases) {
    const args = ["ls-tree", "-r", "-z", "--name-only", base.commit];
    for (const path of splitNul(await git(store, args))) kept.add(path);
  }

  // Git also lists a folder if all that's in it now is ignored, but new files there aren't.
  const sorted = ignored.paths.toSorted((a, b) => (a < b ? -1 : 1));
  const leftOut = new Set(
    sorted.filter((path, i) => !(path.endsWith("/") && sorted[i + 1]?.startsWith(path))),
  );
  for (const folder of untracked.unreadable) leftOut.add(folder);
  /** What can't be stored now, even if an earlier snapshot has it. */
  const unsaved = new Set<string>();

  const paths = [...new Set([...listed, ...kept])];
  if (paths.length > MAX_FILES) throw new Error(`there are more than ${MAX_FILES} files`);
  const disk = readDisk(store.top);
  const files: string[] = [];
  const late: string[] = [];
  const modes: Record<string, number> = {};
  const big: [path: string, info: Stats][] = [];
  let bytes = 0;
  let hasBig = false;
  const add = (path: string, info: Stats) => {
    files.push(path);
    bytes += info.size;
    hasBig ||= info.size > MAX_FILE_BYTES;
    if (info.mtimeMs > ended) late.push(path);
    const mode = info.mode & 0o777;
    if (info.isFile() && mode !== usualMode(mode)) modes[path] = mode;
  };
  for (let i = 0; i < paths.length; i += 256) {
    await Promise.all(
      paths.slice(i, i + 256).map(async (path) => {
        if (path.includes("\ufffd")) return leftOut.add(path); // Not a valid name in UTF-8.
        if (await disk.isBelowLink(path)) return;
        if (!listed.has(path) && !(await disk.hasExactName(path))) return;
        const full = join(store.top, path);
        let info: Stats;
        try {
          info = await lstat(full);
          if (info.isFile()) await access(full, constants.R_OK);
        } catch (error) {
          const { code = "" } = error as NodeJS.ErrnoException;
          if (code !== "ENOENT" && code !== "ENOTDIR") unsaved.add(path);
          return;
        }
        if (info.isDirectory()) {
          // A nested repository, or a file that made way for a folder.
          const nested = existsSync(join(full, ".git"));
          if (nested) leftOut.add(path.endsWith("/") ? path : `${path}/`);
        } else if (!info.isFile() && !info.isSymbolicLink()) leftOut.add(path);
        else if (info.size <= MAX_FILE_BYTES || (kept.has(path) && !store.skipsBig)) {
          add(path, info);
        } else if (inGit.has(path) || kept.has(path)) big.push([path, info]);
        else leftOut.add(path);
      }),
    );
  }
  if (bytes > MAX_BYTES) throw new Error("the files are bigger than 2 GB together");
  const bigBytes = big.reduce((sum, [, { size }]) => sum + size, 0);
  const hasRoom = bigBytes <= MAX_BIG_BYTES && bytes + bigBytes <= MAX_BYTES && !store.skipsBig;
  for (const [path, info] of big) hasRoom ? add(path, info) : unsaved.add(path);
  const without = [...leftOut].filter((path) => !kept.has(path));
  return { files, hasBig, late, modes, leftOut: new Set([...without, ...unsaved]) };
}

const usualMode = (mode: number) => (mode & 0o100 ? 0o755 : 0o644);

/** Answers questions about the folders that paths are in, each of which it reads once. */
function readDisk(top: string) {
  const once = <T>(read: (folder: string) => Promise<T>) => {
    const known = new Map<string, Promise<T>>();
    return (folder: string) => {
      const found = known.get(folder) ?? read(folder);
      known.set(folder, found);
      return found;
    };
  };
  const names = once(async (folder) => {
    const all = await readdir(join(top, folder)).catch(() => undefined);
    return all && new Set(all.map((name) => name.normalize()));
  });
  const isLink = once(async (folder): Promise<boolean> => {
    if (folder === ".") return false;
    if (await isLink(dirname(folder))) return true;
    return (await lstatIfAny(join(top, folder)))?.isSymbolicLink() ?? false;
  });
  /** Tells a file from one whose name differs in case, which macOS takes for the same. */
  const hasExactName = async (path: string): Promise<boolean> => {
    if (path === ".") return true;
    const siblings = await names(dirname(path));
    // If the folder can't be read, looking at the file itself will tell.
    if (siblings && !siblings.has(basename(path).normalize())) return false;
    return hasExactName(dirname(path));
  };
  return { hasExactName, isBelowLink: (path: string) => isLink(dirname(path)) };
}

const lstatIfAny = (path: string): Promise<Stats | undefined> => lstat(path).catch(() => undefined);

/**
 * Records the project as it is now. Files in the `bases` are included even if
 * they'd be left out by now, so that comparing with those is meaningful. The
 * snapshot after a turn takes a moment, and the user can already edit files
 * then, so it notes which ones changed after the turn `ended`.
 */
export async function take(
  store: Store,
  bases: Snapshot[] = [],
  ended = Number.POSITIVE_INFINITY,
): Promise<Snapshot> {
  const gitDir = await projectGitDir(store.top);
  const { files, hasBig, late, leftOut, modes } = await listFiles(store, !!gitDir, bases, ended);
  const tree = await withIndex(store, async (place) => {
    const wanted = new Set(files);
    const stale = splitNul(await git(place, ["ls-files", "-z"])).filter((p) => !wanted.has(p));
    if (stale.length > 0) {
      await git(place, ["update-index", "-z", "--force-remove", "--stdin"], stale.join("\0"));
    }
    const args = ["update-index", "-z", "--add", "--remove", "--replace", "--stdin"];
    if (files.length > 0) await git(place, args, files.join("\0"));
    const written = (await git(place, ["write-tree"])).trim();
    if (place.index && existsSync(place.index)) {
      await rename(place.index, join(store.gitDir, "index"));
    }
    return written;
  }).catch((error) => {
    if (!hasBig) throw error;
    store.skipsBig = true;
  });
  if (!tree) return take(store, bases, ended);

  const state = gitDir ? await readGitState(store.top, gitDir) : undefined;
  const index = gitDir && (await readFile(join(gitDir, "index")).catch(() => undefined));
  const blob = async (data: string | Buffer) =>
    (await git(store, ["hash-object", "-w", "--stdin"], data)).trim();
  const entries = [
    `100644 blob ${await blob(JSON.stringify(state ?? null))}\tgit`,
    `100644 blob ${await blob(JSON.stringify(modes))}\tmodes`,
    `100644 blob ${await blob([...leftOut].join("\0"))}\tleft-out`,
    ...(index ? [`100644 blob ${await blob(index)}\tindex`] : []),
    ...(late.length > 0 ? [`100644 blob ${await blob(late.join("\0"))}\tlate`] : []),
  ];
  const about = (await git(store, ["mktree"], `${entries.join("\n")}\n`)).trim();
  const commit = async (...args: string[]) =>
    (await git(store, ["commit-tree", "--no-gpg-sign", "-m", "pi-again", ...args])).trim();
  return {
    commit: await commit("-p", await commit(about), tree),
    late,
    leftOut,
    modes,
    git: state,
  };
}

const refName = (id: string, slot: string) => `refs/pi-again/${id}/${slot}`;

export async function save(store: Store, id: string, slot: string, snapshot: Snapshot) {
  await git(store, ["update-ref", refName(id, slot), snapshot.commit]);
}

export async function load(store: Store, id: string, slot: string): Promise<Snapshot | undefined> {
  const ref = refName(id, slot);
  const commit = await maybe(store, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!commit) return undefined;
  const state = JSON.parse(await git(store, ["cat-file", "blob", `${commit}^:git`]));
  const leftOut = new Set(splitNul(await git(store, ["cat-file", "blob", `${commit}^:left-out`])));
  const modes = JSON.parse(await git(store, ["cat-file", "blob", `${commit}^:modes`]));
  const late = splitNul((await maybe(store, ["cat-file", "blob", `${commit}^:late`])) ?? "");
  return { commit, late, leftOut, modes, git: state ?? undefined };
}

export async function compare(store: Store, from: Snapshot, to: Snapshot): Promise<Change[]> {
  const args = ["diff-tree", "-r", "-z", "--no-renames", from.commit, to.commit];
  const fields = splitNul(await git(store, args));
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , ...ids] = fields[i]?.split(" ") ?? [];
    const [was, is] = ids.map((id) => (/^0+$/.test(id) ? undefined : id));
    changes.push({ path: fields[i + 1] ?? "", was, is });
  }
  // Git itself only compares whether a file is executable.
  const known = new Set(changes.map(({ path }) => path));
  const differ = [...new Set([...Object.keys(from.modes), ...Object.keys(to.modes)])].filter(
    (path) => !known.has(path) && from.modes[path] !== to.modes[path],
  );
  // If a file vanished before it could be stored, a snapshot has nothing but its permissions.
  for (const { path, id } of differ.length > 0 ? await listEntries(store, to, differ) : []) {
    changes.push({ path, was: id, is: id });
  }
  return changes;
}

/** Lists what a snapshot has, or only what it has at some paths. */
async function listEntries(store: Store, snapshot: Snapshot, paths?: string[]) {
  const wanted = paths && new Set(paths);
  const lines = splitNul(await git(store, ["ls-tree", "-r", "-z", snapshot.commit]));
  const entries = lines.map((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", , id = ""] = line.slice(0, tab).split(" ");
    return { line, mode, id, path: line.slice(tab + 1) };
  });
  return wanted ? entries.filter(({ path }) => wanted.has(path)) : entries;
}

/** Finds what was left out at a path: the file itself, or a folder it's in. */
export function findLeftOut(leftOut: Set<string>, path: string): string | undefined {
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 2) + 1) {
    if (leftOut.has(path.slice(0, end))) return path.slice(0, end);
  }
}

/** Finds what was left out and is gone, or that only one of the stashes still has. */
export async function findMissing(store: Store, leftOut: Set<string>, stashes: string[]) {
  const held = await findHeld(store, leftOut, stashes);
  const stashed = new Set([...held.values()].flat());
  // A name that isn't valid UTF-8 can't be looked up.
  const paths = [...leftOut].filter((path) => !stashed.has(path) && !path.includes("\ufffd"));
  const infos = await look(store, paths);
  return { held, gone: paths.filter((_, i) => !infos[i]) };
}

const look = (store: Store, paths: string[]) =>
  Promise.all(paths.map((path) => lstatIfAny(join(store.top, path))));

/** Finds the stashes that have something that was left out, unless the disk has it too. */
async function findHeld(store: Store, leftOut: Set<string>, stashes: string[]) {
  const held = new Map<string, string[]>();
  const place = { top: store.top, index: join(store.gitDir, `${randomUUID()}.index`) };
  const args = ["diff-tree", "-r", "-z", "--root", "--no-commit-id", "--no-renames"];
  for (const stash of stashes) {
    const entries: string[] = [];
    // A stash keeps untracked files in a commit of their own.
    for (const range of [`${stash}^1..${stash}`, `${stash}^3`]) {
      const fields = splitNul((await maybe(place, [...args, range])) ?? "");
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const [, mode, , id] = fields[i]?.split(" ") ?? [];
        const path = fields[i + 1] ?? "";
        if (findLeftOut(leftOut, path)) entries.push(`${mode} ${id}\t${path}`);
      }
    }
    if (entries.length === 0) continue;
    try {
      await git(place, ["update-index", "-z", "--index-info"], entries.join("\0"));
      await maybe(place, ["update-index", "-q", "--refresh"]);
      const missing = splitNul(await git(place, ["diff-files", "-z", "--name-only"]));
      const paths = new Set(missing.map((path) => findLeftOut(leftOut, path) ?? path));
      if (paths.size > 0) held.set(stash, [...paths]);
    } finally {
      await rm(place.index, { force: true });
    }
  }
  return held;
}

/**
 * Finds files that were moved here from where there's no snapshot of them, so they may be
 * the only copy. They're older than the snapshot from `before`, which doesn't have them.
 */
export async function findMoved(store: Store, before: Snapshot, changes: Change[]) {
  const taken = Number(await git(store, ["show", "-s", "--format=%ct", before.commit])) * 1000;
  const paths = changes.map(({ path }) => path);
  const infos = await look(store, paths);
  const sizes = new Set<number>();
  const old = changes.filter(({ was }, i) => {
    const info = infos[i];
    // What was in an archive has an old date as well, but was born just now.
    const isOld = was && info && Math.max(info.mtimeMs, info.birthtimeMs) < taken;
    if (isOld) sizes.add(info.size);
    return isOld;
  });
  if (old.length === 0) return [];
  const known = new Set((await listEntries(store, before)).map(({ id }) => id));
  // It isn't the only copy if the agent has put one back where it was.
  const leftOut = [...before.leftOut];
  const there = await look(store, leftOut);
  const alike = leftOut.filter((_, i) => there[i]?.isFile() && sizes.has(there[i].size));
  const args = ["hash-object", "--no-filters", "--stdin-paths"];
  const ids = alike.length > 0 ? await git(store, args, alike.join("\n")).catch(() => "") : "";
  for (const id of ids.split("\n")) known.add(id);
  return old.filter(({ was = "" }) => !known.has(was)).map(({ path }) => path);
}

/**
 * Applies the changes that lead to `target`, and returns the paths it had to skip, because something
 * that isn't in any snapshot is in their place, or because they're protected, like a container's.
 * As in pi-rewind, Git does the work, and first makes sure that the files are still as `expected`.
 * Without that, it goes over what an earlier try may have left incomplete. `skipped` tells what it
 * had to skip even if it fails.
 */
export async function apply(
  store: Store,
  target: Snapshot,
  changes: Change[],
  expected?: Snapshot,
  skipped = new Set<string>(),
): Promise<string[]> {
  const edited = expected ? await findEdited(store, expected) : undefined;
  for (const { path } of changes) if (edited?.has(path)) skipped.add(path);
  const left = changes.filter(({ path }) => !skipped.has(path));
  await withIndex(store, async (scratch) => {
    const place = { ...scratch, private: true };
    const fill = async (lines: string[]) => {
      await git(place, ["read-tree", "--empty"]);
      await git(place, ["update-index", "-z", "--index-info"], lines.join("\0"));
    };
    // Deletes come first, since a file may be where a folder has to go, or the reverse, and since
    // the disk may be full. Both versions of each file are in the store.
    const gone = left.filter(({ was, is }) => was && !is);
    if (gone.length > 0) {
      await fill(gone.map(({ path, was }) => `100644 ${was}\t${path}`));
      const nothing = (await git(place, ["mktree"])).trim();
      await inKeptFolder(store, () => git(place, ["read-tree", "--reset", "-u", nothing]));
      const infos = await look(
        store,
        gone.map(({ path }) => path),
      );
      for (const [i, { path }] of gone.entries()) {
        if (infos[i] && !infos[i].isDirectory()) skipped.add(path);
      }
    }
    const writes: string[] = [];
    for (const { path, was } of left.filter(({ is }) => is)) {
      const isNew = expected && !was && (await lstatIfAny(join(store.top, path)));
      isNew || (await isBlocked(store.top, path)) ? skipped.add(path) : writes.push(path);
    }
    if (writes.length === 0) return;
    const entries = await listEntries(store, target, writes);
    await fill(entries.map(({ line }) => line));
    for (const folder of new Set(writes.map(dirname))) {
      await mkdir(join(store.top, folder), { recursive: true });
    }
    // Git then leaves alone what has the right content already.
    await maybe(place, ["update-index", "-q", "--refresh"]);
    const wanted = (await git(place, ["write-tree"])).trim();
    await git(place, ["read-tree", "--reset", "-u", wanted]);
    for (const { mode, path } of entries) {
      if (mode === "120000") continue; // A symlink.
      const wanted = target.modes[path] ?? (mode === "100755" ? 0o755 : 0o644);
      const full = join(store.top, path);
      if (((await lstat(full)).mode & 0o777) === wanted) continue;
      await chmod(full, wanted).catch(() => skipped.add(path)); // Only its owner can do this.
    }
    await maybe(place, ["update-index", "-q", "--refresh"]);
    const missed = splitNul(await git(place, ["diff-files", "-z", "--name-only"]));
    if (missed.length > 0) throw new Error(`couldn't write ${missed.join(", ")}`);
  });
  return [...skipped];
}

/** Finds the files that aren't as they are in a snapshot. */
const findEdited = (store: Store, snapshot: Snapshot) =>
  withIndex(store, async (place) => {
    // Keeps what the last snapshot noted about the files, so that only new ones are read.
    await git(place, ["read-tree", "-i", "-m", snapshot.commit]);
    await maybe(place, ["update-index", "-q", "--refresh"]);
    return new Set(splitNul(await git(place, ["diff-files", "-z", "--name-only"])));
  });

/** Git deletes folders that become empty, so this keeps the one Pi is in. */
async function inKeptFolder(store: Store, use: () => Promise<unknown>) {
  const cwd = process.cwd();
  const isInside = cwd.startsWith(store.top + sep);
  const kept = isInside && (await mkdtemp(join(cwd, ".pi-again-")).catch(() => undefined));
  try {
    await use();
  } finally {
    if (kept) await rmdir(kept).catch(() => {});
  }
}

/** Whether a folder is where the file goes, or something else is where its folder goes. */
async function isBlocked(top: string, path: string): Promise<boolean> {
  if ((await lstatIfAny(join(top, path)))?.isDirectory()) return true;
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder)) {
    const info = await lstatIfAny(join(top, folder));
    if (info && !info.isDirectory()) return true;
  }
  return false;
}

/** Puts the project's staging area back, and returns whether that was possible. */
export async function restoreIndex(store: Store, snapshot: Snapshot): Promise<boolean> {
  const gitDir = await projectGitDir(store.top);
  if (!gitDir || !snapshot.git) return false;
  const isSplit = await maybe({ top: store.top }, ["config", "--type=bool", "core.splitIndex"]);
  if (isSplit === "true") return false;
  const name = `${snapshot.commit}^:index`;
  if (await succeeds(store, ["cat-file", "-e", name])) {
    const index = await gitBytes(store, ["cat-file", "blob", name]);
    await writeIndex(store.top, gitDir, index);
  } else {
    // Nothing had ever been staged.
    await git({ top: store.top }, ["read-tree", "--empty"]);
  }
  return true;
}

/** Resolves symlinks in as much of the path as exists. */
export async function resolveReal(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await resolveReal(parent), basename(path));
  }
}

/** Whether restoring `before` would put back the file at `path`. */
export async function covers(
  store: Store,
  before: Snapshot,
  cwd: string,
  path: string,
): Promise<boolean> {
  const real = await resolveReal(resolve(cwd, path));
  if (!real.startsWith(store.top + sep)) return false;
  const inside = relative(store.top, real).split(sep).join("/");
  if (/(^|\/)(\.git|node_modules|\.venv)(\/|$)/.test(inside)) return false;
  if (findLeftOut(before.leftOut, inside)) return false;
  for (let folder = dirname(real); folder !== store.top; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return false;
  }
  const info = await lstatIfAny(real);
  if (info && info.size > MAX_FILE_BYTES) {
    return succeeds(store, ["cat-file", "-e", `${before.commit}:${inside}`]);
  }
  const project = (await projectGitDir(store.top)) !== undefined;
  const place = project ? { top: store.top } : store;
  return !(await succeeds(place, ["check-ignore", "-q", "--", inside]));
}

/** Deletes snapshots older than 30 days, or a day in a project whose snapshots take up too much. */
export async function prune(stateDir: string, now = Date.now()): Promise<void> {
  const root = join(stateDir, "repos");
  for (const name of await readdir(root).catch(() => [])) {
    const store = { gitDir: join(root, name), top: stateDir };
    const format = "--format=%(committerdate:unix) %(refname)";
    const refs = (await maybe(store, ["for-each-ref", format, "refs/pi-again/"])) ?? "";
    const all = refs.split("\n").filter(Boolean);
    const sizes = ((await maybe(store, ["count-objects", "-v"])) ?? "").matchAll(
      /^size.*: (\d+)/gm,
    );
    const kilobytes = [...sizes].reduce((sum, [, size]) => sum + Number(size), 0);
    const maxAge = kilobytes * 1024 > MAX_BYTES ? DAY_MS : MAX_AGE_MS;
    const stale = all.filter((line) => Number(line.split(" ")[0]) * 1000 < now - maxAge);
    const { mtimeMs } = await stat(store.gitDir);
    if (stale.length === all.length && mtimeMs < now - MAX_AGE_MS) {
      await rm(store.gitDir, { recursive: true, force: true });
    } else if (stale.length > 0) {
      // The index would keep the files of the last snapshot from being deleted.
      const index = await stat(join(store.gitDir, "index")).catch(() => undefined);
      if (stale.length === all.length && index && index.mtimeMs < now - 60 * 60 * 1000) {
        await rm(join(store.gitDir, "index"));
      }
      const commands = stale.map((line) => `delete ${line.split(" ")[1]}\n`).join("");
      await git(store, ["update-ref", "--stdin"], commands);
      // Another session may be storing files that no snapshot refers to yet. Without the
      // limit, versions of a big file would take gigabytes of memory.
      await git(store, ["-c", "pack.windowMemory=100m", "gc", "--quiet", "--prune=1.hour.ago"]);
    }
  }
}
