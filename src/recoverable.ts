/**
 * Finds the files that a call replaces or deletes, for the few calls that do
 * nothing else. With a copy of those files, such a call can be reversed.
 */
import { resolve } from "node:path";
import { findFile } from "./paths.ts";
import { parse } from "./readonly.ts";

export function replacedFiles(name: string, input: unknown, cwd: string): string[] | undefined {
  if (name === "write" || name === "edit") {
    const path = findFile(name, input, cwd);
    return path ? [path] : undefined;
  }
  const command = (input as { command?: unknown } | undefined)?.command;
  if (name !== "bash" || typeof command !== "string") return undefined;
  const commands = parse(command);
  const [tool, ...args] = commands?.length === 1 ? (commands[0] ?? []) : [];
  // The shell may turn these into other names, and `..` after a link leads elsewhere than it seems.
  if (args.some((arg) => /[*?[\]~\0]|(^|\/)\.\.(\/|$)/.test(arg))) return undefined;
  const flags = args.filter((arg) => arg.startsWith("-"));
  const paths = args.filter((arg) => !arg.startsWith("-")).map((path) => resolve(cwd, path));
  if (tool === "rm" && paths.length > 0 && flags.every((flag) => flag === "-f")) return paths;
  if (tool === "cp" && paths.length === 2 && flags.every((flag) => /^-[fp]+$/.test(flag))) {
    return paths.slice(1);
  }
  return undefined;
}
