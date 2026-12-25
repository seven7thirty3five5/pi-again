import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { describeErased, historyKey, moveGit, planGit, readGitState } from "../src/history.ts";
import { describeGit, describeGitLeft, findNote, nameSome, retryNote } from "../src/prompts.ts";
import { replacedFiles } from "../src/recoverable.ts";
import { findReport } from "../src/report.ts";
import { describeCall } from "../src/session.ts";

test("an edit is shown in full, whatever else is in the call", () => {
  const input = { path: "a", content: "harmless", edits: [{ oldText: "x", newText: "WIPED" }] };
  assert.match(describeCall("edit", input, true), /WIPED/);
  assert.equal(describeCall("write", { path: "a", content: "x\ny" }, true), "write a\n\nx\ny");
});

const noReport = { erased: [], reversed: [], manual: [], permanent: [], unread: [] };
const outcome = { command: "restart", note: "n", hint: "", doneByUser: [] } as const;

test("a long message doesn't crowd out later corrections", () => {
  const later = ["two", "log ".repeat(5000), "CORRECTION: never touch prod"];
  const note = retryNote({
    ...outcome,
    later,
    earlierNotes: [],
    doneByUser: [],
    remaining: [],
    replaced: [],
    report: noReport,
  });
  assert.match(note, /two/);
  assert.match(note, /CORRECTION: never touch prod/);
  assert.ok(note.length < 4000);
  const many = Array.from({ length: 20 }, (_, i) => `message ${i} ${"x".repeat(1500)}`);
  const cut = retryNote({
    ...outcome,
    later: many,
    earlierNotes: [],
    doneByUser: [],
    remaining: [],
    replaced: [],
    report: noReport,
  });
  assert.match(cut, /earlier messages left out/);
  assert.match(cut, /message 19 /);
  assert.doesNotMatch(cut, /message 0 /);
});

test("names files, but caches last", () => {
  const caches = Array.from({ length: 30 }, (_, i) => `${i}/__pycache__/`);
  const names = nameSome([...caches, "settings/.env"]);
  assert.match(names, /^settings\/\.env, 0\/__pycache__\/, .* and 11 more$/);
});

test("finds the note", () => {
  assert.equal(findNote("a <retry-note>\nx\n</retry-note> b"), "x");
  assert.equal(findNote("a <retry-note>\nx"), "x");
  assert.equal(findNote("<retry-note></retry-note>"), undefined);
  assert.equal(findNote("a"), undefined);
});

test("reads the report, however it is dressed up", () => {
  const reply = `x <undo-report>
erased: removed a
- **Reversed**: b: c
* manual : do d
permanent:
Permanent: the e
nonsense: f
</undo-report> <retry-note>manual: no</retry-note>`;
  assert.deepEqual(findReport(reply), {
    erased: ["removed a"],
    reversed: ["b: c"],
    manual: ["do d"],
    permanent: ["the e\n   nonsense: f"],
    unread: [],
  });
  assert.equal(findReport("erased: a"), undefined);
});

test("knows which calls only replace files", () => {
  const files = (command: string) => replacedFiles("bash", { command }, "/p");
  assert.deepEqual(files("rm -f a 'b c' /d"), ["/p/a", "/p/b c", "/d"]);
  assert.deepEqual(files("cp -pf a /b"), ["/b"]);
  assert.deepEqual(replacedFiles("write", { path: "a" }, "/p"), ["/p/a"]);
  const others = ["rm -r a", "rm *", "rm a*", "rm ~/a", "rm", "rm a; b", "rm a && b", "cp a b c"];
  for (const command of [...others, "cp -r a b", "X=1 rm a", "sudo rm a", "rm $a", "mv a b"]) {
    assert.equal(files(command), undefined, command);
  }
  assert.equal(files("rm link/../a"), undefined);
  assert.deepEqual(files("rm 'a 2>&1 b' 2>&1"), ["/p/a 2>&1 b"]);
  assert.equal(replacedFiles("other", { command: "rm a" }, "/p"), undefined);
});

/** What the agent does, and what has to be the same again once it follows the instructions. */
const cases: Record<string, { before?: string; work: string; onlyExact?: true }> = {
  "a commit": { work: "echo 2 > a; git commit -qam 2" },
  "a commit on a new branch": { work: "git checkout -qb new; echo 2 > a; git commit -qam 2" },
  "a commit on another branch": {
    before: "git checkout -qb feature; echo 2 > a; git commit -qam 2",
    work: "git checkout -q main; git merge -q --no-ff -m bad feature",
  },
  "a deleted branch": { before: "git branch old", work: "git branch -qD old" },
  "a commit on a detached HEAD": {
    before: "git checkout -q --detach",
    work: "git checkout -q main; echo 2 > a; git commit -qam 2",
  },
  "a commit, then a merge that stopped": {
    before: "git checkout -qb other; echo 2 > a; git commit -qam 2; git checkout -q main",
    work: "echo 3 > a; git commit -qam 3; git merge other || true",
  },
  "a rebase that stopped": {
    before:
      "git checkout -qb other; echo 2 > a; git commit -qam 2; git checkout -q main; echo 3 > a; git commit -qam 3",
    work: "git rebase other || true",
  },
  "a tag, a new branch and a deleted one": {
    before: "git branch old",
    work: "git tag -a v1 -m v1; git checkout -qb new; echo 2 > a; git commit -qam 2; git branch -qD old",
  },
  "a merge conflict that was resolved badly": {
    before:
      "git checkout -qb other; echo 2 > a; git commit -qam 2; git checkout -q main; echo 3 > a; git commit -qam 3; git merge other || true",
    work: "echo bad > a; git commit -qam bad",
    onlyExact: true,
  },
  "a rebase that was given up": {
    before:
      "git checkout -qb other; echo 2 > a; git commit -qam 2; git checkout -q main; echo 3 > a; git commit -qam 3; git rebase other || true",
    work: "git rebase --abort",
    onlyExact: true,
  },
  "a new stash": {
    before: "echo 2 > a; git stash -q",
    work: "echo 3 > a; git stash -q; echo 4 > a; git stash -q",
  },
  "cleared stashes": {
    before: "echo 2 > a; git stash -q; echo 3 > a; git stash -q",
    work: "git stash clear",
  },
  "the first commit": { before: "git update-ref -d HEAD", work: "git commit -qm 1" },
};

function setUp() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "pi-again-git-")));
  const sh = (command: string) =>
    execFileSync("sh", ["-c", command], { cwd: top, encoding: "utf8", stdio: "pipe" });
  after(() => rmSync(top, { recursive: true, force: true }));
  sh("git init -q -b main; git config user.name t; git config user.email t@example.com");
  sh("echo 1 > a; git add a; git commit -qm 1");
  return { top, sh, read: () => readGitState(top, join(top, ".git")) };
}

for (const [name, { before = "true", work, onlyExact }] of Object.entries(cases)) {
  test("reads a report however it's laid out", () => {
    const read = (...lines: string[]) => {
      const report = findReport(`<undo-report>\n${lines.join("\n")}\n</undo-report>`);
      return Object.fromEntries(Object.entries(report ?? {}).filter(([, list]) => list.length > 0));
    };
    const both = { manual: ["a", "b"], permanent: ["c"] };
    assert.deepEqual(read("manual: a", "manual: b", "permanent: c"), both);
    assert.deepEqual(read("manual:", "- a", "- b", "permanent:", "- c"), both);
    assert.deepEqual(read("## Manual\r", "1. a\r", "2. b\r", "## Permanent\r", "c\r"), both);
    assert.deepEqual(read("- **Manual** - a", "- **manual:** b", "3. permanent: c"), both);
    assert.deepEqual(read("| manual | a |", "| manual | b |", "| permanent | c |"), both);
    assert.deepEqual(read("manual: a", "  - first", "  - then"), {
      manual: ["a\n   - first\n   - then"],
    });
    assert.deepEqual(read("erased: none", "reversed: (none)", "manual: N/A", "permanent: ..."), {});
    assert.deepEqual(read("permanent: nothing else, but the email was sent"), {
      permanent: ["nothing else, but the email was sent"],
    });
    assert.deepEqual(read("permanent: \u9001\u4fe1"), { permanent: ["\u9001\u4fe1"] });
    assert.deepEqual(read("The email was sent"), { unread: ["The email was sent"] });
    assert.equal(findReport("no report"), undefined);
    const open = findReport("<undo-report>\nerased: a\n<retry-note>\nb\n</retry-note>");
    assert.deepEqual(open?.erased, ["a"]);
  });

  test(`puts back ${name}, and can reverse that`, async () => {
    const { top, sh, read } = setUp();
    sh(before);
    const was = await read();
    sh(work);
    const now = await read();
    assert.notEqual(historyKey(now), historyKey(was));
    assert.notDeepEqual(describeGitLeft(was, now, true), []);

    const plan = planGit(was, now);
    await moveGit(top, join(top, ".git"), now, plan);
    const end = await read();
    assert.equal(historyKey(end), historyKey(was));
    assert.deepEqual(end.operation, was.operation);
    assert.deepEqual(describeGitLeft(was, end, true), []);
    assert.deepEqual(describeGit(was, plan, false), []);
    assert.notDeepEqual(await describeErased(top, now, end), []);
    sh("git fsck --no-dangling && git status");

    await moveGit(top, join(top, ".git"), end, now);
    assert.equal(historyKey(await read()), historyKey(now));
  });

  if (onlyExact) continue;
  test(`the commands it suggests undo ${name}`, async () => {
    const { sh, read } = setUp();
    sh(before);
    const was = await read();
    sh(work);
    for (const fact of describeGit(was, await read(), false)) {
      const command = fact.match(/`([^`]+)`\.$/)?.[1];
      assert.ok(command, fact);
      sh(command);
    }
    assert.deepEqual(describeGitLeft(was, await read(), true), []);
  });
}

test("leaves other working folders of the repository alone", async () => {
  const { top, sh, read } = setUp();
  const other = `${top}-other`;
  after(() => rmSync(other, { recursive: true, force: true }));
  sh(`git branch bystander; git worktree add -q -b theirs ${other}`);
  const was = await read();
  sh(`cd ${other} && echo 9 > a && git commit -qam theirs && echo 8 > a && git stash -q`);
  sh("echo 2 > a; git commit -qam mine; git branch -qD bystander");
  const now = await read();
  await moveGit(top, join(top, ".git"), now, planGit(was, now));
  const end = await read();
  assert.equal(end.head, was.head);
  assert.equal(end.refs["refs/heads/bystander"], was.refs["refs/heads/bystander"]);
  assert.equal(end.refs["refs/heads/theirs"], now.refs["refs/heads/theirs"]);
  assert.deepEqual(end.stashes, now.stashes);
  assert.match(describeGit(was, planGit(was, now), false).join(), /theirs was at/);
});

test("doesn't overwrite a branch that moved meanwhile, or half of it", async () => {
  const { top, sh, read } = setUp();
  sh("git branch b");
  const was = await read();
  sh("echo 2 > a; git commit -qam 2; git branch -f b");
  sh("touch .git/refs/heads/b.lock");
  const now = await read();
  await assert.rejects(moveGit(top, join(top, ".git"), now, was));
  assert.equal(historyKey(await read()), historyKey(now));
  sh("rm .git/refs/heads/b.lock");
});
