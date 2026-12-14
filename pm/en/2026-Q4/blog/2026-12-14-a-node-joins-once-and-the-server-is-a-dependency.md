<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# A node joins once, and the server is a dependency

## Motivation

- A node without a head joins the first head it hears. A join takes as
  long as the folder is large, and a hub says its head again on every state
  beacon.
- Every head heard while the first join still ran started another join
  behind it. A join judges the folder as one that was away.
- So a file somebody saved right after the first join was put back to the
  network's version, and the save became a conflicted copy on every node.
  Saved between the scan and the write of such a join, it was replaced
  with no copy. The code was that way since 0.2.0.
- The entry of this package exports the client-server setup, which imports
  `@rljson/server`. `package.json` named the server for development only:
  an application got no server with this package, and loaded whatever
  version it named itself.

## Strategy

- Take the repeated join away instead of guarding each of its effects: one
  join at a time.
- Move the server to `dependencies`, at 0.6.0, and show with the existing
  tests that this package behaves on it as on 0.5.1.
- Upgrade the development dependencies in the same release.

## How the defect showed

- A mesh test saves a file on a node right after that node received its
  first file. It failed once while other test suites ran on the same
  machine.
- Repeated 30 times under that load, it stalled 5 times: 4 times with a
  conflicted copy nobody had caused, once with the save gone.
- Counting joins showed the cause: a second join in 5 of 8 rounds, on a
  node that had a head by then.

## What changed

- One join runs at a time. The newest head heard meanwhile waits and is
  received when the join has ended, like every later head. After a join
  that failed it is joined.
- `package.json` names `@rljson/server` 0.6.0 under `dependencies`.
  Before, it was 0.5.1 under `devDependencies`. An application that names a
  server of its own should name the same release, so its tree holds one.
- `index.jsonc` says the same: the server is used by the client-server
  setup, not only by the tests.
- The hub of `large-file.spec.ts` has a state beacon, as a real hub has.
  Windows refuses to replace a file somebody holds open, and the scanner
  holds a file while it hashes it: 0.8 s for 60 MB under load, longer than
  the rename tries again. The agent skips the file until it hears the head
  again, and this hub never said it again.
- `eslint` 10.17 and `eslint-plugin-jsdoc` 65.8 for development.

## Result

- A unit test says the head three times before the join has ended: one
  join, and the newest head is received after it. Before: three joins.
- A mesh test slows a node's join past four beacons and saves the file the
  moment it is there: the save is on both nodes, and no copy. Before: the
  network's version on both, the save a conflicted copy.
- The 30 rounds under load: 30 pass, with one join each.
- 868 scenarios at 100 % coverage. The meshes, the client-server tests and
  the examples run on server 0.6.0; the setup configures no sync group, so
  the new mode stays off.

## Dependency updates

- `@rljson/server` 0.5.1 → 0.6.0: sync groups, off unless
  `NodeConfig.syncGroups` is set. The gate of a port may now answer a
  verdict or a promise; that matters only for a transport of one's own,
  and this package has none.

## Open Points

- A timing test of `fs-agent-operation.spec.ts` failed three times while
  other test suites ran on the same machine, and never alone. Its cause is
  not known yet.
- A restart test of `fs-agent-ignored-paths.spec.ts` failed once in a full
  run and passed five times out of five alone. It starts no join.
- A sync started again on the same agent while its first join runs can
  lose the head that waited, until the hub's next beacon says it again.
- On Windows a head cannot replace a large file while the scanner of the
  same agent hashes it. The file waits for the next beacon.
