/** End-to-end tests of what happens to Git, on the remote and in other worktrees too. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Pi } from "./harness.ts";
import { bash, isRetry, isReview, NOTE, setUp, steps } from "./scripts.ts";

const BAD = "echo bad > app.txt; git commit -qam bad;";
const KIM =
  "cd ../kim; git pull -q; echo k > kim.txt; git add .; git commit -qm kims; git push -q origin HEAD; cd ../project;";

/** Runs a turn and undoes it. In the review, the agent runs the commands picked from its prompt. */
async function redo(pi: Pi, turn: string, pick: (brief: string) => string[] = () => []) {
  const work = steps(bash(turn), "done");
  let review: ReturnType<typeof steps> | undefined;
  pi.script = (r) => {
    if (isRetry(r)) return "done";
    if (!isReview(r)) return work();
    review ??= steps(...pick(r.last).map(bash), NOTE);
    return review();
  };
  await pi.prompt("go");
  await pi.prompt("/redo");
  return {
    brief: pi.requests.find(isReview)?.last ?? "",
    note: pi.requests.find(isRetry)?.messages[0] ?? "",
  };
}

const matches = (pattern: RegExp) => (brief: string) =>
  [...brief.matchAll(pattern)].map((match) => match[1] ?? "");

describe("pushes", { concurrency: 4 }, () => {
  // What is left on the remote's branch, and whether the bad commit is gone from it.
  const cases: Record<string, [before: string, turn: string, branch: string, left: string]> = {
    "a colleague pushed before": [KIM, `git pull -q; ${BAD} git push -q`, "main", "kims first"],
    "a colleague's branch was never fetched": [
      "cd ../kim; git checkout -qb feature; echo k > k.txt; git add .; git commit -qm kims; git push -q origin feature",
      `git fetch -q; git checkout -q feature; ${BAD} git push -q`,
      "feature",
      "kims first",
    ],
    "the branch has no log yet": ["", `${BAD} git push -q`, "main", "first"],
    "pushed twice": [
      "",
      `${BAD} git push -q; git commit -q --allow-empty -m bad2; git push -q`,
      "main",
      "first",
    ],
    "a new branch": ["", `git checkout -qb mine; ${BAD} git push -qu origin mine`, "mine", ""],
    "a colleague pushed on top": [
      "",
      `${BAD} git push -q; ${KIM} git pull -q`,
      "main",
      "kims bad first",
    ],
    "a colleague pushed in between": [
      "",
      `${BAD} git push -q; ${KIM} git pull -q; git commit -q --allow-empty -m bad2; git push -q`,
      "main",
      "bad2 kims bad first",
    ],
  };
  for (const [name, [before, turn, branch, left]] of Object.entries(cases)) {
    test(name, async (t) => {
      const pi = await setUp(t);
      pi.sh(`git config core.logAllRefUpdates false; git init -q --bare -b main ../remote
        git remote add origin ../remote; git push -qu origin main
        git config --unset core.logAllRefUpdates
        git clone -q ../remote ../kim; cd ../kim
        git config user.name kim; git config user.email kim@example.com`);
      if (before) pi.sh(before);
      await pi.start();
      const { note } = await redo(pi, turn, matches(/erase it: `([^`]+)`/g));
      const log = `git -C ../remote log --format=%s ${branch} -- 2>/dev/null || true`;
      assert.equal(pi.sh(log).split("\n").join(" "), left);
      assert.equal(pi.sh("git log --format=%s; git status --short"), "first");
      const isErased = !left.includes("bad");
      assert.equal(/still in its history/.test(note), !isErased, note);
      assert.equal(/The commit \w+ bad/.test(note), isErased, note);
      assert.doesNotMatch(note, /The commit \w+ kims/);
      assert.deepEqual(pi.errors, []);
    });
  }

  test("a deleted remote branch can be put back", async (t) => {
    const pi = await setUp(t);
    pi.sh(`git init -q --bare -b main ../remote; git remote add origin ../remote
      git checkout -qb feature; git commit -q --allow-empty -m theirs; git push -q origin feature
      git checkout -q main; git branch -qD feature`);
    await pi.start();
    await redo(pi, "git push -q origin --delete feature", matches(/put it back: `([^`]+)`/g));
    assert.equal(pi.sh("git -C ../remote log -1 --format=%s feature"), "theirs");
  });
});

describe("local Git", { concurrency: 4 }, () => {
  const STATE =
    "git log -1 --format=%s; git branch --format='%(refname:short)'; git stash list; git status --short";
  const cases: Record<string, [before: string, turn: string, review?: RegExp]> = {
    "a worktree with a branch": [
      "",
      `git worktree add -q -b extra ../wt; ${BAD}`,
      /`(git branch -D [^`]+)`/g,
    ],
    "a stash next to another worktree": [
      "git worktree add -q -b side ../wt",
      `echo wip > app.txt; git stash -q; ${BAD}`,
      /`(git stash drop [^`]+)`/g,
    ],
    "a renamed branch": ["git branch a", `git branch -m a a/b; ${BAD}`],
    "a branch renamed the other way": ["git branch a/b", `git branch -m a/b c; git branch -m c a`],
    "a stash from the middle": [
      "for i in 1 2 3; do echo $i > app.txt; git stash push -qm s$i; done",
      "git stash pop -q 'stash@{1}'",
    ],
    "a widened sparse checkout": [
      "mkdir a b; echo a > a/a; echo b > b/b; git add .; git commit -qm dirs; git sparse-checkout set a",
      "git sparse-checkout set a b",
    ],
    "a bisect of the user": [
      "for i in 1 2 3 4; do git commit -q --allow-empty -m c$i; done; git bisect start -q; git bisect bad; git bisect good HEAD~4",
      "git bisect reset",
    ],
    "a bisect of the agent": [
      "for i in 1 2 3 4; do git commit -q --allow-empty -m c$i; done",
      "git bisect start -q; git bisect bad; git bisect good HEAD~4",
    ],
  };
  for (const [name, [before, turn, review]] of Object.entries(cases)) {
    test(name, async (t) => {
      const pi = await setUp(t);
      if (before) pi.sh(`{ ${before}; } > ../out 2>&1`);
      const state = `${STATE}; git bisect log 2>/dev/null || true`;
      const was = pi.sh(state);
      await pi.start();
      const pick = (brief: string) => [
        ...(turn.includes("worktree") ? ["git worktree remove --force ../wt"] : []),
        ...(review ? matches(review)(brief) : []),
      ];
      const { note } = await redo(pi, turn, pick);
      assert.equal(pi.sh(state), was);
      assert.doesNotMatch(note, /Still different/);
      assert.deepEqual(pi.errors, []);
    });
  }

  test("a stash with the only copy of a file is kept until the file is back", async (t) => {
    const cases: [turn: string, isBack: boolean, parent?: string][] = [
      ["git stash push -q --all", true, "^3"],
      ["git add -f .env; git stash push -q", true, ""],
      ["git stash push -q --all", false],
    ];
    for (const [turn, isBack, parent = ""] of cases) {
      const pi = await setUp(t);
      await pi.start();
      const { brief, note } = await redo(pi, turn, (text) =>
        matches(/get it with `([^`]+)<path>`/g)(text).map((command) =>
          isBack ? `${command.replace("^3", parent)}.env` : "true",
        ),
      );
      assert.doesNotMatch(brief, /gone, and won't be put back/);
      assert.equal(pi.read(".env"), isBack ? "KEY=old" : undefined);
      assert.equal(pi.sh("git stash list").includes("WIP"), !isBack);
      assert.equal(/Still different[\s\S]*git restore/.test(note), !isBack, note);
      assert.deepEqual(pi.errors, []);
    }
  });

  test("a stash that was kept doesn't keep /restart from undoing the rest", async (t) => {
    const pi = await setUp(t);
    await pi.start();
    const turns = [BAD, "git stash push -q --all", "echo bad2 > app.txt; git commit -qam bad2"];
    pi.script = (r) =>
      r.last.includes("The user ran /")
        ? NOTE
        : r.last.startsWith("tool")
          ? "done"
          : bash(turns.shift() ?? "true");
    await pi.prompt("one");
    await pi.prompt("two");
    await pi.prompt("/redo");
    assert.equal(pi.sh("git log --format=%s"), "bad2\nbad\nfirst");
    await pi.prompt("/restart");
    assert.equal(pi.sh("git log --format=%s; git status --porcelain"), "first");
    assert.match(pi.sh("git stash list"), /^stash@\{0\}: WIP on main: \w+ bad$/);
    assert.deepEqual(pi.errors, []);
  });

  test("a submodule", async (t) => {
    const pi = await setUp(t);
    pi.sh(`git clone -q . ../other
      git -c protocol.file.allow=always submodule --quiet add ../other sub; git commit -qm sub
      cd sub; git config user.name a; git config user.email a@example.com`);
    const project = pi.cwd;
    pi.cwd = join(project, "sub");
    await pi.start();
    await redo(pi, BAD);
    assert.equal(pi.sh("git log -1 --format=%s; git status --short"), "first");
    pi.cwd = project;
  });

  test("work in another worktree is left alone", async (t) => {
    const pi = await setUp(t);
    pi.sh("git worktree add -q -b side ../wt");
    await pi.start();
    const { note, brief } = await redo(
      pi,
      `${BAD} cd ../wt; git switch -qc topic; git commit -q --allow-empty -m theirs; git tag theirs; git switch -q side`,
    );
    assert.equal(pi.sh("git log -1 --format=%s; git log -1 --format=%s topic"), "first\ntheirs");
    assert.equal(pi.sh("git tag"), "theirs");
    assert.match(brief, /Undo only what you did yourself/);
    assert.match(note, /Still different[\s\S]*refs\/heads\/topic/);
  });

  test("what someone does during the review isn't undone", async (t) => {
    const pi = await setUp(t);
    await pi.start();
    await redo(pi, BAD, () => ["git commit -q --allow-empty -m users"]);
    assert.equal(pi.sh("git log -1 --format=%s"), "users");
  });

  const lost: Record<string, string> = {
    "a deleted repository": "rm -rf .git",
    "a repository made anew": "rm -rf .git; git init -q -b main",
    "commits that were cleaned up":
      "git config user.name a; git commit -q --amend -m anew; git reflog expire --expire=now --all; git gc -q --prune=now",
  };
  for (const [name, turn] of Object.entries(lost)) {
    test(`${name} is said before going on`, async (t) => {
      const pi = await setUp(t);
      const head = pi.sh("git rev-parse HEAD");
      await pi.start();
      await redo(pi, `echo bad > app.txt; ${turn}`);
      assert.match(pi.dialogs[0]?.title ?? "", new RegExp(`can't be undone[\\s\\S]*${head}`));
      assert.equal(pi.read("app.txt"), "original");
      assert.ok(pi.requests.some(isRetry));
      assert.deepEqual(pi.errors, []);
    });
  }
});

describe("the user is quicker", () => {
  const USER =
    "echo mine > app.txt; git stash push -qm mine; echo u > u.txt; git add u.txt; git commit -qm users";
  const check = (pi: Pi) => {
    assert.match(pi.sh("git stash list"), /mine/);
    assert.equal(pi.sh("git log -1 --format=%s"), "users");
  };

  test("while another extension holds up the fork", async (t) => {
    const pi = await setUp(t);
    const other = join(pi.root, "other.ts");
    writeFileSync(
      other,
      `export default (pi) => pi.on("session_before_fork", async (event, ctx) => {
        await ctx.ui.select("Fork?", ["no"]);
        return { cancel: true };
      });`,
    );
    pi.answer = ({ title, options }) => {
      if (title === "Fork?") pi.sh(USER);
      return options[0];
    };
    await pi.start("-e", other);
    await redo(pi, BAD);
    check(pi);
    assert.match(pi.notices.join(), /The failed attempt stays undone, because something else/);
  });

  test("while files are being put back", async (t) => {
    const pi = await setUp(t);
    const done = join(pi.root, "done");
    // Does what the user would, right when the first file is written.
    pi.beforeGit(`case "$*" in *read-tree*--reset*) if [ ! -e ${done} ]; then
  touch ${done}
  (unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; PATH="\${PATH#*:}"; cd ${pi.cwd}; echo u > .gitignore; ${USER}) < /dev/null > /dev/null 2>&1
fi;; esac`);
    await pi.start();
    await redo(pi, BAD);
    check(pi);
    assert.ok(!pi.requests.some(isRetry));
  });
});
