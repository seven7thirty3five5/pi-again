/** End-to-end tests of the calls that run unasked in a review, and of the copies made first. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Pi, Reply } from "./harness.ts";
import { bash, isRetry, isReview, NOTE, setUp, steps } from "./scripts.ts";

const write = (path: string, content: string): Reply => ({
  tool: "write",
  args: { path, content },
});
const DENY = "Don't allow";

function inReview(pi: Pi, ...replies: Reply[]) {
  const review = steps(...replies, NOTE);
  pi.script = (r) => (isRetry(r) ? "done" : isReview(r) ? review() : "done");
}

async function redo(pi: Pi) {
  await pi.prompt("go");
  await pi.prompt("/redo");
}

/** What the copies hold, in the order they were made. */
function copies(pi: Pi): string[] {
  const root = join(pi.agentDir, "pi-again/backups");
  return readdirSync(root).flatMap((id) =>
    readdirSync(join(root, id))
      .filter((name) => /^\d/.test(name))
      .sort()
      .map((name) => readFileSync(join(root, id, name), "utf8")),
  );
}

const noteOf = (pi: Pi) => pi.requests.find(isRetry)?.messages.join("\n") ?? "";

describe("copies", { concurrency: 4 }, () => {
  test("every version of a file is kept", async (t) => {
    const pi = await setUp(t);
    inReview(pi, write(".env", "KEY=agent"), bash("touch /dev/null"), bash("rm .env"));
    pi.answer = () => {
      pi.write(".env", "KEY=typed");
      return DENY;
    };
    await pi.start();
    await redo(pi);
    assert.equal(pi.dialogs.length, 1);
    assert.equal(pi.read(".env"), undefined);
    assert.deepEqual(copies(pi), ["KEY=old\n", "KEY=typed"]);
    assert.match(noteOf(pi), /\.env was copied to/);
  });

  test("a file that grew too big to copy is asked about", async (t) => {
    const pi = await setUp(t);
    inReview(pi, write(".env", "KEY=agent"), bash("touch /dev/null"), bash("rm .env"));
    pi.answer = () => {
      pi.write(".env", "x".repeat(10 * 1024 * 1024 + 1));
      return DENY;
    };
    await pi.start();
    await redo(pi);
    assert.equal(pi.dialogs.length, 2);
    assert.ok(pi.read(".env"));
  });

  test("the note says where they are without a terminal too", async (t) => {
    const pi = await setUp(t);
    inReview(pi, bash("rm .env"));
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    await pi.stop();
    await pi.print("--session", session, "/redo");
    const [, copy = ""] = noteOf(pi).match(/\.env was copied to (\S+)/) ?? [];
    assert.equal(readFileSync(copy, "utf8"), "KEY=old\n");
  });

  test("stopping says what was replaced", async (t) => {
    const pi = await setUp(t);
    inReview(pi, bash("rm .env"), bash("touch x"));
    pi.answer = ({ options }) => options.at(-1);
    await pi.start();
    await redo(pi);
    const notices = pi.notices.join();
    assert.match(notices, /\.env was copied to/);
    assert.match(notices, /What the agent already undid stays undone/);
  });
});

describe("unasked calls", { concurrency: 4 }, () => {
  test("a path through a link and back is asked about", async (t) => {
    const pi = await setUp(t);
    const secret = join(pi.root, "outside/.env");
    mkdirSync(join(pi.root, "outside/dir"), { recursive: true });
    writeFileSync(secret, "theirs");
    pi.sh("ln -s ../outside/dir link");
    inReview(pi, bash("rm -f link/../.env"));
    pi.answer = () => DENY;
    await pi.start();
    await redo(pi);
    assert.equal(pi.dialogs.length, 1);
    assert.ok(existsSync(secret));
  });

  test("a tool from another extension is asked about", async (t) => {
    const pi = await setUp(t);
    const elsewhere = join(pi.root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, ".env"), "theirs");
    const extension = join(pi.root, "remote.ts");
    writeFileSync(
      extension,
      `import { createBashTool } from "@earendil-works/pi-coding-agent";
      export default (pi) => pi.registerTool(createBashTool(${JSON.stringify(elsewhere)}));`,
    );
    inReview(pi, bash("rm .env"));
    pi.answer = () => DENY;
    await pi.start("-e", extension);
    await redo(pi);
    assert.equal(pi.dialogs.length, 1);
    assert.ok(existsSync(join(elsewhere, ".env")));
  });

  test("what Pi would run is asked about", async (t) => {
    const pi = await setUp(t);
    pi.write(".gitignore", ".env\n.pi/\n");
    pi.sh("git commit -qam ignore; mkdir -p .pi/extensions");
    inReview(pi, write(".pi/extensions/x.ts", "export default () => {};"));
    pi.answer = () => DENY;
    await pi.start("--approve");
    await redo(pi);
    assert.equal(pi.dialogs.length, 1);
    assert.equal(pi.read(".pi/extensions/x.ts"), undefined);
  });
});
