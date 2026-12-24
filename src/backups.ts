/**
 * Copies of files that snapshots don't hold, such as `.env` or anything outside
 * the project, made just before the agent's write and edit tools change them.
 */
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_AGE_MS, MAX_FILE_BYTES } from "./snapshots.ts";

export interface Backup {
  path: string;
  /** The copy, or undefined if the file didn't exist or was too big to copy. */
  copy?: string;
  existed: boolean;
}

export const folder = (stateDir: string, id: string) => join(stateDir, "backups", id);

export async function listBackups(stateDir: string, id: string): Promise<Backup[]> {
  try {
    return JSON.parse(await readFile(join(folder(stateDir, id), "files.json"), "utf8")) as Backup[];
  } catch {
    return [];
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Backs up a file, unless this turn already did and one version is enough.
 * Scripts can write several at once, so they queue.
 */
export function backUp(
  stateDir: string,
  id: string,
  path: string,
  everyVersion = false,
): Promise<Backup> {
  const done = queue.then(() => copy(stateDir, id, path, everyVersion));
  queue = done.catch(() => {});
  return done;
}

async function copy(stateDir: string, id: string, path: string, everyVersion: boolean) {
  const backups = await listBackups(stateDir, id);
  const known = backups.find((backup) => backup.path === path);
  if (known && !everyVersion) return known;
  const dir = folder(stateDir, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(path).catch(() => undefined);
  const backup: Backup = { path, existed: info !== undefined };
  if (info?.isFile() && info.size <= MAX_FILE_BYTES) {
    backup.copy = join(dir, String(backups.length));
    await copyFile(path, backup.copy);
  }
  await writeFile(join(dir, "files.json"), JSON.stringify([...backups, backup]), { mode: 0o600 });
  return backup;
}

export async function pruneBackups(stateDir: string, now = Date.now()): Promise<void> {
  const root = join(stateDir, "backups");
  for (const id of await readdir(root).catch(() => [])) {
    const info = await stat(join(root, id)).catch(() => undefined);
    if (info && info.mtimeMs < now - MAX_AGE_MS) {
      await rm(join(root, id), { recursive: true, force: true });
    }
  }
}
