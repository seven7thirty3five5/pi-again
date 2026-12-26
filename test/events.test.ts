import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import type { Request } from "./harness.ts";
import { bash, isRetry, isReview, NOTE, reported, setUp, steps } from "./scripts.ts";

describe("in Pi", { concurrency: 3 }, () => {
  test("files that were there before are never deleted", async (t) => {
    const pi = await setUp(t);
    pi.sh("mkdir lib && git init -q lib && echo mine > lib/work.txt");
    const big = "x".repeat(10 * 1024 * 1024 + 1);
    pi.write("big.bin", big);
    const work = steps(
      bash("echo > .gitignore; rm -rf lib/.git; git add -A; echo x > made.txt"),
      { tool: "write", args: { path: ".env", content: "KEY=new" } },
      "done",
    );
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : isRetry(r) ? "done" : work());
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.equal(pi.read("made.txt"), undefined);
    assert.equal(pi.read(".gitignore"), ".env");
    assert.equal(pi.read(".env"), "KEY=new");
    assert.equal(pi.read("lib/work.txt"), "mine");
    assert.equal(pi.read("big.bin")?.length, big.length);
    const brief = pi.requests.find(isReview)?.last ?? "";
    const copy = brief.match(/\.env was copied to (\S+)/)?.[1] ?? "";
    assert.equal(readFileSync(copy, "utf8"), "KEY=old\n");
    const note = pi.requests.find(isRetry)?.messages[0] ?? "";
    assert.match(note, /left as they are: \.env, big\.bin, lib\/work\.txt/);
    assert.deepEqual(pi.errors, []);
  });

  test("what is gone without a copy is said", async (t) => {
    const pi = await setUp(t);
    const work = steps(bash("rm .env"), "done");
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : isRetry(r) ? "done" : work());
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    const brief = pi.requests.find(isReview)?.last ?? "";
    assert.match(brief, /gone, and won't be put back for you: \.env\./);
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /no snapshot, and are gone: \.env/);
  });

  test("what the agent moved here from elsewhere isn't lost unasked", async (t) => {
    const pi = await setUp(t);
    pi.write("logo.png", "placeholder");
    pi.write("../logo.png", "LOGO");
    pi.sh("mkdir src; echo code > src/a; sleep 1");
    const move = "mv ../logo.png logo.png; mv .env old.env; mv app.txt moved.txt";
    const work = steps(bash(`${move}; mv src lib; ln -s lib src; echo KEY=new > .env`), "done");
    const review = steps(bash("cp logo.png ../logo.png"), NOTE);
    pi.script = (r) => (isRetry(r) ? "done" : isReview(r) ? review() : work());
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(pi.dialogs.at(-1)?.title ?? "", /:\n\n {2}logo\.png\n {2}old\.env\n$/);
    assert.equal(pi.read("old.env"), "KEY=old");
    assert.equal(pi.read("logo.png"), "LOGO");
    assert.equal(pi.read("moved.txt"), undefined);
    assert.equal(pi.read("src/a"), "code");
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /may be the user's[^\n]*old\.env/);
    assert.deepEqual(pi.errors, []);
  });

  test("/restart says which of the user's edits a later turn took away", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) => {
      if (r.last.includes("The user ran /")) return NOTE;
      if (isRetry(r) || r.last.startsWith("tool")) return "done";
      const two = "mv plan.txt two.txt; rm .key; git add -f .pin";
      return bash(r.last === "user: one" ? "mkdir out; echo x > out/one.txt" : two);
    };
    await pi.start();
    await pi.prompt("one");
    pi.write("plan.txt", "PLAN");
    pi.write(".gitignore", ".env\n.key\n.pin\nout/");
    pi.write(".key", "KEY");
    pi.write(".pin", "PIN");
    await pi.prompt("two");
    pi.answer = ({ options }) => options.find((option) => option.startsWith("Put these back"));
    await pi.prompt("/restart");
    assert.match(pi.dialogs[0]?.title ?? "", /:\n\n {2}\.gitignore\n {2}\.pin\n {2}two\.txt\n$/);
    assert.equal(pi.sh("git status --porcelain"), "");
    const note = pi.requests.at(-1)?.messages[0] ?? "";
    assert.match(note, /no snapshot, and are gone: \.key/);
    const [, show = ""] = note.match(/deleted them: plan\.txt\. [^`]+`([^`]+)<path>`/) ?? [];
    assert.equal(pi.sh(`${show}plan.txt`), "PLAN");
    assert.deepEqual(pi.errors, []);
  });

  test("a lock that a stopped Git command left there is named", async (t) => {
    const pi = await setUp(t);
    const work = steps(bash("echo x > app.txt; git add .; touch .git/index.lock"), "done");
    const review = steps(bash("rm .git/index.lock"), NOTE);
    pi.script = (r) => (isRetry(r) ? "done" : isReview(r) ? review() : work());
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(pi.requests.find(isReview)?.last ?? "", /project\/\.git\/index\.lock exists/);
    assert.equal(pi.sh("git status --porcelain"), "");
    assert.deepEqual(pi.errors, []);
  });

  test("snapshots that were cleaned up don't get in the way of new ones", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash(`echo ${r.last} > app.txt`);
    await pi.start();
    await pi.prompt("one");
    pi.sh(`cd ${pi.agentDir}/pi-again/repos/*; rm index
      git for-each-ref --format='delete %(refname)' | git update-ref --stdin
      git prune --expire=now`);
    await pi.prompt("two");
    assert.equal(pi.read("app.txt"), "user: two");
    await pi.prompt("/redo");
    assert.equal(pi.read("app.txt"), "user: one");
    assert.deepEqual(pi.errors, []);
  });

  test("what keeps the files from being put back is said, and reversed", async (t) => {
    const cases: [when: string, message: RegExp][] = [
      ["[ -e ../failed ] ||", /NO SPACE$/],
      ["", /NO SPACE\. Reversing that failed too/],
    ];
    for (const [when, message] of cases) {
      const pi = await setUp(t);
      // Files are written once the new ones are deleted.
      const fail = `[ -e new.txt ] || ${when} { touch ../failed; echo NO SPACE >&2; exit 1; }`;
      pi.beforeGit(`case "$*" in *read-tree*--reset*) ${fail};; esac`);
      pi.script = (r) =>
        r.last.includes("The user ran /")
          ? NOTE
          : r.last.startsWith("tool")
            ? "done"
            : bash("echo x > app.txt; echo x > new.txt; chmod 600 new.txt");
      await pi.start();
      await pi.prompt("go");
      const session = await pi.sessionFile();
      await pi.prompt("/redo");
      assert.match(pi.notices.at(-1) ?? "", message);
      assert.equal(await pi.sessionFile(), session);
      if (!when) continue;
      assert.equal(pi.read("app.txt"), "x");
      assert.equal(pi.sh("stat -c %a new.txt || stat -f %Lp new.txt"), "600");
    }
  });

  test("an edit at the last moment is kept, even if the rest is reversed", async (t) => {
    // Edits it just before the files are compared for the last time, and then has a command fail.
    const edit = `case "$*" in *"read-tree -i"*) echo user > app.txt; touch ../edited;; esac`;
    const fail = `case "$*" in *write-tree*) [ -e ../edited ] && [ ! -e ../failed ] && touch ../failed && exit 1;; esac`;
    // Or edits it while another extension holds up the fork, which it then stops.
    const hold = "writeFileSync('app.txt', 'user')";
    for (const isFork of [false, true]) {
      const pi = await setUp(t);
      const other = join(pi.root, "other.ts");
      writeFileSync(
        other,
        `import { writeFileSync } from "node:fs";
        export default (pi) => pi.on("session_before_fork", () => { ${hold}; return { cancel: true }; });`,
      );
      if (!isFork) pi.beforeGit(`${edit}\n${fail}`);
      pi.script = (r) =>
        r.last.includes("The user ran /")
          ? NOTE
          : r.last.startsWith("tool")
            ? "done"
            : bash("echo agent > app.txt; echo agent > other.txt; echo agent > .gitignore");
      await pi.start("-e", other);
      await pi.prompt("go");
      await pi.prompt("/redo");
      assert.match(
        pi.notices.at(-1) ?? "",
        isFork ? /stopped the fork. What/ : /write-tree failed/,
      );
      assert.equal(pi.read("app.txt"), "user");
      assert.equal(pi.read("other.txt"), "agent");
      assert.equal(pi.read(".gitignore"), "agent");
    }
  });

  test("a message queued until the agent was done is a turn of its own", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) => {
      if (r.last.includes("The user ran /")) return NOTE;
      if (isRetry(r) || r.last.startsWith("tool")) return "done";
      const name = r.last.replace("user: ", "");
      return bash(`${name === "first" ? "sleep 1; " : ""}echo x > ${name}.txt`);
    };
    await pi.start();
    await pi.send("prompt", { message: "first" });
    await new Promise((done) => setTimeout(done, 500));
    await pi.send("follow_up", { message: "second" });
    await pi.idle();
    assert.equal(pi.read("second.txt"), "x");
    await pi.prompt("/redo");
    assert.equal(pi.read("first.txt"), "x");
    assert.equal(pi.read("second.txt"), undefined);
    assert.equal(pi.requests.at(-1)?.last, "user: second");
    assert.deepEqual(pi.dialogs, []);
    assert.deepEqual(pi.errors, []);
  });

  test("an edit right after the turn is the user's, even before the snapshot is taken", async (t) => {
    const pi = await setUp(t);
    pi.beforeGit("sleep 0.05");
    const user = join(pi.root, "user.ts");
    writeFileSync(
      user,
      `import { readFileSync, writeFileSync } from "node:fs";
      export default (pi) => pi.on("agent_settled", () => {
        if (readFileSync("app.txt", "utf8") !== "agent\\n") return;
        globalThis.isDone ??= setTimeout(() => writeFileSync("app.txt", "user"), 50);
      });`,
    );
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : r.last === "user: go"
            ? bash("echo agent > app.txt; echo agent > other.txt")
            : bash("echo agent >> app.txt");
    // Its handler has to run before the one that takes the snapshot.
    await pi.start();
    await pi.stop();
    await pi.startWithout("-e", user, "-e", resolve("src/index.ts"));
    await pi.prompt("go");
    await pi.prompt("go on");
    await pi.prompt("/restart");
    assert.match(pi.dialogs[0]?.title ?? "", /:\n\n {2}app\.txt\n$/);
    assert.equal(pi.read("app.txt"), "useragent");
    assert.equal(pi.read("other.txt"), undefined);
  });

  test("a run started by another extension doesn't hide the user's edits", async (t) => {
    const pi = await setUp(t);
    const other = join(pi.root, "other.ts");
    writeFileSync(
      other,
      `export default (pi) => pi.registerCommand("poke", { handler: async () =>
        pi.sendMessage({ customType: "poke", content: "POKE", display: true }, { triggerTurn: true }) });`,
    );
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : r.last === "user: go" && !isRetry(r)
          ? bash("echo agent > other.txt")
          : "done";
    await pi.start("-e", other);
    await pi.prompt("go");
    pi.write("app.txt", "user");
    await pi.prompt("/poke");
    assert.ok(pi.requests.some(({ last }) => last.includes("POKE")));
    await pi.prompt("/redo");
    assert.match(pi.dialogs[0]?.title ?? "", /app\.txt/);
    assert.equal(pi.read("app.txt"), "user");
    assert.equal(pi.read("other.txt"), undefined);
    assert.deepEqual(pi.errors, []);
  });

  test("a turn that ran without pi-again isn't taken for part of the one before", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) => {
      if (r.last.includes("The user ran /")) return NOTE;
      if (isRetry(r) || r.last.startsWith("tool")) return "done";
      return bash(`echo x > ${r.last.replace("user: ", "")}.txt`);
    };
    await pi.start();
    await pi.prompt("first");
    const session = await pi.sessionFile();
    await pi.stop();
    await pi.startWithout("--session", session);
    await pi.prompt("second");
    await pi.stop();
    await pi.start("--session", session);
    await pi.prompt("/redo");
    assert.equal(pi.read("first.txt"), "x");
    assert.equal(pi.requests.at(-1)?.last, "user: second");
    assert.deepEqual(pi.errors, []);
  });

  test("a message sent during the review reaches the retry, and doesn't hide the note", async (t) => {
    const pi = await setUp(t);
    let reviewing = false;
    pi.script = (r) => {
      if (isRetry(r)) return "done";
      if (r.last.includes("The user ran /")) {
        reviewing = true;
        return bash("sleep 1 # wait");
      }
      if (r.last.includes("port is 81")) return "Understood.";
      return reviewing ? NOTE : "done";
    };
    await pi.start();
    await pi.prompt("go");
    const redo = pi.send("prompt", { message: "/redo" });
    for (let i = 0; !reviewing && i < 500; i++) await new Promise((done) => setTimeout(done, 20));
    await pi.send("follow_up", { message: "port is 81" });
    await redo;
    await pi.idle();
    assert.ok(!pi.dialogs.some(({ title }) => title.includes("without a note")));
    const note = pi.requests.at(-1)?.messages.join("\n") ?? "";
    assert.match(note, /THE-LESSON[\s\S]*## Later messages[\s\S]*port is 81/);
  });

  test("Git is put back, and what is left is passed on", async (t) => {
    const pi = await setUp(t);
    pi.sh("git checkout -qb other; echo 2 > app.txt; git commit -qam 2; git checkout -q main");
    pi.sh("echo 3 > app.txt; git commit -qam 3");
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash("git merge other; git branch extra");
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.doesNotMatch(pi.requests.find(isReview)?.last ?? "", /git merge --quit/);
    assert.equal(pi.read("app.txt"), "3");
    assert.equal(pi.sh("git status --porcelain; ls .git | grep MERGE_ || true"), "");
    assert.equal(pi.sh("git branch --list extra"), "");
    const note = pi.requests.find(isRetry)?.messages[0] ?? "";
    assert.match(note, /The branch extra\n- The unfinished merge/);
    assert.doesNotMatch(note, /Still different from before/);

    // The user's own staging since then has to stay, and the retry has to know.
    const work = steps(bash("echo x > bad.txt; git add bad.txt"), "done");
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : work());
    await pi.prompt("again");
    pi.write("mine.txt", "x");
    pi.sh("git add mine.txt");
    await pi.prompt("/redo");
    assert.match(pi.sh("git status --porcelain"), /A {2}mine\.txt/);
    assert.match(pi.requests.at(-1)?.messages.join("\n") ?? "", /staging area wasn't put back/);
    assert.deepEqual(pi.errors, []);
  });

  test("without a user, nothing is changed unasked", async (t) => {
    const pi = await setUp(t);
    const review = steps(bash("touch asked.txt"), NOTE);
    pi.script = (r) => (isRetry(r) ? "done" : isReview(r) ? review() : "done");
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    await pi.stop();
    await pi.print("--session", session, "/redo");
    assert.equal(pi.read("asked.txt"), undefined);
    assert.ok(pi.requests.some(({ last }) => last.includes("Nobody is here to approve")));
    assert.equal(pi.requests.at(-1)?.last, "user: go");
  });

  test("a long list of calls goes to a file, and a write shows its content", async (t) => {
    const pi = await setUp(t);
    let list = "";
    const outside = join(pi.root, "outside.txt");
    const review = steps({ tool: "write", args: { path: outside, content: "KEY=old" } }, NOTE);
    pi.script = (r) => {
      if (isRetry(r)) return "done";
      if (!isReview(r)) return r.last.startsWith("tool") ? "done" : bash(`: ${"y".repeat(13_000)}`);
      list ||= readFileSync(r.last.match(/it is in (\S+)\. Read/)?.[1] ?? "", "utf8");
      return review();
    };
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(list, /^1\. : y{13000}$/);
    assert.match(pi.dialogs[0]?.title ?? "", /write .*outside\.txt\n\nKEY=old/);
    assert.deepEqual(pi.errors, []);
  });

  test("what the user edits while a question is open is kept", async (t) => {
    for (const pick of ["Leave these as they are", "Put these back too"]) {
      const pi = await setUp(t);
      pi.script = (r) =>
        r.last.includes("The user ran /")
          ? NOTE
          : isRetry(r) || r.last.startsWith("tool")
            ? "done"
            : bash("echo agent > app.txt; echo agent > other.txt");
      pi.answer = () => {
        // Changes each time, but is only asked about again along with another file.
        pi.write("app.txt", `user ${pi.dialogs.length}`);
        if (pi.dialogs.length === 1) pi.write("other.txt", "PRECIOUS");
        return pick;
      };
      await pi.start();
      await pi.prompt("go");
      pi.write("app.txt", "user");
      await pi.prompt("/redo");
      assert.equal(pi.dialogs.length, 2);
      assert.match(pi.dialogs[1]?.title ?? "", /other\.txt\n {2}app\.txt/);
      const isKept = pick.startsWith("Leave");
      assert.equal(pi.read("other.txt"), isKept ? "PRECIOUS" : undefined);
      assert.equal(pi.read("app.txt"), isKept ? "user 2" : "original");
      const store = pi.sh(`ls -d ${pi.agentDir}/pi-again/repos/*`);
      const refs = pi.sh(`git --git-dir=${store} for-each-ref --format='%(refname)'`).split("\n");
      const failed = refs.find((ref) => ref.includes("/failed-"));
      assert.equal(pi.sh(`git --git-dir=${store} show ${failed}:other.txt`), "PRECIOUS");
      assert.deepEqual(pi.errors, []);
    }
  });

  test("what the user edits during the review is asked about", async (t) => {
    const pi = await setUp(t);
    const review = steps(bash("touch asked.txt"), NOTE);
    pi.script = (r) =>
      isRetry(r)
        ? "done"
        : isReview(r)
          ? review()
          : r.last.startsWith("tool")
            ? "done"
            : bash("echo x > app.txt");
    pi.answer = ({ options }) => {
      if (pi.dialogs.length === 1) pi.write("own.txt", "MINE");
      return options[0];
    };
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(pi.dialogs[1]?.title ?? "", /own\.txt/);
    assert.equal(pi.read("own.txt"), "MINE");
    assert.equal(pi.read("app.txt"), "original");
    assert.deepEqual(pi.errors, []);
  });

  test("a message sent around a model error belongs to the turn", async (t) => {
    for (const status of [503, 400]) {
      const pi = await setUp(t);
      const work = steps(bash("sleep 1; echo x > app.txt"), { status }, "done");
      pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : isRetry(r) ? "done" : work());
      await pi.start();
      await pi.send("prompt", { message: "go" });
      if (status === 503) await pi.until(() => pi.events.includes("auto_retry_start"));
      else await pi.until(() => pi.events.includes("tool_execution_start"));
      await pi.send(status === 503 ? "steer" : "follow_up", { message: "use tabs" });
      await pi.idle();
      await pi.prompt("/redo");
      assert.equal(pi.read("app.txt"), "original");
      assert.equal(pi.requests.at(-1)?.last, "user: go");
      assert.match(pi.requests.at(-1)?.messages[0] ?? "", /use tabs/);
    }
  });

  test("a tool that ends the run ends the turn", async (t) => {
    const pi = await setUp(t);
    const finish = join(pi.root, "finish.ts");
    writeFileSync(
      finish,
      `export default (pi) => pi.registerTool({ name: "finish", label: "finish", description: "Finish",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "FIN" }], details: {}, terminate: true }) });`,
    );
    const work = steps(
      bash("sleep 1; echo x > first.txt"),
      { tool: "finish", args: {} },
      bash("echo x > second.txt"),
      "done",
    );
    pi.script = (r) => (r.last.includes("The user ran /") ? NOTE : isRetry(r) ? "done" : work());
    await pi.start("-e", finish);
    await pi.send("prompt", { message: "first" });
    await pi.until(() => pi.events.includes("tool_execution_start"));
    await pi.send("follow_up", { message: "second" });
    await pi.idle();
    assert.equal(pi.read("second.txt"), "x");
    await pi.prompt("/redo");
    assert.equal(pi.read("first.txt"), "x");
    assert.equal(pi.read("second.txt"), undefined);
    assert.equal(pi.requests.at(-1)?.last, "user: second");
  });

  test("stopping Pi while it compacts after the note stops /redo", async (t) => {
    const pi = await setUp(t);
    pi.contextWindow = 26_000;
    const compaction = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 500 };
    writeFileSync(join(pi.agentDir, "settings.json"), JSON.stringify({ compaction }));
    pi.write("big.txt", `${"word ".repeat(20)}\n`.repeat(300));
    const review = steps(bash("cat big.txt"), NOTE + "x ".repeat(5000));
    pi.script = (r) => {
      if (pi.events.includes("compaction_start")) return { wait: 20_000 };
      if (isReview(r)) return review();
      return r.last.startsWith("tool") ? "done" : bash("echo x > app.txt");
    };
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    void pi.send("prompt", { message: "/redo" });
    await pi.until(() => pi.events.includes("compaction_start"));
    await pi.send("abort");
    await pi.until(() => pi.notices.join().includes("/redo stopped"));
    assert.equal(await pi.sessionFile(), session);
    assert.equal(pi.read("app.txt"), "x");
  });

  test("the prompt is sent even if another extension is quicker", async (t) => {
    const pi = await setUp(t);
    const eager = join(pi.root, "eager.ts");
    writeFileSync(
      eager,
      `export default (pi) => pi.on("session_start", (event) => { if (event.reason === "fork")
        pi.sendMessage({ customType: "x", content: "HELLO", display: true }, { triggerTurn: true }); });`,
    );
    pi.script = (r) =>
      r.last.includes("The user ran /") ? NOTE : r.last.includes("HELLO") ? { wait: 500 } : "done";
    await pi.start("-e", eager);
    await pi.prompt("go");
    await pi.prompt("/redo");
    await pi.until(() => pi.requests.at(-1)?.last === "user: go" && pi.requests.length > 2);
    await pi.idle();
    assert.match(pi.requests.at(-1)?.messages.join() ?? "", /HELLO/);
    assert.deepEqual(pi.errors, []);
  });

  test("images added to the failed turn reach the retry", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last !== "user: go"
          ? "done"
          : bash("sleep 1");
    await pi.start();
    await pi.send("prompt", { message: "go" });
    await pi.until(() => pi.events.includes("tool_execution_start"));
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const images = [{ type: "image", data, mimeType: "image/png" }];
    await pi.send("steer", { message: "like this", images });
    await pi.idle();
    await pi.prompt("/redo");
    assert.equal(pi.requests.at(-1)?.last, "user: go");
    assert.equal(pi.requests.at(-1)?.images, 1);
  });

  test("/restart says what it can't reach on other branches", async (t) => {
    const pi = await setUp(t);
    const back = join(pi.root, "back.ts");
    writeFileSync(
      back,
      `export default (pi) => pi.registerCommand("back", { handler: async (_, ctx) => {
        const first = ctx.sessionManager.getEntries().find((e) => e.type === "message");
        await ctx.navigateTree(first.id); } });`,
    );
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash(`echo x > ${r.last.replace("user: ", "")}.txt`);
    await pi.start("-e", back);
    await pi.prompt("one");
    await pi.prompt("/back");
    await pi.prompt("three");
    await pi.prompt("/restart");
    assert.equal(pi.read("one.txt"), "x");
    assert.equal(pi.read("three.txt"), undefined);
    assert.match(pi.notices.join(), /weren't undone/);
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /Still different from before[\s\S]*\/tree/);
  });

  test("what only the user can undo is a list to tick off", async (t) => {
    const report = reported("manual: Delete the draft", "manual: Tell Kim", "permanent: The email");
    const pi = await setUp(t);
    pi.script = (r) => (r.last.includes("The user ran /") ? report : "done");
    const picks = [
      "Go on with the new attempt",
      "[ ] 1. Delete the draft",
      "[ ] 2. Tell Kim",
      "[x] 2. Tell Kim",
      "Go on with the new attempt",
    ];
    pi.answer = () => picks[pi.dialogs.length - 1];
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(pi.dialogs[0]?.title ?? "", /can't be undone:\n- The email/);
    const { title = "", options } = pi.dialogs[1] ?? {};
    assert.match(title, /1\. Delete the draft\n2\. Tell Kim/);
    assert.equal(options?.length, 4);
    assert.equal(pi.dialogs.length, 5);
    const note = pi.requests.at(-1)?.messages[0] ?? "";
    assert.match(note, /Undone by the user:\n- Delete the draft\n\nStill there.*:\n- Tell Kim\n/);
    assert.match(note, /Can't be undone.*:\n- The email/);
    assert.deepEqual(pi.errors, []);
  });

  test("a missing report is said before going on", async (t) => {
    const pi = await setUp(t);
    const reply = NOTE.slice(NOTE.indexOf("Reading"));
    pi.script = (r) => (r.last.includes("The user ran /") ? reply : "done");
    await pi.start();
    await pi.prompt("go");
    await pi.prompt("/redo");
    assert.match(pi.dialogs[0]?.title ?? "", /wrote no report/);
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /isn't clear[\s\S]*wrote no report/);
  });

  test("stopping at that list leaves the session and the files alone", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? reported("permanent: The email")
        : r.last.startsWith("tool")
          ? "done"
          : bash("echo x > app.txt; git commit -qam x");
    pi.answer = () => undefined;
    await pi.start();
    await pi.prompt("go");
    const session = await pi.sessionFile();
    const head = pi.sh("git rev-parse HEAD");
    await pi.prompt("/redo");
    assert.equal(await pi.sessionFile(), session);
    assert.equal(pi.sh("git rev-parse HEAD"), head);
    assert.equal(pi.read("app.txt"), "x");
    assert.match(pi.notices.join(), /\/redo stopped/);
  });

  test("a push is erased with the user's approval, or else mentioned", async (t) => {
    for (const isAllowed of [true, false]) {
      const pi = await setUp(t);
      pi.sh(
        "git init -q --bare ../remote; git remote add origin ../remote; git push -qu origin main",
      );
      const head = pi.sh("git rev-parse HEAD");
      const review = (r: Request) =>
        r.last.includes("The user ran /")
          ? bash(r.last.match(/erase it: `([^`]+)`/)?.[1] ?? "echo no command")
          : NOTE;
      pi.script = (r) =>
        isRetry(r)
          ? "done"
          : isReview(r)
            ? review(r)
            : r.last.startsWith("tool")
              ? "done"
              : bash("echo x > app.txt; git commit -qam bad; git push -q; git fetch -q");
      pi.answer = ({ options }) => options[isAllowed ? 0 : 1];
      await pi.start();
      await pi.prompt("go");
      const bad = pi.sh("git rev-parse HEAD");
      await pi.prompt("/redo");
      assert.match(pi.dialogs[0]?.title ?? "", /git push --force-with-lease=main:/);
      assert.equal(pi.sh("git rev-parse HEAD"), head);
      assert.equal(pi.sh("git -C ../remote rev-parse main"), isAllowed ? head : bad);
      const note = pi.requests.at(-1)?.messages[0] ?? "";
      assert.equal(/pushed to main on origin is still/.test(note), !isAllowed);
      assert.deepEqual(pi.errors, []);
    }
  });

  test("what changes while the agent only reads isn't the agent's", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash("cat app.txt");
    const user = join(pi.root, "user.ts");
    writeFileSync(
      user,
      `import { execSync } from "node:child_process";
      export default (pi) => pi.on("tool_execution_end", () => {
        execSync("echo user > app.txt; git commit -qam user; echo user > new.txt");
      });`,
    );
    await pi.start("-e", user);
    await pi.prompt("go");
    const head = pi.sh("git rev-parse HEAD");
    await pi.stop();
    await pi.start("-c");
    await pi.prompt("/redo");
    assert.equal(pi.sh("git rev-parse HEAD"), head);
    assert.equal(pi.read("app.txt"), "user");
    assert.equal(pi.read("new.txt"), "user");
    assert.match(pi.dialogs[0]?.title ?? "", /new\.txt/);
    assert.deepEqual(pi.errors, []);
  });

  test("Git is left alone if the user changed it too", async (t) => {
    const pi = await setUp(t);
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : isRetry(r) || r.last.startsWith("tool")
          ? "done"
          : bash("echo x > app.txt");
    await pi.start();
    await pi.prompt("go");
    pi.sh("git commit -qam 'by the user'");
    const head = pi.sh("git rev-parse HEAD");
    await pi.prompt("/redo");
    assert.equal(pi.sh("git rev-parse HEAD"), head);
    assert.match(pi.requests.find(isReview)?.last ?? "", /they may be the user's/);
    assert.match(pi.requests.at(-1)?.messages[0] ?? "", /HEAD is at/);
    assert.deepEqual(pi.errors, []);
  });
});
