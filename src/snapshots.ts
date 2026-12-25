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
const MAX_FILES = 100_000;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Folders that are left out even if Git doesn't ignore them. */
const SKIP = ["--exclude=node_modules/", "--exclude=.venv/"];

/** Store bytes as they are: no line-ending conversion, filters or keywords. */
const ATTRIBUTES = "* -text !eol !ident !filter !working-tree-encoding\n";

export interface Store {
  /** The private repository. */
  gitDir: string;
  /** The folder it covers: the project's repository, or else Pi's working directory. */
  top: string;
}

export interface Snapshot {
  commit: string;
  /** What existed but isn't in the snapshot. Folders end in a slash. */
  leftOut: string[];
  /** Files that changed between the end of the turn and this snapshot of it. */
  late: string[];
  /** Permissions that Git doesn't keep, where they aren't the usual ones. */
  modes: Record<string, number>;
  /** Undefined if the project isn't a Git repository. */
  git?: GitState;
}

export interface Change {
  path: string;
  existsBefore: boolean;
  existsAfter: boolean;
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
  const unreadable = new Set<string>();

  const paths = [...new Set([...listed, ...kept])];
  if (paths.length > MAX_FILES) throw new Error(`there are more than ${MAX_FILES} files`);
  const disk = readDisk(store.top);
  const files: string[] = [];
  const late: string[] = [];
  const modes: Record<string, number> = {};
  let bytes = 0;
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
          if (code !== "ENOENT" && code !== "ENOTDIR") unreadable.add(path);
          return;
        }
        if (info.isDirectory()) {
          // A nested repository, or a file that made way for a folder.
          const nested = existsSync(join(full, ".git"));
          if (nested) leftOut.add(path.endsWith("/") ? path : `${path}/`);
        } else if (!info.isFile() && !info.isSymbolicLink()) leftOut.add(path);
        else if (info.size > MAX_FILE_BYTES && !kept.has(path)) leftOut.add(path);
        else {
          files.push(path);
          if (info.mtimeMs > ended) late.push(path);
          bytes += info.size;
          const mode = info.mode & 0o777;
          if (info.isFile() && mode !== usualMode(mode)) modes[path] = mode;
        }
      }),
    );
  }
  if (bytes > MAX_BYTES) throw new Error("the files are bigger than 2 GB together");
  const without = [...leftOut].filter((path) => !kept.has(path));
  return { files, late, modes, leftOut: [...new Set([...without, ...unreadable])] };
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
  const { files, late, leftOut, modes } = await listFiles(store, !!gitDir, bases, ended);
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
  });

  const state = gitDir ? await readGitState(store.top, gitDir) : undefined;
  const index = gitDir && (await readFile(join(gitDir, "index")).catch(() => undefined));
  const blob = async (data: string | Buffer) =>
    (await git(store, ["hash-object", "-w", "--stdin"], data)).trim();
  const entries = [
    `100644 blob ${await blob(JSON.stringify(state ?? null))}\tgit`,
    `100644 blob ${await blob(JSON.stringify(modes))}\tmodes`,
    `100644 blob ${await blob(leftOut.join("\0"))}\tleft-out`,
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
  const leftOut = splitNul(await git(store, ["cat-file", "blob", `${commit}^:left-out`]));
  const modes = JSON.parse(await git(store, ["cat-file", "blob", `${commit}^:modes`]));
  const late = splitNul((await maybe(store, ["cat-file", "blob", `${commit}^:late`])) ?? "");
  return { commit, late, leftOut, modes, git: state ?? undefined };
}

export async function compare(store: Store, from: Snapshot, to: Snapshot): Promise<Change[]> {
  const args = ["diff-tree", "-r", "-z", "--name-status", "--no-renames", from.commit, to.commit];
  const fields = splitNul(await git(store, args));
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({
      path: fields[i + 1] ?? "",
      existsBefore: fields[i] !== "A",
      existsAfter: fields[i] !== "D",
    });
  }
  return changes;
}

/** Whether a path was left out of a snapshot, by itself or with its folder. */
export const wasLeftOut = (snapshot: Snapshot, path: string) =>
  snapshot.leftOut.some((left) => left === path || (left.endsWith("/") && path.startsWith(left)));

/**
 * Applies the changes that lead to `target`, and returns the paths it had to
 * skip because something that isn't in any snapshot is in their place.
 */
export async function apply(store: Store, target: Snapshot, changes: Change[]): Promise<string[]> {
  // Deletes come first, since a file may be where a folder has to go, or the reverse.
  for (const { path } of changes.filter((change) => !change.existsAfter)) {
    if (await isBlocked(store.top, path)) continue;
    await rm(join(store.top, path), { force: true });
    await removeEmptyFolders(store.top, dirname(path));
  }
  const writes: string[] = [];
  const skipped: string[] = [];
  for (const { path } of changes.filter((change) => change.existsAfter)) {
    (await isBlocked(store.top, path)) ? skipped.push(path) : writes.push(path);
  }
  if (writes.length > 0) {
    await withIndex(store, async (place) => {
      const wanted = new Set(writes);
      const listed = splitNul(await git(store, ["ls-tree", "-r", "-z", target.commit]));
      const entries = listed.filter((line) => wanted.has(line.slice(line.indexOf("\t") + 1)));
      await git(place, ["read-tree", "--empty"]);
      await git(place, ["update-index", "-z", "--index-info"], entries.join("\0"));
      for (const folder of new Set(writes.map(dirname))) {
        await mkdir(join(store.top, folder), { recursive: true });
      }
      const args = ["checkout-index", "-f", "-z", "--stdin"];
      await git({ ...place, private: true }, args, writes.join("\0"));
      for (const entry of entries) {
        const path = entry.slice(entry.indexOf("\t") + 1);
        if (entry.startsWith("120000")) continue; // A symlink.
        const mode = target.modes[path] ?? (entry.startsWith("100755") ? 0o755 : 0o644);
        await chmod(join(store.top, path), mode);
      }
      await maybe(place, ["update-index", "-q", "--refresh"]);
      const missed = splitNul(await git(place, ["diff-files", "-z", "--name-only"]));
      if (missed.length > 0) throw new Error(`couldn't write ${missed.join(", ")}`);
    });
  }
  return skipped;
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

async function removeEmptyFolders(top: string, folder: string): Promise<void> {
  for (let path = folder; path !== "."; path = dirname(path)) {
    const full = join(top, path);
    if (full === process.cwd()) return;
    try {
      await rmdir(full);
    } catch {
      return;
    }
  }
}

/** Puts the project's staging area back, and returns whether that was possible. */
export async function restoreIndex(store: Store, snapshot: Snapshot): Promise<boolean> {
  const gitDir = await projectGitDir(store.top);
  if (!gitDir || !snapshot.git) return false;
  if (await maybe({ top: store.top }, ["config", "core.splitIndex"])) return false;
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
  if (wasLeftOut(before, inside)) return false;
  for (let folder = dirname(real); folder !== store.top; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return false;
  }
  const info = await lstatIfAny(real);
  if (info && info.size > MAX_FILE_BYTES) return false;
  const project = (await projectGitDir(store.top)) !== undefined;
  const place = project ? { top: store.top } : store;
  return !(await succeeds(place, ["check-ignore", "-q", "--", inside]));
}

/** Deletes snapshots older than 30 days, of every project. */
export async function prune(stateDir: string, now = Date.now()): Promise<void> {
  const root = join(stateDir, "repos");
  for (const name of await readdir(root).catch(() => [])) {
    const store = { gitDir: join(root, name), top: stateDir };
    const format = "--format=%(committerdate:unix) %(refname)";
    const refs = (await maybe(store, ["for-each-ref", format, "refs/pi-again/"])) ?? "";
    const all = refs.split("\n").filter(Boolean);
    const stale = all.filter((line) => Number(line.split(" ")[0]) * 1000 < now - MAX_AGE_MS);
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
      // Another session may be storing files that no snapshot refers to yet.
      await git(store, ["gc", "--quiet", "--prune=1.hour.ago"]);
    }
  }
}
