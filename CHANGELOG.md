# Changelog

## [0.1.0] - 2026-12-25

First release.

- `/redo` undoes the last turn and tries it again. `/restart` does the same for the whole session.
- Files, the staging area, commits, branches, tags and stashes go back to how they were, from a
  snapshot taken before each turn.
- The agent reviews what went wrong and undoes the rest. It asks before anything that may be final.
- What only you can undo becomes a list to tick off, and you're told what can't be undone at all.
- The new attempt starts in a fork, with a note on what to avoid. The failed session is kept.
