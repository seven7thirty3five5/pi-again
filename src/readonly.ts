/**
 * Decides whether a shell command only reads. While /redo cleans up, such a
 * command runs freely and any other one waits for the user, so when in doubt
 * the answer is no: a wrong no costs a question, a wrong yes costs data.
 */

/** Commands that only read, whatever their arguments. */
const ANY_ARGS = new Set([
  "basename",
  "cat",
  "cmp",
  "cut",
  "diff",
  "dirname",
  "du",
  "df",
  "echo",
  "grep",
  "head",
  "id",
  "ls",
  "pgrep",
  "ps",
  "pwd",
  "readlink",
  "realpath",
  "stat",
  "tail",
  "true",
  "uname",
  "wc",
  "which",
  "whoami",
]);

/** Commands that read unless given one of these arguments. */
const EXCEPT: Record<string, RegExp> = {
  find: /^-(delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/,
  lsof: /^[-+]D/,
  rg: /^--(pre|hostname-bin|search-zip)|^-[a-zA-Z]*z/,
};

/** Subcommands that only read, unless given an argument in WRITES. */
const SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set([
    "blame",
    "describe",
    "diff",
    "log",
    "ls-files",
    "ls-tree",
    "merge-base",
    "rev-list",
    "rev-parse",
    "shortlog",
    "show",
    "status",
  ]),
  npm: new Set(["ls", "list"]),
  pip: new Set(["list", "show", "freeze"]),
  docker: new Set(["images", "inspect", "logs", "ps"]),
  brew: new Set(["list"]),
  systemctl: new Set(["status", "is-active", "is-enabled", "list-units"]),
};

/** Arguments that make a subcommand write to a file or run a program. */
const WRITES: Record<string, RegExp> = {
  git: /^--(ou|ext|textc|filters)/,
  npm: /^-(?!(g|a|l|-all|-global|-json|-long|-parseable|-depth(=\d+)?)$)/,
  pip: /^--(lo|ca)/,
};

/** Whole commands, for subcommands that read in one form and write in another. */
const EXACT = new Set([
  "git branch",
  "git branch -a",
  "git branch -v",
  "git branch -vv",
  "git branch --show-current",
  "git reflog",
  "git remote",
  "git remote -v",
  "git stash list",
  "git tag",
  "git worktree list",
]);

const WILDCARD = "\0";

/**
 * Splits a command line into simple commands, or returns undefined if it uses
 * anything but plain words, quotes, pipes and separators.
 */
export function parse(text: string): string[][] | undefined {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  // Discarding errors and joining the two outputs are the only safe redirections.
  const harmless = /(2>&1|2>[ \t]?\/dev\/null)(?=[ \t\n;|]|$)/y;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    harmless.lastIndex = i;
    if (word === undefined && harmless.test(text)) {
      i = harmless.lastIndex - 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const end = text.indexOf(char, i + 1);
      if (end < 0) return undefined;
      const quoted = text.slice(i + 1, end);
      if (char === '"' && /[$`\\]/.test(quoted)) return undefined;
      word = (word ?? "") + quoted;
      i = end;
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === ";" || char === "\n") {
      endCommand();
    } else if (char === "|") {
      if (text[i + 1] === "|") i++;
      else if (text[i + 1] === "&") return undefined;
      endCommand();
    } else if (char === "&") {
      if (text[i + 1] !== "&") return undefined;
      i++;
      endCommand();
    } else if (/[$`\\<>(){}#!\r\0]/.test(char)) {
      return undefined;
    } else {
      // The shell can expand a leading wildcard to a flag, so tell it from a quoted one.
      if (word === undefined && /[*?[]/.test(char)) word = WILDCARD;
      word = (word ?? "") + char;
    }
  }
  endCommand();
  return commands;
}

function readsOnly(words: string[]): boolean {
  const [name = "", ...args] = words;
  if (ANY_ARGS.has(name)) return true;
  if (EXACT.has(words.join(" "))) return true;
  if (args.some((arg) => arg.startsWith(WILDCARD))) return false;
  const except = EXCEPT[name];
  if (except) return !args.some((arg) => except.test(arg));
  if (!SUBCOMMANDS[name]?.has(args[0] ?? "")) return false;
  return !args.some((arg) => WRITES[name]?.test(arg));
}

export function isReadOnlyCommand(line: string): boolean {
  const commands = parse(line);
  return commands?.every(readsOnly) ?? false;
}
