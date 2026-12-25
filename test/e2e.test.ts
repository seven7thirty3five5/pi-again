import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Request } from "./harness.ts";
import { bash, isRetry, isReview, NOTE, reported, setUp, steps } from "./scripts.ts";

describe("in Pi", { concurrency: 3 }, () => {
  test("/redo reviews, undoes, forks and tries again", async (t) => {
    const pi = await setUp(t);
    const outside = join(pi.root, "outside.txt");
    writeFileSync(outside, "outside-old");
    const head = pi.sh("git rev-parse HEAD");
    pi.write("staged.txt", "mine");
    pi.sh("git add staged.txt");
    const status = pi.sh("git status --porcelain");

    const work = steps(
      bash("echo broken > app.txt; echo x > bad.txt; git add . && git commit -qm bad"),
      { tool: "write", args: { path: outside, content: "outside-new" } },
      { tool: "write", args: { path: ".env", content: "KEY=new" } },
      { tool: "write", args: { path: "new.txt", content: "x" } },
      "FAILED-REPLY",
    );
    const review = steps(
      bash("git log --oneline"),
      { tool: "write", args: { path: "app.txt", content: "by hand" } },
      bash("COPY"),
      bash("touch declined.txt"),
      reported("erased: The new outside file", "reversed: SOMETHING"),
    );
    // Only the brief says where the copy is.
    const undo = (r: Request) => {
      const step = review();
      const copy = r.messages.join().match(/outside\.txt was copied to (\S+)/)?.[1];
      return typeof step === "object" && JSON.stringify(step).includes("COPY")
        ? bash(`cp ${copy} ${outside}`)
        : step;
    };
    const again = steps(bash("echo good > app.txt"), "done");
    pi.script = (r) => (isRetry(r) ? again() : isReview(r) ? undo(r) : work());
    pi.answer = ({ title, options }) => options[title.includes("touch") ? 1 : 0];

    await pi.start();
    await pi.prompt("make it");
    assert.equal(pi.read("app.txt"), "broken");
    const failed = await pi.sessionFile();
    await pi.prompt("/redo wrong file");

    assert.deepEqual(pi.errors, []);
    assert.equal(pi.read("app.txt"), "good");
    assert.equal(pi.read("bad.txt"), undefined);
    assert.equal(pi.read("new.txt"), undefined);
    assert.equal(pi.read(".env"), "KEY=new", "ignored files are left to the agent");
    assert.equal(readFileSync(outside, "utf8"), "outside-old");
    assert.equal(pi.sh("git rev-parse HEAD"), head);
    pi.sh("git checkout -q -- app.txt");
    assert.equal(pi.sh("git status --porcelain"), status);

    // Only what may be final is asked.
    assert.deepEqual(
      pi.dialogs.map(({ title }) => title.trim().split("\n").at(-1)),
      ["touch declined.txt"],
    );
    assert.match(pi.notices.join(), /The agent replaced files/);
    const reviewed = pi.requests.filter((r) => isReview(r) && !isRetry(r));
    const brief = reviewed[0]?.messages.at(-1) ?? "";
    assert.match(brief, /The user says: wrong file/);
    assert.match(brief, /and so are local commits/);
    assert.doesNotMatch(brief, /HEAD was at/);
    assert.match(brief, /1\. echo broken/);
    assert.match(brief, /outside\.txt was copied to/);
    assert.match(brief, /\.env was copied to/);
    assert.ok(reviewed.some(({ last }) => last.includes("put back automatically")));
    assert.ok(reviewed.some(({ last }) => last.includes("The user declined")));

    // The fork knows the lesson and nothing else.
    const retry = pi.requests.find(isRetry);
    assert.equal(retry?.messages.length, 2);
    assert.match(retry?.messages[0] ?? "", /THE-LESSON/);
    assert.match(retry?.messages[0] ?? "", /wrong file/);
    assert.match(
      retry?.messages[0] ?? "",
      /as if it never happened:\n- Changes to .*bad\.txt[\s\S]*The commit \w+ bad[\s\S]*outside file[\s\S]*a trace remains:\n- SOMETHING/,
    );
    assert.equal(retry?.last, "user: make it");
    assert.doesNotMatch(retry?.messages.join() ?? "", /FAILED-REPLY/);
    const fork = await pi.sessionFile();
    assert.notEqual(fork, failed);
    assert.equal(JSON.parse(readFileSync(fork, "utf8").split("\n")[0] ?? "").parentSession, failed);
    assert.match(readFileSync(failed, "utf8"), /FAILED-REPLY/);
  });

  test("/redo keeps earlier turns, and works again on a retry that failed", async (t) => {
    const pi = await setUp(t);
    let n = 0;
    pi.script = (r) => {
      if (r.last.includes("The user ran /")) return NOTE.replace("LESSON", `LESSON-${++n}`);
      if (r.last.startsWith("tool")) return "done";
      const name = r.last.replace("user: ", "");
      return bash(`echo x >> ${name}-${n}.txt; [ ${n} -gt 0 ] || echo x >> app.txt`);
    };
    await pi.start();
    await pi.prompt("first");
    await pi.prompt("second");
    await pi.prompt("/redo");
    assert.equal(pi.read("first-0.txt"), "x");
    assert.equal(pi.read("second-0.txt"), undefined);
    assert.equal(pi.read("second-1.txt"), "x");
    await pi.prompt("/redo");
    assert.equal(pi.read("first-0.txt"), "x");
    assert.equal(pi.read("second-1.txt"), undefined);
    assert.equal(pi.read("second-2.txt"), "x");
    const last = pi.requests.at(-1)?.messages.join("\n") ?? "";
    assert.match(last, /LESSON-1[\s\S]*LESSON-2/);
    assert.equal(last.match(/user: second/g)?.length, 1);

    await pi.prompt("/restart");
    assert.equal(pi.read("first-0.txt"), undefined);
    assert.equal(pi.read("second-2.txt"), undefined);
    assert.equal(pi.read("first-3.txt"), "x");
    assert.equal(pi.read("app.txt"), "original");
    const [note, prompt] = pi.requests.at(-2)?.messages ?? [];
    assert.match(note ?? "", /LESSON-3[\s\S]*## Later messages[\s\S]*second/);
    assert.equal(prompt, "user: first");
    // What /redo put back isn't taken for the user's edits.
    assert.deepEqual(pi.dialogs, []);
    assert.deepEqual(pi.errors, []);
  });

  test("edits by the user are kept unless they say otherwise", async (t) => {
    for (const answer of [0, 1, 2]) {
      const pi = await setUp(t);
      pi.script = (r) =>
        r.last.includes("The user ran /")
          ? NOTE
          : isRetry(r) || r.last.startsWith("tool")
            ? "done"
            : bash("echo agent > app.txt; echo agent > other.txt");
      pi.answer = ({ options }) => options[answer];
      await pi.start();
      await pi.prompt("go");
      pi.write("app.txt", "user");
      const session = await pi.sessionFile();
      await pi.prompt("/redo");
      assert.equal(pi.dialogs.length, 1);
      assert.match(pi.dialogs[0]?.title ?? "", /app\.txt/);
      assert.doesNotMatch(pi.dialogs[0]?.title ?? "", /other\.txt/);
      assert.equal(pi.read("app.txt"), ["user", "original", "user"][answer]);
      assert.equal(pi.read("other.txt"), answer === 2 ? "agent" : undefined);
      assert.equal((await pi.sessionFile()) === session, answer === 2);
      assert.deepEqual(pi.errors, []);
    }
  });

  test("stopping leaves everything as it was, and /redo still finds the right turn", async (t) => {
    const pi = await setUp(t);
    const stop = bash("touch declined.txt");
    const review = steps(stop, stop, NOTE);
    pi.script = (r) =>
      isRetry(r)
        ? "done"
        : isReview(r)
          ? review()
          : r.last.startsWith("tool")
            ? "done"
            : bash("echo x > app.txt");
    // The first time by choosing it, and the second time with Escape.
    pi.answer = ({ options }) => (pi.dialogs.length === 1 ? options[2] : undefined);
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    await pi.prompt("/redo");
    await pi.prompt("/redo");
    assert.equal(pi.dialogs.length, 2);
    assert.equal(await pi.sessionFile(), session);
    assert.equal(pi.read("app.txt"), "x");
    assert.equal(pi.read("declined.txt"), undefined);
    assert.match(pi.notices.join(), /\/redo stopped/);

    await pi.prompt("/redo");
    assert.equal(pi.read("app.txt"), "original");
    assert.equal(pi.requests.at(-1)?.last, "user: go");
    assert.deepEqual(pi.errors, []);
  });

  test("a review without a note asks before going on", async (t) => {
    for (const answer of [0, 1]) {
      const pi = await setUp(t);
      pi.script = (r) => (r.last.includes("The user ran /") ? "It broke because of Y." : "done");
      pi.answer = ({ options }) => options[answer];
      await pi.start();
      await pi.prompt("go");
      await pi.prompt("/redo");
      assert.match(pi.dialogs[0]?.title ?? "", /without a note/);
      assert.equal(pi.requests.some(isRetry), answer === 0);
      if (answer === 0) assert.match(pi.requests.find(isRetry)?.messages[0] ?? "", /because of Y/);
    }
  });

  test("/redo interrupts a turn, and passes on what the user added to it", async (t) => {
    const pi = await setUp(t);
    const work = steps(bash("echo x > app.txt; sleep 1"), { wait: 20_000 });
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : isRetry(r) ? "done" : work());
    await pi.start();
    await pi.send("prompt", { message: "go" });
    await new Promise((done) => setTimeout(done, 700));
    await pi.send("steer", { message: "use tabs" });
    await new Promise((done) => setTimeout(done, 1500));
    await pi.prompt("/redo");
    assert.equal(pi.read("app.txt"), "original");
    const retry = pi.requests.find(isRetry);
    assert.equal(retry?.last, "user: go");
    assert.match(retry?.messages[0] ?? "", /## Later messages[\s\S]*use tabs/);
    assert.deepEqual(pi.errors, []);
  });

  test("the fork keeps the model the user switched to", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : "done");
    await pi.start();
    await pi.prompt("go");
    await pi.send("set_model", { provider: "fake", modelId: "two" });
    await pi.prompt("/redo");
    assert.equal(pi.requests.at(-1)?.model, "two");
    assert.equal(pi.requests.at(-1)?.last, "user: go");
  });

  test("/redo works after Pi restarts, and with a prompt in a plain folder", async (t) => {
    const pi = await setUp(t);
    pi.sh("rm -rf .git");
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash("echo x > app.txt; git init -q");
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    await pi.stop();
    await pi.start("--session", session);
    await pi.prompt("/redo");
    assert.equal(pi.read("app.txt"), "original");
    assert.equal(pi.requests.at(-1)?.last, "user: go");
    assert.match(pi.requests.find(isReview)?.last ?? "", /its `\.git` isn't put back/);
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /now finds \S+\/\.git\./);
    assert.deepEqual(pi.errors, []);
  });

  test("files come back if another extension stops the fork", async (t) => {
    const pi = await setUp(t);
    const blocker = join(pi.root, "blocker.ts");
    writeFileSync(
      blocker,
      `export default (pi) => pi.on("session_before_fork", () => ({ cancel: true }));`,
    );
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : r.last.startsWith("tool")
          ? "done"
          : bash("echo x > app.txt; echo y > new.txt; git add new.txt");
    await pi.start("-e", blocker);
    await pi.prompt("go");
    const status = pi.sh("git status --porcelain");
    await pi.prompt("/redo");
    assert.equal(pi.read("app.txt"), "x");
    assert.equal(pi.read("new.txt"), "y");
    assert.equal(pi.sh("git status --porcelain"), status);
    assert.match(pi.notices.join(), /stopped the fork/);
  });

  test("a turn from before pi-again was installed is undone by hand", async (t) => {
    const pi = await setUp(t);
    const review = steps({ tool: "write", args: { path: "app.txt", content: "original" } }, NOTE);
    pi.script = (r) => (isRetry(r) ? "done" : isReview(r) ? review() : "done");
    await pi.start("--no-session");
    await pi.prompt("/redo");
    assert.match(pi.notices.join(), /nothing to try again/);
    await pi.stop();

    const session = join(pi.root, "old.jsonl");
    const at = { timestamp: new Date().toISOString() };
    const entries = [
      {
        type: "session",
        version: 3,
        id: "00000000-0000-4000-8000-000000000000",
        cwd: pi.cwd,
        ...at,
      },
      {
        type: "message",
        id: "aaaaaaaa",
        parentId: null,
        message: { role: "user", content: "old request", timestamp: 1 },
        ...at,
      },
    ];
    writeFileSync(session, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    pi.write("app.txt", "broken");
    await pi.start("--session", session);
    await pi.prompt("/redo");
    assert.match(pi.notices.join(), /can't be put back automatically/);
    assert.deepEqual(pi.dialogs, [], "a copy is kept, so there's nothing to ask");
    assert.match(pi.notices.join(), /The agent replaced files/);
    assert.equal(pi.read("app.txt"), "original");
    assert.equal(pi.requests.at(-1)?.last, "user: old request");
    assert.deepEqual(pi.errors, []);
    assert.ok(existsSync(session));
  });
});
