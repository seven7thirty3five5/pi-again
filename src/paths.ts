/** Finds the file that Pi's write and edit tools mean by a path, the way Pi does. */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The spellings the edit tool tries, for names a model types differently from the disk. */
function spellings(path: string): string[] {
  return [path, path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")].flatMap((form) => {
    const decomposed = form.normalize("NFD");
    return [
      form,
      form.replace(/ (AM|PM)\./gi, "\u202f$1."),
      decomposed,
      form.replace(/'/g, "\u2019"),
      decomposed.replace(/'/g, "\u2019"),
    ];
  });
}

export function findFile(tool: string, input: unknown, cwd: string): string | undefined {
  const path = (input as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return undefined;
  let plain: string;
  try {
    plain = path.startsWith("file://") ? fileURLToPath(path) : path;
  } catch {
    return undefined; // Pi rejects it too.
  }
  const place = (form: string) => resolve(cwd, form.replace(/^~(?=\/|$)/, homedir()));
  const found = tool === "edit" ? spellings(plain).map(place).find(existsSync) : undefined;
  return found ?? place(plain);
}
