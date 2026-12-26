import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { backUp, listBackups, pruneBackups } from "../src/backups.ts";
import { findFile } from "../src/paths.ts";
import {
  apply,
  compare,
  covers,
  findLeftOut,
  load,
  openStore,
  prune,
  restoreIndex,
  type Snapshot,
  type Store,
  save,
  take,
} from "../src/snapshots.ts";

const root = mkdtempSync(join(tmpdir(), "pi-again-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

let count = 0;
async function setUp(git = true) {
  const base = join(root, String(count++));
  const cwd = join(base, "project");
  mkdirSync(cwd, { recursive: true });
  const sh = (command: string) =>
    execFileSync("sh", ["-c", command], { cwd, encoding: "utf8" }).trim();
  if (git) {
    sh("git init -q -b main && git config user.name t && git config user.email t@example.com");
  }
  const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
  const read = (path: string) => readFileSync(join(cwd, path), "utf8");
  const stateDir = join(base, "state");
  return { cwd, sh, write, read, stateDir, store: await openStore(cwd, stateDir) };
}

async function putBack(store: Store, before: Snapshot) {
  const now = await take(store, [before]);
  return apply(store, before, await compare(store, now, before), now);
}

for (const git of [true, false]) {
  test(`puts files back in ${git ? "a Git repository" : "a plain folder"}`, async () => {
    const { cwd, sh, write, read, store } = await setUp(git);
    write("edited", "old");
    write("deleted", "old");
    write("with space\nand newline", "old");
    write("folder-to-be", "file");
    mkdirSync(join(cwd, "file-to-be"));
    write("file-to-be/inside", "x");
    write("script", "#!/bin/sh");
    chmodSync(join(cwd, "script"), 0o755);
    symlinkSync("edited", join(cwd, "link"));
    if (git) sh("git add edited deleted && git commit -qm first");
    const before = await take(store);

    write("edited", "new");
    rmSync(join(cwd, "deleted"));
    rmSync(join(cwd, "with space\nand newline"));
    rmSync(join(cwd, "folder-to-be"));
    mkdirSync(join(cwd, "folder-to-be/deep"), { recursive: true });
    write("folder-to-be/deep/x", "x");
    rmSync(join(cwd, "file-to-be"), { recursive: true });
    write("file-to-be", "x");
    chmodSync(join(cwd, "script"), 0o644);
    rmSync(join(cwd, "link"));
    symlinkSync("deleted", join(cwd, "link"));
    write("created", "x");
    assert.deepEqual(await putBack(store, before), []);

    assert.equal(read("edited"), "old");
    assert.equal(read("deleted"), "old");
    assert.equal(read("with space\nand newline"), "old");
    assert.equal(read("folder-to-be"), "file");
    assert.equal(read("file-to-be/inside"), "x");
    assert.equal(statSync(join(cwd, "script")).mode & 0o111, 0o111);
    assert.equal(readlinkSync(join(cwd, "link")), "edited");
    assert.equal(existsSync(join(cwd, "created")), false);
  });
}

test("notices a change that keeps the size and is made at once", async () => {
  const { write, read, store } = await setUp();
  for (let i = 0; i < 5; i++) {
    write("a", `old${i}`);
    const before = await take(store);
    write("a", `new${i}`);
    await putBack(store, before);
    assert.equal(read("a"), `old${i}`);
  }
});

test("doesn't touch the project's repository", async () => {
  const { cwd, sh, write, store } = await setUp();
  write("a", "1");
  sh("git add a && git commit -qm first");
  write("a", "2");
  sh("git add a");
  write("a", "3");
  write("untracked", "x");
  const state = () => sh("git status --porcelain; git for-each-ref; find .git -type f | sort");
  const was = state();
  const snapshot = await take(store);
  await save(store, "id", "before", snapshot);
  assert.equal(state(), was);
  assert.equal(existsSync(join(cwd, ".git/index.lock")), false);
  assert.deepEqual(await load(store, "id", "before"), snapshot);
  assert.equal(await load(store, "id", "after"), undefined);
});

test("keeps exact bytes, whatever Git would convert", async () => {
  const { sh, write, read, store } = await setUp();
  sh("git config filter.strip.clean 'grep -v ^OUTPUT'");
  write(".gitattributes", "* text=auto\n*.nb filter=strip\n");
  write("a.nb", "code\nOUTPUT 42\n");
  write("run.bat", "a\r\nb\r\n");
  sh("git add . && git commit -qm first");
  const before = await take(store);
  write("a.nb", "x\n");
  write("run.bat", "x\n");
  await putBack(store, before);
  assert.equal(read("a.nb"), "code\nOUTPUT 42\n");
  assert.equal(read("run.bat"), "a\r\nb\r\n");
});

test("sees files Git was told to skip", async () => {
  const { sh, write, read, store } = await setUp();
  write("a", "shared");
  sh("git add a && git commit -qm first && git update-index --skip-worktree a");
  write("a", "local");
  const before = await take(store);
  write("a", "agent");
  await putBack(store, before);
  assert.equal(read("a"), "local");
  assert.match(sh("git ls-files -v"), /^S a$/m);
});

test("knows what it left out, and what existed under it", async () => {
  const { cwd, sh, write, store } = await setUp();
  write(".gitignore", ".env\ndist/\n");
  write(".env", "x");
  mkdirSync(join(cwd, "dist"));
  write("dist/a", "x");
  mkdirSync(join(cwd, "lib"));
  sh("git init -q lib && touch lib/f");
  write("big", "x".repeat(10 * 1024 * 1024 + 1));
  mkdirSync(join(cwd, "node_modules"));
  write("node_modules/a", "x");
  const before = await take(store);
  assert.deepEqual([...before.leftOut].toSorted(), [
    ".env",
    "big",
    "dist/",
    "lib/",
    "node_modules/",
  ]);
  assert.equal(findLeftOut(before.leftOut, "dist/b"), "dist/");
  assert.equal(findLeftOut(before.leftOut, "distant"), undefined);
});

test("still covers a file that became ignored or grew", async () => {
  const { write, read, store } = await setUp();
  write("notes", "old");
  write("db", "old");
  const before = await take(store);
  write(".gitignore", "notes\n");
  write("notes", "new");
  write("db", "x".repeat(10 * 1024 * 1024 + 1));
  const now = await take(store, [before]);
  await putBack(store, before);
  assert.equal(read("notes"), "old");
  assert.equal(read("db"), "old");
  await apply(store, now, await compare(store, before, now));
  assert.equal(read("notes"), "new");
  assert.equal(statSync(join(store.top, "db")).size, 10 * 1024 * 1024 + 1);
});

test("covers big files that Git tracks, unless they're too big together", async () => {
  const { cwd, sh, write, read, store } = await setUp();
  const big = "x".repeat(10 * 1024 * 1024 + 1);
  write("tracked", big);
  write("untracked", big);
  sh("git add tracked && git commit -qm first");
  const before = await take(store);
  assert.deepEqual([...before.leftOut], ["untracked"]);
  assert.equal(await covers(store, before, cwd, "tracked"), true);
  assert.equal(await covers(store, before, cwd, "untracked"), false);
  sh("git rm -q tracked && git commit -qm second");
  await putBack(store, before);
  assert.equal(read("tracked").length, big.length);

  write("huge", "x");
  sh("git add huge tracked");
  truncateSync(join(cwd, "huge"), 100 * 1024 * 1024);
  assert.deepEqual([...(await take(store)).leftOut].toSorted(), ["huge", "tracked", "untracked"]);
});

test("leaves big files out once they can't be stored", async () => {
  const { cwd, sh, write, read, store } = await setUp();
  write("a", "old");
  write("database", "x".repeat(11 * 1024 * 1024));
  sh("git add .");
  const before = await take(store);
  write("a", "new");
  // Git gives up if something writes to a file while it's stored.
  mkdirSync(join(cwd, "../bin"));
  const fail = '*--add*) cat > ../in; grep -q database ../in && exit 1; exec git "$@" < ../in';
  const script = `#!/bin/sh\nPATH="\${PATH#*:}"\ncase "$*" in ${fail};; esac\nexec git "$@"\n`;
  writeFileSync(join(cwd, "../bin/git"), script, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${join(cwd, "../bin")}:${PATH}`;
  try {
    const now = await take(store, [before]);
    assert.deepEqual([...now.leftOut], ["database"]);
    await apply(store, before, (await compare(store, now, before)).slice(0, 1));
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(read("a"), "old");
});

test("notices changes even if Git is set to trust its index", async () => {
  const { sh, write, read, store } = await setUp();
  sh(`git --git-dir=${store.gitDir} config core.ignoreStat true`);
  write("a", "old");
  const before = await take(store);
  write("a", "new");
  await putBack(store, before);
  assert.equal(read("a"), "old");
});

test("puts back names that differ only in case, also on macOS", async () => {
  const { cwd, sh, write, read, store } = await setUp();
  mkdirSync(join(cwd, "Src"));
  write("Src/a", "code");
  write("README", "tracked");
  write("Notes", "untracked");
  sh("git add README Src && git commit -qm first");
  const before = await take(store);
  sh("git mv README Readme && git mv Src tmp && git mv tmp src && mv Notes notes");
  await putBack(store, before);
  assert.equal(read("README"), "tracked");
  assert.equal(read("Src/a"), "code");
  assert.equal(read("Notes"), "untracked");
  const names = readdirSync(cwd).filter((name) => name !== ".git");
  assert.deepEqual(names.toSorted(), ["Notes", "README", "Src"]);
});

test("puts back a folder that was replaced by a link", async () => {
  const { cwd, sh, write, read, store } = await setUp();
  mkdirSync(join(cwd, "src"));
  write("src/a", "code");
  sh("git add . && git commit -qm first");
  const before = await take(store);
  sh("mv src lib && ln -s lib src");
  await take(store, [before]);
  await putBack(store, before);
  assert.equal(read("src/a"), "code");
  assert.deepEqual(readdirSync(cwd).toSorted(), [".git", "src"]);
});

test("puts permissions back", async () => {
  const { cwd, write, read, store } = await setUp();
  const files = { key: 0o600, fixed: 0o444, script: 0o700, plain: 0o644 };
  for (const [path, mode] of Object.entries(files)) {
    write(path, "x");
    chmodSync(join(cwd, path), mode);
  }
  const before = await take(store);
  await save(store, "id", "before", before);
  assert.deepEqual((await load(store, "id", "before"))?.modes, before.modes);
  // A file that vanished while a snapshot was taken.
  before.modes.vanished = 0o600;
  const { ino } = statSync(join(cwd, "plain"));
  const changes = [
    (path: string) => chmodSync(join(cwd, path), 0o640),
    (path: string) => {
      if (path === "plain") assert.equal(statSync(join(cwd, path)).ino, ino, "wasn't rewritten");
      rmSync(join(cwd, path));
      write(path, "y");
    },
  ];
  for (const change of changes) {
    for (const path of Object.keys(files)) change(path);
    await putBack(store, before);
    for (const [path, mode] of Object.entries(files)) {
      assert.equal(statSync(join(cwd, path)).mode & 0o777, mode, path);
      assert.equal(read(path), "x");
    }
  }
});

test("a folder it can't read counts as left out", { skip: process.getuid?.() === 0 }, async () => {
  const { cwd, write, store } = await setUp();
  mkdirSync(join(cwd, "db"));
  write("db/table", "x");
  write("locked", "x");
  chmodSync(join(cwd, "db"), 0);
  chmodSync(join(cwd, "locked"), 0);
  const before = await take(store);
  chmodSync(join(cwd, "db"), 0o755);
  assert.equal(findLeftOut(before.leftOut, "db/table"), "db/");
  assert.equal(findLeftOut(before.leftOut, "locked"), "locked");
});

test("leaves new files it can't delete", { skip: process.getuid?.() === 0 }, async () => {
  const { cwd, write, read, store } = await setUp();
  write("a", "old");
  const before = await take(store);
  write("a", "new");
  mkdirSync(join(cwd, "out"));
  write("out/b", "x");
  chmodSync(join(cwd, "out"), 0o555);
  const changes = await compare(store, await take(store, [before]), before);
  assert.deepEqual(await apply(store, before, changes), ["out/b"]);
  chmodSync(join(cwd, "out"), 0o755);
  assert.equal(read("a"), "old");
});

test("a new file beside ignored ones isn't taken for an older one", async () => {
  const { cwd, write, store } = await setUp();
  write(".gitignore", "*.log\n");
  mkdirSync(join(cwd, "logs"));
  write("logs/a.log", "x");
  const before = await take(store);
  assert.equal(findLeftOut(before.leftOut, "logs/new"), undefined);
  assert.equal(findLeftOut(before.leftOut, "logs/a.log"), "logs/a.log");
});

test("copies files that are written at the same time", async () => {
  const { cwd, write, stateDir } = await setUp();
  const names = ["a", "b", "c", "d"];
  for (const name of names) write(name, name);
  await Promise.all([...names, "a"].map((name) => backUp(stateDir, "id", join(cwd, name))));
  const backups = await listBackups(stateDir, "id");
  assert.deepEqual(
    backups.map(({ copy }) => readFileSync(copy ?? "", "utf8")),
    names,
  );
});

test("finds the file that Pi's tools mean", async () => {
  const { cwd, write } = await setUp();
  write("it\u2019s", "x");
  const find = (tool: string, path: string) => findFile(tool, { path }, cwd);
  assert.equal(find("edit", "it's"), join(cwd, "it\u2019s"));
  assert.equal(find("write", "it's"), join(cwd, "it's"));
  assert.equal(find("write", "@a"), join(cwd, "@a"));
  assert.equal(find("write", "file:///tmp/a%20b"), "/tmp/a b");
  assert.equal(find("write", "~/a"), join(homedir(), "a"));
  assert.equal(find("write", "file://%"), undefined);
});

test("doesn't destroy what no snapshot holds to make room", async () => {
  const { cwd, write, read, store } = await setUp();
  write("a", "file");
  const before = await take(store);
  rmSync(join(cwd, "a"));
  mkdirSync(join(cwd, "a"));
  write("a/.gitignore", "secret\n");
  write("a/secret", "x");
  assert.deepEqual(await putBack(store, before), ["a"]);
  assert.equal(read("a/secret"), "x");
});

test("keeps the folder that Pi is in", async () => {
  const { store, cwd, sh } = await setUp();
  sh("mkdir -p in/side other");
  const before = await take(store);
  sh("echo x > in/side/new; echo x > other/new");
  const old = process.cwd();
  process.chdir(join(cwd, "in/side"));
  try {
    await putBack(store, before);
  } finally {
    process.chdir(old);
  }
  assert.deepEqual(readdirSync(join(cwd, "in/side")), []);
  assert.ok(!existsSync(join(cwd, "other")));
});

test("leaves what changed since it last looked", async () => {
  const { store, write, read, sh } = await setUp();
  for (const name of ["edited", "deleted", "same"]) write(name, "old");
  const before = await take(store);
  for (const name of ["edited", "same", "new", "replaced"]) write(name, "agent");
  sh("rm deleted");
  const now = await take(store, [before]);
  const changes = await compare(store, now, before);
  for (const name of ["edited", "deleted", "replaced"]) write(name, "user");
  const skipped = await apply(store, before, changes, now);
  assert.deepEqual(skipped.toSorted(), ["deleted", "edited", "replaced"]);
  for (const name of ["edited", "deleted", "replaced"]) assert.equal(read(name), "user");
  assert.equal(read("same"), "old");
  assert.throws(() => read("new"));
  // The last snapshot may also be another one, such as another session's.
  await take(store);
  assert.equal((await apply(store, before, changes, now)).length, 5);
  // Without that look, it goes over files that an earlier try left incomplete.
  await apply(store, before, changes);
  assert.equal(read("edited"), "old");
});

test("puts the staging area back, with its conflicts and flags", async () => {
  const { sh, write, store } = await setUp();
  write("a", "1\n");
  write("flagged", "1\n");
  sh("git add . && git commit -qm first && git update-index --skip-worktree flagged");
  sh("git checkout -qb other && echo 2 > a && git commit -qam 2");
  sh("git checkout -q main && echo 3 > a && git commit -qam 3");
  sh("git merge other >/dev/null || true");
  const status = sh("git status --porcelain");
  assert.match(status, /^UU a/);
  const before = await take(store);
  write("a", "wrong\n");
  sh("git add a");
  await putBack(store, before);
  assert.equal(await restoreIndex(store, before), true);
  assert.equal(sh("git status --porcelain"), status);
  assert.match(sh("git ls-files -v"), /^S flagged$/m);
});

test("knows which files it covers", async () => {
  const { cwd, sh, write, store } = await setUp();
  write(".gitignore", ".env\n");
  write(".env", "x");
  mkdirSync(join(cwd, "sub"));
  symlinkSync(root, join(cwd, "out"));
  mkdirSync(join(cwd, "lib"));
  sh("git init -q lib && git add .gitignore && git commit -qm first");
  const before = await take(store);
  assert.equal(await covers(store, before, cwd, "a"), true);
  assert.equal(await covers(store, before, join(cwd, "sub"), "../new/a"), true);
  for (const path of [".env", ".git/config", "../a", "out/a", "lib/f", "node_modules/a"]) {
    assert.equal(await covers(store, before, cwd, path), false, path);
  }
  write(".gitignore", "");
  assert.equal(await covers(store, before, cwd, ".env"), false, "no longer ignored");
});

test("works before the first commit, and from a subfolder", async () => {
  const { cwd, write, read, stateDir } = await setUp();
  mkdirSync(join(cwd, "sub"));
  write("a", "1");
  const store = await openStore(join(cwd, "sub"), stateDir);
  const before = await take(store);
  assert.equal(before.git?.head, undefined);
  write("a", "2");
  await putBack(store, before);
  assert.equal(read("a"), "1");
});

test("refuses the home folder and what's above it", async () => {
  await assert.rejects(openStore(homedir(), join(root, "state")), /home folders/);
  await assert.rejects(openStore("/", join(root, "state")), /home folders/);
});

const later = (days: number) => Date.now() + days * 24 * 60 * 60 * 1000;

test("deletes snapshots after a day if they take up too much", async () => {
  const { write, store, stateDir } = await setUp();
  write("a", "x");
  await save(store, "id", "before", await take(store));
  await prune(stateDir, later(2));
  assert.ok(await load(store, "id", "before"));
  const filler = join(store.gitDir, "objects/pack/filler");
  writeFileSync(filler, "");
  truncateSync(filler, 2 * 1024 ** 3 + 1024);
  await prune(stateDir);
  assert.ok(await load(store, "id", "before"));
  await prune(stateDir, later(2));
  assert.equal(await load(store, "id", "before"), undefined);
});

test("deletes snapshots and copies after 30 days", async () => {
  const { cwd, write, store, stateDir } = await setUp();
  write("a", "x");
  await save(store, "id", "before", await take(store));
  await backUp(stateDir, "id", join(cwd, "a"));
  await prune(stateDir, later(29));
  await pruneBackups(stateDir, later(29));
  assert.ok(await load(store, "id", "before"));
  assert.equal((await listBackups(stateDir, "id")).length, 1);

  const soon = later(31) / 1000;
  utimesSync(store.gitDir, soon, soon);
  await prune(stateDir, later(31));
  assert.equal(await load(store, "id", "before"), undefined, "used since, so only emptied");
  assert.equal(existsSync(join(store.gitDir, "index")), false);
  await prune(stateDir, later(62));
  await pruneBackups(stateDir, later(31));
  assert.deepEqual(readdirSync(join(stateDir, "repos")), []);
  assert.deepEqual(await listBackups(stateDir, "id"), []);

  const again = await openStore(cwd, stateDir);
  utimesSync(again.gitDir, 0, 0);
  await openStore(cwd, stateDir);
  await prune(stateDir);
  assert.equal(existsSync(again.gitDir), true, "in use again after a long time");
});
