# pi-again

Two commands for the [Pi coding agent](https://pi.dev), for when a turn goes badly:

- `/redo` undoes the last turn and tries it again.
- `/restart` undoes the whole session and tries again from your first prompt.

You can add what went wrong, as in `/redo you edited the wrong config`.

## Install

```sh
pi install git:github.com/seven7thirty3five5/pi-again
```

It needs Git. The project doesn't have to be a Git repository.

## What happens

1. **Review.** Still in the failed session, the agent goes through everything it did since that
   prompt, works out what went wrong, and undoes what the extension can't.
2. **Your part.** If something is left that only you can undo, you get a list to tick off. If
   something can't be undone at all, you're told, and can stop there.
3. **Restore.** Your project's files, staging area, commits, branches, tags and stashes go back to
   how they were before that prompt.
4. **Fork.** A new session starts from just before the prompt. The failed session is kept.
5. **Retry.** Your prompt is sent again, with a note on what went wrong and what to avoid. The new
   attempt sees nothing else of the old one.

If you press Escape or choose Stop, you stay in the failed session. What the agent already undid
stays undone, and nothing else is put back.

## How well things are undone

Undoing means as if it never happened, so a commit is removed, not reverted. Where that isn't
possible, the next best thing is done, and the note at the start of the new session says which:

1. **Erased.** No trace is left.
2. **Reversed.** The result is right, but a trace remains, such as a revert commit on a branch
   others use.
3. **Manual.** Only you can do it, so it's on your list.
4. **Permanent.** Nobody can undo it, such as an email that was read.

A pushed commit can be erased with a force-push as long as nobody has pushed after it. If someone
has, as far as your last fetch shows, the agent is told to push a revert instead. A host such
as GitHub may still keep it for a while, for those who know its address.

## When it asks you

The agent undoes things without asking if that can be reversed in turn, which the extension decides
and not the agent:

- commands that only read
- replacing or deleting single files in the project, or ones it had changed elsewhere, since they're
  copied first, and the new session's note lists the copies

It asks about everything else, such as a force-push, an uninstall, stopping a process, or any
command it doesn't know.

## What to know

- **Your own edits.** Files that changed while the agent wasn't working, or during the review, are
  listed, and you choose whether to keep them. So are older files that the agent moved into the
  project from elsewhere on the same disk, since they may be the only copy. An edit you make while
  the failed turn runs can't be told apart from the agent's, unless the agent only read during it.
  The same goes for one by another session in the same folder.
- **Your own commits.** If branches or tags changed while the agent wasn't working, or a stash went
  away, none of them are put back automatically. The agent undoes its own, and asks you each time.
- **Other worktrees.** If the repository has any, only the branch you're on is put back
  automatically, along with branches and tags that were deleted. The agent undoes the rest.
- **Removed commits** can still be found with `git reflog` until Git cleans them up.
- **Not in the snapshot:** files Git ignores, `node_modules`, `.venv`, new repositories and those
  nested in the project, permissions of folders, and files over 10 MB, unless Git tracks them and
  they're under 100 MB together. The agent has to undo those itself. If its write or edit tool is
  about to change such a file, or one outside the project, the original is copied first, unless it's
  over 10 MB. If only a stash still has one, the stash is kept.
- **Turns from before you installed this** have no snapshot, so the agent undoes them by hand.
- **Big projects** have no snapshots, which means over 100,000 files or 2 GB. Neither does your home
  folder.
- **Branches you left with `/tree`** before your first prompt aren't undone by `/restart`. The note
  says so.
- `/redo` in some other extensions means "undo the undo". If you have one of those too, Pi numbers
  the commands, as in `/redo:1`.

## Getting the failed attempt's files back

They're kept in a private repository per project. Find yours from the project's top folder, and list
the failed attempts, newest first:

```sh
store=$(dirname "$(grep -lxF "$(pwd -P)" ~/.pi/agent/pi-again/repos/*/description)")
git --git-dir="$store" for-each-ref --sort=-committerdate \
  --format='%(committerdate:relative) %(refname)' 'refs/pi-again/**/failed-*'
```

Then see what one of them changed, and copy a file out of it:

```sh
git --git-dir="$store" diff --stat refs/pi-again/<id>/before <refname>
git --git-dir="$store" show <refname>:path/to/file > copy-of-file
```

## Where it keeps things

Everything is in `~/.pi/agent/pi-again/`: the snapshots, which hold a compressed copy of your
project's files, and the copies of single files, which can include secrets such as `.env`. Your own
repository isn't used for it. What is older than 30 days is deleted, or than a day if the project's
snapshots take up over 2 GB.

## Development

```sh
npm install --ignore-scripts
npm run check
npm test
```

The tests drive the real Pi with a scripted model. To try a change, run `pi -e ./src/index.ts`.

To release, raise the version in `package.json` and `package-lock.json` with
`npm version --no-git-tag-version <version>`, describe it in `CHANGELOG.md`, and push that. Then
publish a GitHub release with the tag `v<version>`, which runs the tests and publishes to npm.

## Thanks

Putting files back works the way [pi-rewind](https://github.com/arpagon/pi-rewind) does it. Use that
if you'd rather go back to any point by hand, without a new attempt.
