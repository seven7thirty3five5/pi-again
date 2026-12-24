import assert from "node:assert/strict";
import { test } from "node:test";
import { isReadOnlyCommand } from "../src/readonly.ts";

const reads = [
  "ls -la",
  "git status && git log --oneline -5",
  "ps aux | grep node | head -3",
  "cat 'a file' 2>/dev/null",
  "find . -name '*.ts' -newer x",
  "git diff HEAD~1 -- src",
  "npm ls -g 2>&1 | grep foo || echo none",
  "rg -n 'foo$bar' src",
  "git stash list; git branch",
  "npm ls -g --depth=0",
  "pip list --outdated",
];

const others = [
  "rm x",
  "ls; rm x",
  "ls\nrm x",
  "ls # it's\nrm x",
  "ls & rm x",
  "ls |& tee x",
  "echo hi > x",
  "echo hi >> x",
  "echo $(rm x)",
  "echo `rm x`",
  'echo "$(rm x)"',
  "cat <(rm x)",
  "(rm x)",
  "{ rm x; }",
  "find . -delete",
  "find . -exec rm {} +",
  "find . -{delete,print}",
  "find . *",
  "find . \\-delete",
  "2>&1 rm x",
  "ls\n2>&1 rm x",
  "FOO=1 ls",
  "env rm x",
  "sed -i s/a/b/ x",
  "sort -o x y",
  "git branch new",
  "git branch -D old",
  "git tag v1",
  "git stash",
  "git reflog expire --all",
  "git diff --output=x",
  "git -c core.pager=x log",
  "git push",
  "rg --pre ./x foo",
  "curl https://example.com",
  "ls 'unclosed",
  "npm install",
  "printf -v 'a[$(rm x)]' y",
  "pip list --log x",
  "npm ls --logs-dir=x",
  "npm ls -logs-dir=x",
  "npm ls --userconfig=x",
  "pip list --cache-dir=x",
  "git cat-file --t HEAD:a",
  "echo x\v2>&1\f",
  "echo 1\u00a02>&1\u00a0",
  "if true; then rm x; fi",
];

for (const command of reads) {
  test(`reads: ${JSON.stringify(command)}`, () => assert.equal(isReadOnlyCommand(command), true));
}
for (const command of others) {
  test(`may write: ${JSON.stringify(command)}`, () =>
    assert.equal(isReadOnlyCommand(command), false));
}
