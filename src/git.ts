/** Runs Git. */
import { spawn } from "node:child_process";

const TIMEOUT_MS = 120_000;

/** Where a Git command runs. Without a gitDir, Git finds the project's own. */
export interface Place {
  top: string;
  gitDir?: string;
  index?: string;
  /** Create files that only the user can read, and ignore permissions otherwise. */
  private?: boolean;
}

function run(place: Place, args: string[], input: string | Buffer = "") {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  Object.assign(env, {
    GIT_AUTHOR_NAME: "pi-again",
    GIT_AUTHOR_EMAIL: "pi-again@localhost",
    GIT_COMMITTER_NAME: "pi-again",
    GIT_COMMITTER_EMAIL: "pi-again@localhost",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  });
  if (place.gitDir) {
    env.GIT_DIR = place.gitDir;
    env.GIT_WORK_TREE = place.top;
  }
  if (place.index) env.GIT_INDEX_FILE = place.index;
  const config = [
    "core.hooksPath=/dev/null",
    "core.fsmonitor=false",
    // With other values for these, Git can miss changes to a file it once stored.
    "core.ignoreStat=false",
    "core.checkStat=default",
    "core.trustctime=true",
    ...(place.private ? ["core.fileMode=false"] : []),
  ];

  return new Promise<{ code: number; stdout: Buffer; stderr: string }>((done) => {
    const options = { cwd: place.top, env, timeout: TIMEOUT_MS };
    const umask = place.private ? process.umask(0o077) : undefined;
    const child = spawn("git", [...config.flatMap((each) => ["-c", each]), ...args], options);
    if (umask !== undefined) process.umask(umask);
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      done({ code: -1, stdout: Buffer.alloc(0), stderr: error.message }),
    );
    child.on("close", (code) => done({ code: code ?? -1, stdout: Buffer.concat(out), stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export async function gitBytes(place: Place, args: string[], input?: string | Buffer) {
  const { code, stdout, stderr } = await run(place, args, input);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit code ${code}`}`);
  return stdout;
}

export async function git(place: Place, args: string[], input?: string | Buffer) {
  return (await gitBytes(place, args, input)).toString();
}

/** Runs a Git command that fails when there's nothing to find. */
export async function maybe(place: Place, args: string[]): Promise<string | undefined> {
  const { code, stdout } = await run(place, args);
  return code === 0 ? stdout.toString().trim() || undefined : undefined;
}

/** Lists files, along with the folders Git couldn't open, which it only warns about. */
export async function listPaths(place: Place, args: string[]) {
  const { code, stdout, stderr } = await run(place, ["ls-files", "-z", ...args]);
  if (code !== 0) throw new Error(`git ls-files failed: ${stderr.trim()}`);
  const warnings = stderr.matchAll(/could not open directory '(.*?)\/?': /g);
  return {
    paths: splitNul(stdout.toString()),
    unreadable: [...warnings].map(([, folder]) => `${folder}/`),
  };
}

export const succeeds = async (place: Place, args: string[]) => (await run(place, args)).code === 0;

export const splitNul = (text: string) => text.split("\0").filter(Boolean);
