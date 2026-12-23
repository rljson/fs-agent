<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# A file saved at an awkward moment is not lost

## Motivation

- The agent keeps a folder the same on several machines. A person saves files
  in it whenever they like, also in the moments the agent itself is busy.
- At two such moments the agent misread a save. One of them lost data: the
  save reached no other machine, and the next version replaced it with no
  copy anywhere.
- The other one turned an ordinary edit into a conflict.

## Strategy

- Reproduce each moment on its own and count, before changing anything.
- Remove the cause instead of guarding the effect: record what the agent
  wrote, and start a history from what the folder held at the start.
- Write a test for each moment that decides the timing itself, so it does
  not depend on how fast the machine is.

## A save right after the agent wrote the file

- The agent writes a received file to a staging file, renames it into place
  and remembers its size and timestamp. The scanner uses them to tell the
  agent's own writes from a person's.
- It read both back under the final name, after the rename. A save that
  landed in between was therefore recorded as the agent's own write.
- With a save of the same size, 6 of 6 were lost. With another size the
  recorded values did not match, and all 6 arrived.

```mermaid
sequenceDiagram
  participant A as Agent
  participant F as File
  participant P as Person
  A->>F: rename version 2 into place
  P->>F: save version 3
  A->>F: read size and timestamp
  Note over A: version 3 is taken for its own write
```

- Both values now come from the staged file, before the rename. The
  timestamp a peer sent is set there too.
- A conflicted copy that a merge writes had the same gap, there for a save of
  any size. It uses the same function now.
- `atomicWriteStream` returns the two values as `WrittenFile` and takes the
  timestamp as an optional argument.

## A save while the folder waits for the network

- A folder with files and no history waits up to `joinWaitMs` for the head
  of the network. When none comes, it starts a history of its own.
- That history began with what the folder held at the end of the wait. A save
  during the wait was part of the first state.
- Two folders that started from the same files then had different first
  states and no common history. The save was a conflict with the version it
  had replaced.
- With stamps from the hub, the old version kept the name in 4 of 6 runs, and
  the save became a conflicted copy. Without stamps, 5 of 6 runs stayed
  apart.
- The first state is now what the folder held when the sync started. What
  was saved or deleted since is an edit on top of it.
- Deletions the watcher saw during the wait stay known. Otherwise the guard
  against mass deletions would hold them back.

## A test that counted one edit too many

- A mesh test copies twenty files and expects one edit. It failed on this
  code and on the code before it.
- A head that arrives after a write and before the watcher reports it finds
  no operation open. The receive then authors what is there, and the rest of
  the copy is a second edit.
- The hub of the meshes says its head every 150 ms, a real one every 30 s.
  This test uses the real interval now, and passed 14 times out of 14.

## Result

- `fs-agent-save-races.spec.ts` holds six tests for both moments.
- 876 scenarios at 100 % coverage.

## Dependency updates

- `typescript-eslint` 8.77, `eslint-plugin-jsdoc` 65.9 and `vite` 8.4.5, for
  development only.

## Open Points

- The second edit described above is still possible. Nothing is lost by it.
- An edit made during the wait, when a head does arrive, is still kept as a
  conflicted copy: the folder has no history that could order the two.
- A hub that gives no stamps never settles a real conflict.
- One history test, which waits out a file being written, fails now and then:
  1 of 60 runs before this change, 2 of 60 with it.
