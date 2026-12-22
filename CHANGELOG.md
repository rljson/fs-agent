# Changelog

## [Unreleased] — a file saved at an awkward moment is not lost

- **A file saved right after the agent wrote it is an edit again.** The agent
  read size and timestamp of a file back after it had renamed it into place.
  A save that landed in between was recorded as the agent's own write: it was
  never sent, and the next head replaced it with no copy anywhere. Measured
  with a save of the same size: 6 of 6 lost. In the code since 0.2.0. Both
  values are now taken from the staged file, before the rename. A conflicted
  copy a merge writes is recorded the same way.
- **A file saved while a folder waits for the network's head is an edit.**
  When no head came, everything the folder held at the end of the wait became
  its first state. Two folders that started from the same files then shared no
  history, and the save was a conflict with the version it had replaced: with
  stamps from the hub the old version could keep the name, without stamps the
  two stayed apart. The state the sync started with is the first state now,
  and what was saved or deleted since is an edit of it.
- `atomicWriteStream` returns what it wrote (`WrittenFile`: size and
  timestamp) and takes the timestamp the file is to get.
- The mesh test that counts a copied folder as one edit runs on a hub that
  is as quiet as a real one. **Still open:** a head that arrives after a write
  and before the watcher reports it finds no operation open, so the work goes
  out as two edits. Nothing is lost by it.
- `typescript-eslint` 8.77, `eslint-plugin-jsdoc` 65.9 and `vite` 8.4.5 for
  development.

## [0.3.1] — a node joins once; `@rljson/server` 0.6.0, named as a dependency

- **A node joins once.** A node without a head joins the first head it
  hears. Every head it heard while that join still ran started another join
  behind it — and a hub says its head again on every state beacon. A join
  judges the folder as one that was away: a file somebody saved right after
  the first join was put back to the network's version, and the save was
  kept as `… (conflicted copy <time> local)` on every node. Saved between
  the scan and the write of such a join, it was replaced with no copy. In
  the code since 0.2.0. Now one join runs at a time, and the newest head
  heard meanwhile is received when it has ended, like every later head — or
  joined, when the join failed.
- **`@rljson/server` is a dependency now**, at 0.6.0. The client-server
  setup this package exports imports it, but it stood under
  `devDependencies`: an application got a server only if it named one itself,
  in whatever version it named.
- The meshes, the client-server tests and the examples run on 0.6.0. It adds
  a sync group mode that is off unless a node is configured for it. Every
  scenario passes unchanged on it.
- **The hub of the large-file tests has a state beacon**, as a real hub
  has. Windows refuses to replace a file somebody holds open, and the
  agent's own scanner holds a file while it hashes it: 60 MB took 0.8 s on a
  machine that ran other suites at once, longer than the rename tries again.
  The agent then skips the file and writes it when it hears the head again.
  The hub of these tests never said it again, so the nodes stayed apart and
  the test ran into its timeout. Their poll reads a file once per version
  now, not five times a second.
- The history test that writes a growing file awaits the writes it started.
  One still under way ended after the folder was removed, and that stopped
  two releases at the upload.

## [0.3.0] — one operation, one edit; a limit on what an edit adds; back to the head

- **`operationQuietMs`** (off by default): local changes that follow each
  other closer than the window are one operation and go out as one edit,
  once the folder was quiet that long. While an operation is open no head is
  applied; the newest one heard is received right after, so the work is
  still authored first. A file still being written keeps it open;
  `operationMaxMs` (default `OPERATION_MAX_MS`, 30 minutes) ends it all the
  same, with an `operation/cut` signal. `operationOpen` says whether one is
  open.
- **`growthLimit`** (off by default): an edit that adds more new content —
  what the own head holds nowhere — than the limit is not authored. Nothing
  is stored, appended or announced; `growth/refused` (required) says so once
  and `growthRefusal` names it until the folder adds no more than the limit.
  A move, a rename or a copy inside the folder adds nothing; the first state
  of a folder counts like any edit. Heads from others are still received.
  `growthOf` and `planAuthoring` decide it without a filesystem.
- **`rollBackToHead()`** puts the folder back to the own head and authors
  nothing: every new or changed path moves into
  `.fsagent-recovered/rollback <time>/` under its path, the head's versions
  are written back. A path that cannot be moved stays and is not
  overwritten. `growth/rolledBack` says where each path went.
- **`restoreRevision` rejects with `GrowthRefusedError`** while local work is
  refused for its size: it could not record that work first, and its prune
  would delete files no other node has.
- `conflict-sync.spec.ts` waits for B's head as well as its file: B writes
  the file before it records the head, and under load the test read the
  head in between.

## [0.2.13] — the all-gone floor judges a folder emptied, not one that shrinks

- **More than `ALL_GONE_MIN_FILES` (10) files must disappear at once, and that
  many or fewer remain.** Before, one file of a folder of eleven deleted was
  refused — by the sender unwatched, by every receiver even watched — and
  every receiver kept it and authored it again.
- `large-file.spec.ts` gives every step of its 60 MB file 120 s: on a machine
  that ran other suites at once a scan ran past its 15 s, and the test,
  where nobody says a head again, waited for two versions that never met.
  Main showed the same: two failures in five runs.

## [0.2.12] — on the newest `@rljson` packages

### Built on the newest `@rljson` packages

- `@rljson/db`, `@rljson/io` and `@rljson/rljson` are the newest
  releases, all on `@rljson/rljson` 0.0.92, so an application that uses
  this package gets one copy of each.
- `pnpm run lint` type-checks first (`tsc --noEmit`): a type error fails
  the lint, and with it the commit check.

### The rljson DNA 0.4.0: docs language first

- `@rljson/dna-rljson` 0.4.0, on dna-gg 2.0: the guides and templates of the
  DNA live in `doc/en/`, `doc/de/` and `doc/fa/`. New are the architecture
  guide and the `/gg-review-architecture` skill.
- The own documentation follows: `doc/<file>` to `doc/en/<file>`, the blog
  posts to `pm/<lang>/2026-Q4/blog/`. The links point to the new places.

## [0.2.8]

### Windows

- **A file deleted while the scanner opens it is gone, not locked.** Windows
  refuses an open with EPERM in the moment between a delete marking a file
  and its name going. The scanner took that for a lock and kept the file's
  last version: the deletion was never authored, and the next apply wrote
  the file back (field defect F6). It now opens a refused file again after
  10, 20 and 40 ms; a deleted one is gone by then.
- `FsBlobAdapter.fileToBlob` names a file by its last path segment on either
  separator. On Windows the name was the whole absolute path, and
  `blobsToFiles` wrote to `<targetDir>/C:\…\file`.
- A write that renames over a file Windows reports as held (EPERM, EBUSY,
  EACCES) tries again for about half a second before the lock reaches the
  caller. Two writes racing on one path failed with EPERM instead of one of
  them winning.
- A name Windows refuses — over 255 characters, `?`, `*`, `:` — is an
  impossible path: the restore skips it, names it and applies the rest of
  the tree. Windows reports such a name as ENOENT, which failed the restore
  as if a file were missing.
- The test suite passes on Windows. F6 seeds a folder with more than
  `ALL_GONE_MIN_FILES` files: with one seed file, the churn's deletions left
  what an emptied folder looks like, and the guards kept the churn files.
  The folder rename of F1/D5 waits out the watcher's reader, as a user
  retries, and the 50 rapid changes wait for every file, not for a sentinel.

### Development

- The dev dependencies are at their newest. `@tssuite/helix-js` 0.7.0 runs
  the DNA test as WebAssembly with exception references, which Node 24
  lacks: running the tests needs Node 26 or newer. Using the package still
  needs Node 22.

## [0.2.7]

### Large files

- **A 60 MB file over real Socket.IO with a 50 MB message cap** is added,
  changed, kept as a conflicted copy and deleted
  (`test/client-server/large-file.spec.ts`). A 1 KB change in its middle moves
  3.1 MB through the hub instead of 126 MB.
- **A conflicted copy is written as a stream,** block by block, instead of
  reading the whole blob into memory first.
- **The persisted scan cache carries version 2,** and a cache of any other
  version is discarded: the first scan reads and stores every file again. A
  cached blobId is only worth reusing while the blob store still holds that
  blob, and a store that keeps blobs as blocks in a new layout does not hold
  the old ones.
- **A safety rescan does not start while one is running.** The timer fires
  every five seconds whatever a scan costs; during a 400 MB copy seven ticks
  joined one scan and each reported the same drift — seven log lines and
  seven notifications for one change.
- **A file the scanner cannot open keeps its last version** instead of failing
  the whole scan: locked by a program copying it (`EBUSY`), or not readable
  (`EPERM`, `EACCES`). Every other change of the folder goes on; the file is
  read again by the next scan and reported once, not on every scan. A scan
  without a watcher still fails for it, since nothing would come back for it.

### CLAUDE.md keeps this repo's own rules

- The rules every rljson repo shares (coverage, pinning, docs, releases,
  reviews) come with the rljson DNA: `doc/guides/rljson-guide.md` and
  `doc/guides/for-ai/rljson-review-guide.md`. `CLAUDE.md` no longer repeats
  them and no longer describes the old `gg one` workflow.

## [0.2.4]

### Developed in gg tickets

- **Developed in gg tickets.** The rljson DNA (`@rljson/dna-rljson`) is raised to gg's current workflow: the `/gg-*` skills, the development guide and the quick check.
- **Pull requests are checked by the quick check** (`gg one did commit`: every commit went through gg's local lint, tests and coverage). `Build and Test` runs on `main` after the merge.
- **No `pnpm.overrides` in `package.json`.** The 7 `@rljson` pins are gone: pnpm 10 ignores the overrides gg writes to link a ticket's sibling checkouts while `package.json` has any.
- **Dependencies raised to their newest versions** (TypeScript 6 among them).

## [0.2.3]

### What a node ignores, it carries

**What was wrong, and how it looked.** Every node has its own ignore list, and
a tree does not say which list made it. A node authored its edits from its scan
alone, so every edit left out the paths it ignored — and a path an edit leaves
out is a deletion. With one pattern added on one node of three:

- that node authored nothing ever again. A removal waits until the scan agrees
  the file is gone, and a scan that ignores the file never does;
- incoming trees were written into the paths it ignored, over its own copies;
- a node whose head did not name the files yet deleted them on every node with
  its next edit, and a merge on such a node did the same.

**What now works.** A node never touches a path it ignores:

- its edits and merges carry what its head holds there — other nodes'
  versions, unchanged — so nothing it ignores is deleted anywhere and no other
  node's version is taken back;
- an apply, a merge or a restore neither writes nor deletes there, and the
  mass-delete guard counts only what the folder holds;
- an entry it ignores is never removed to make room for a peer's file or folder
  of the same name: the path is reported as unwritable instead.

Adding a pattern means the files stay where they are, on every machine, and stop
syncing from this one. **Removing one** makes the node join those paths as a
joining folder does: what it never received arrives, a version of its own that
differs is kept as a conflicted copy (`join/conflicted`), and one the network
deleted goes to `.fsagent-recovered/`. Until a file has arrived — the node
started offline, say — it is carried and never announced as deleted. For that,
`.fsagent-state.json` now records the ignore list the folder is in step with.

Nodes whose lists agree carry nothing: every tree is the scan's own, as before.

**Also.** A stopped receive side hears nothing any more. A connector keeps its
callbacks past `tearDown`, so an agent stopped and replaced in the same process
went on applying every head it heard, beside its successor.

**For a host.** `IgnoreMatcher.excludes(path, isDirectory)` and
`FsScanner.excludes` say whether a scan leaves a path out — the path, or a
directory above it — and `FsScanner.ignore` is the list a scanner applies.
`FsScanner.ignores` takes `isDirectory`. The README's pattern examples are
corrected: a trailing or leading `/` does not anchor (`build/` is every folder
named `build`), an `!` line cannot rescue a file inside an ignored folder, and a
plain name is case-sensitive.

## [0.2.2]

### A refusal holds its files until they are back

**What was wrong, and how it looked.** Files that disappear while the agent is
down, beyond the floors, are refused: nothing is recorded, every other node
keeps them. But when they come back one at a time — a backup copied in, a drive
that reconnects — the disappearance shrinks, and at a hundred files (or 30 %)
the floors no longer applied. The files still to come were then recorded as
deleted, and every node deleted them while the copy was still running. A copy
that stopped half-way left them deleted everywhere. Measured: 300 files gone,
210 copied back, and both peers fell to 210.

**What now works.** The files a refusal held back stay held while any of them
is still gone, however few are left. A held file is let go once it is back,
once the head no longer has it, or once the watcher sees it deleted after it
came back. Nothing changes for a node that has refused nothing. The hold lives
in memory: after a restart the floors judge what is gone afresh, as before.

## [0.2.1]

### For a host: the history, and going back

**What a host can do now.** It can show where a folder stands, list how it
got there, and put it back to any earlier revision. Everything is read from the
edit chain, the order every node agrees on.

- `agent.headInfo()` — the entry the folder stands on: what it changed and
  removed, when its author made it, and the stamp the hub gave it.
- `agent.history({ from, cursor, limit })` — the folder's history, newest
  first, a page at a time. It lists every edit and every merge (with both
  parents), whichever machine made it, and names the entries this node cannot
  read (`missing`).
- `agent.relationTo(head)` — `same`, `behind`, `ahead`, `fork` or
  `incomplete`, against the hub's head or a peer's.
- `agent.restoreRevision(head)` — makes the folder **exactly** that revision
  and records the result as a new edit, which every node follows.
  - Work not yet recorded is recorded first, and a file still being written is
    waited out: `busy` when it is still being written after ten passes.
  - `unknown` for an entry this node cannot read.
  - Rejects with a `MassDeleteRefusedError` when the revision would delete a
    large part of the folder.
  - In all three cases nothing is changed.
- `readFsHistory(db, treeKey, options)` — the same pages, read from a store
  that another process owns, for a host whose agent runs in a child process.
  It writes nothing. `readFsStamps` and `walkFsHistory` are the parts it is
  made of.
- Newly exported: `Relation`, `ReceiveOutcome`, `atomicWriteFileSync`, and the
  restore errors (`RestoreIncompleteError`, `MassDeleteRefusedError`,
  `PartialRestoreError`, `BlobUnavailableError`, `UnwritablePathError`,
  `DiskFullError`).

**Why.** A host could only show `<treeKey>InsertHistory`, the trees a node
stored itself. A node that took its state from a peer stored none, so after a
pull the newest row was not the state the folder was in. And the only way back
was `loadFromDb(ref)`, which adds and overwrites: files made after the revision
stayed, the folder ended up in a state no revision ever had, and no other node
followed.

### Signals a host can key and explain

- Every signal has an `id`: a hash of what it says, unique within the log, and
  the same on every read. A log written before ids existed is given the same
  ids each time it is read.
- `join/recovered` and `join/conflicted` say where each moved file went
  (`copies`, original → copy). A file the join could not move has no entry.
- A merge's conflicts name the merge (`head`), which `history()` lists.
- A deletion against an edit (the edit is kept) is now `decidedBy: 'chain'`.
  It said `'stamp'`, although no stamp decides it: the edit always wins.
- The signal log and the state file are written through a staging file and a
  rename. Before, a crash between the truncate and the write left an empty
  file. The next start could not read it, so the whole signal history was
  dropped, and a node with an empty state file joined like a stranger.

### Fixed: `restore({ cleanTarget: true })`

- **It pruned files the sync never sees.** That included the agent's own state
  and signal log, `.sync-errors.log`, the copies in `.fsagent-recovered/` that
  a person had been pointed to, and everything on the host's ignore list.
  Those are in no tree, so a tree that lacks them says nothing about them. The
  prune now touches content only, and the mass-delete guard counts content
  only.
- **The mass-delete guard judged after the restore had written.** A refused
  restore had already overwritten what the tree holds, and the watcher then
  recorded that half-restored state as an edit. The guard now judges before
  anything is written, so a refusal leaves the folder as it was.

The sync's own apply never used `cleanTarget` and is unaffected.

### Tooling

gg's publish raised the toolchain to the versions the other rljson packages
already run: TypeScript 6, vitest 5, vite 8 and eslint 10. It also writes
`src/fs_agent_version.ts`, which `test/fs_agent_version.test.ts` keeps in step
with `package.json`; vitest now runs `*.test.ts` as well as `*.spec.ts`, so that
file is covered like any other.

### Releases go through gg

**What changed for contributors.** The CI no longer publishes:
`.github/workflows/publish.yml` is disabled, and a release happens only when
the owner runs `gg one do publish`, which merges first and uploads only what
`main` holds (`--merge-only` merges without a release). CLAUDE.md describes
the whole workflow through gg — `gg one do create ticket`, `gg one do
commit`, `gg one do push`, `gg one do publish`. The scripts gg replaces —
`create-branch.js`, `push-branch.js`, `wait-for-pr.js`, `publish-to-npm.js`,
`add-version-tag.js` — are removed.

**The rljson DNA.** fs-agent carries it now, like server, io, db and network:
the skills in `.claude/skills`, the guides under `doc/guides`, and the Quick
Check workflow, which fails a push whose state was not committed through gg
(`gg one did commit`). `test/dna/dna.spec.ts` keeps the generated files as the
DNA ships them.

**What was wrong.** The section that collected every release up to 0.0.80
was still headed `## [Unreleased]`, although everything in it shipped long
ago, and this entry adds a real `## [Unreleased]` above it. It is headed by
the releases it describes now.

## [0.2.0]

**No compatibility with 0.1.x.** A machine on 0.2.0 and one on an older release
cannot sync: upgrade a domain together, while it is in sync, and configure its
hubs to stamp (`@rljson/server` `stamp: { domain, hub }`).

### Removed

Every mechanism that existed to tolerate, migrate from or diagnose 0.1.x, with
its tests:

- bucket sync and the manifest (`fs-bucket-sync.ts`, `fs-manifest.ts`);
- the tombstone log, the per-path edit times and the stated-removal gate
  (`planRemovals`, `RemovalPlan`, `RemovalQuestion`);
- the anti-entropy module (`FsAntiEntropy`, `antiEntropyDecision`,
  `DEFAULT_ANTI_ENTROPY` and its types) and the `antiEntropy` option;
- the old conflict resolver (`FsConflictResolver`, `threeWayMerge`,
  `compareTips`, `decideWinner`, `findCommonAncestor`, `conflictCopyName`,
  `formatConflictTimestamp`, `fsTreeToContentMap` and its types) and the
  `resolveConflicts` option — the merge always runs;
- the `~H~` prefix and bare tree refs on the wire; `onConflict`,
  `refusedDeletions` and `.fsagent-conflicts.json`; the `causalOrdering`
  warning;
- `FsEditChain.classify`, `head`, `ready`, `refreshHead`, `entryForTreeRef`,
  `oldestEntryForTreeRef`, the `timeId` of `collectRemovals`, and the default of
  `FsAppendOptions.previous`, which is now required;
- the `conflict/merged`, `conflict/overwritten` and `config/degraded` signals,
  and `'clock'`, `'claim'` and `'hash'` in `FsSignalDecidedBy`;
- `differingPaths` in `AntiEntropyStatus`;
- the `storageOptions` and `restoreOptions` agent options, the
  `syncCallback`, `processRefRetries`, `processRefRetryDelayMs` and
  `recoveryRetries` timeouts, and `FsScanOptions.settleMinBytes` — none of them
  was read by anything.

### The protocol

- **The chain is the only order.** A node authors an entry per change and
  announces its head; a receiver relates the head to its own: `behind` →
  apply and adopt, `ahead` → announce, `fork` → merge, `incomplete` → nothing,
  said. A deletion is applied because the head that lacks the file descends from
  this node's own; local work is authored before any head is judged.
- **The conflict table** (`merge3`): one side's change wins; different paths
  and the same change merge; two versions of one file are both kept and the one
  that reached the fleet later keeps the name; an edit beats a concurrent
  deletion; a directory and a file at one path are both kept, the directory
  keeps it (`collision/type`, required).
- **The stamp.** The hub stamps what it relays; a version's stamp is the stamp
  of the announcement that first carried it to the fleet, derived by every
  machine from what it receives and kept in `${treeKey}EditStamps`. No machine's
  clock is compared to another's.
- **Guards at both ends.** A sender does not record a mass disappearance its
  watcher did not see. A receiver keeps what an apply would lose, adopts the
  head anyway, and records the kept files again — which refills a machine that
  lost its folder.
- **Healing** is the hub saying its head again on the beacon and the bootstrap.

### Fixed on the way

- Authoring read the watcher's last pass, which can run while an apply is still
  writing, and announced the version before the write as a local edit — a
  revert, on every machine. After a receive or a join, authoring now scans
  afresh under the lock; otherwise it reads the watcher's last pass, which
  then began after every write of the agent's own. Scanning afresh on every
  change was measured to hash a copy that stalls past the settle window
  truncated two to five times as often, so it is not done.
- A partial apply — a locked file, an unreachable blob — made the node claim
  the files that had landed. What landed is recorded, not claimed, and
  recognised by the retry.
- A receiver could author the version of a file before the one it had just
  applied — reverting the writer's own copy — when the apply landed in the
  second half of the millisecond the next scan started in (Node rounds an mtime
  to the nearest millisecond). The scanner now takes what the agent wrote whole
  as written (`FsScanner.noteWrite`).
- An apply had no time bound; one waiting on a blob nobody served would have
  kept the node from recording its own work.
- A stamp walk that met a row it could not read yet never resumed.
- A node whose head never reached the hub deferred the same merge for ever; it
  now announces its head again, backing off.
- On Linux the agent died when a nested folder was deleted while its watcher
  walked it: Node's recursive watcher emits ENOENT, and the watcher had an
  error listener on Windows only. Every platform has one now; a vanished
  directory is ignored and the safety rescan picks up what was missed.
- A refused deletion's signal says why. A sender that would not record a
  folder emptying unseen and a receiver that kept files while applying the
  rest raised the same text, and the receiver's claimed nothing was deleted.

## [0.1.1]

> **Never published.** The signal channel below ships in 0.2.0, which then
> removed `onConflict`, `refusedDeletions` and the conflict log after all, and
> changed the signal kinds — see [0.2.0]. Kept as the record of the step.

### One channel for everything that happened to the folder

The agent knew more than it said. A same-file merge reported itself through
`onConflict` and a refused deletion through `refusedDeletions`; everything else
that touched a user's folder went to `console.warn` and nowhere a program can
read — a bucket round settling two edits, a joining machine moving files into
`.fsagent-recovered/`, a path the filesystem rejected, a configuration keeping
less than it could. A host cannot grep a log on a machine it is not running on.

`agent.signals`, `agent.signalsNeedingAction`, `agent.signalTotals`,
`agent.onSignal(cb)` and the `onSignal` option now carry all of it through one
type. Each signal says what happened, to which paths, **how it was decided**, and
whether a person still has to act.

- **`action`** is the field to build on. `review` means the agent dealt with it
  and somebody may want to know; `required` means nothing here will ever resolve
  it. Only two of the nine kinds earn `required` — a refused deletion and a path
  this filesystem rejects — because a list that cries wolf gets ignored.
- **`decidedBy`** separates a verdict from a coin flip. A conflict settled from
  the edit chain is a fact; one settled on the content hash converges and is
  otherwise arbitrary. Two defects hid in exactly that distinction, so the
  verdict travels: `ReconcilePlan` gains `conflictDecidedBy`, and a bucket round
  reports `conflict/merged` for what the chain decided and `conflict/arbitrary`
  for the rest.
- Persisted to `.fsagent-signals.json`, so a host that starts after the event
  still sees it. Bounded at 200, with per-kind totals that are **not** bounded —
  a cap that hides the scale of what it dropped is worse than no cap.

**Nothing is removed.** `onConflict`, `refusedDeletions`,
`.fsagent-conflicts.json` and `.sync-errors.log` are unchanged, the tests that
pin them are still in the suite, and `ReconcilePlan.conflict` keeps its shape. A
host written against 0.1.0 keeps working — see `README.api.md`, *Migrating from
0.1.0*.

### Fixed

- `_applyReconcilePlan` indexed the new verdict map without guarding it, so a
  plan built anywhere other than `reconcile` — a test, a host driving the apply,
  a plan across a version boundary — threw and took the whole round with it.
- Two comments in `fs-edit-chain.ts` described the opposite of what the code
  does, including one telling the reader the chain is unused scaffolding that
  a later work package must replace. Nineteen pointers into documents that are
  not in this repository were replaced with what they say.

### Internal

`.fsagent-signals.json` has to be in the scanner's ignore list AND in the mesh
harness's, which are one decision in two places. Missing either made the
notification into content: a folder that writes a file to itself on every event
never stops changing, and twelve tests across six files read it as a divergence
over a file no peer has. Both lists now say so.

72 files, 988 scenarios, 100 % on statements, branches, functions and lines.

## [0.1.0]

The edit chain becomes the sync mechanism. A folder's state is no longer a bare
content hash passed between machines; it is a chain of Edits, each naming what
changed, what was removed, which Edits it came from, and when. Every rule in the
package now asks that chain instead of inferring an answer from what a folder
happens to hold.

### Breaking

- **Every tree ref in the fleet changes.** Content identity fixes a canonical
  child order and no longer includes file modification times — a modification
  time does not survive a restore byte for byte, and on Windows regularly does
  not, so the same bytes used to hash differently per machine and a node's
  deletions were refused by everybody. Nothing is destroyed and no data moves,
  but the fleet reads divergent until every machine has re-scanned. **Upgrade
  machines together.**
- **Announcements carry a chain head (`~H~`), not a bare tree ref.** A build
  that does not speak it cannot take part, and there is no compatibility switch:
  `FsAgentOptions.announceTreeRef` is removed.
- `bucketSync` (additive reconciliation) is **on by default**.

### A deletion is a stated fact

A tree records what a folder holds, so an absence used to be read as a deletion
— by the receiver, and then, when that was removed, by the sender on its behalf.
Both are gone. A removal is only ever stated for a file this agent **watched**
being deleted, and only a stated removal deletes anything anywhere.

- Nothing prunes on a peer's authority. A received tree may add and may
  overwrite; a file disappears when some machine has said so in the chain.
- Removals are ordered by the chain's `timeId` and walked back through
  `previous`, so a deletion made during a partition is still found on rejoin.
- `ManifestEntry` carries `editedAt`, so an old tombstone cannot beat a newer
  write to the same path.
- The tombstone log is persisted in `.fsagent-state.json` and reloaded on start,
  rather than cleared one announcement after the delete.

### Repairs decide from reachability

`antiEntropyDecision` asks the chain — `behind` → pull, `ahead` → push, `fork` →
merge, a truncated walk → **`blocked`**, reported and not repaired. A node that
is behind now **asks** rather than waiting to be told, which is what refills a
machine whose folder was wiped. `ahead` no longer requires having authored the
state, so a node that adopted a peer's tree can still propagate its own
deletion.

### Conflicts

Two people saving one file get a three-way merge, a winner chosen on the chain's
`timeId` rather than on whichever content hash sorts higher, the losing copy kept
under a conflicted-copy name, and a conflict **signal** the caller can read.

That rule now also governs the **additive reconciliation** path, which it did
not — see *A deletion no longer outlives the write that replaced it* above. A peer
that cannot date its edits still falls back to exactly the behaviour it had
before.

### A deletion no longer outlives the write that replaced it

Two defects on the additive-reconciliation path, both of which made a fleet stop
converging and neither of which announced itself.

**A live-versus-live conflict was settled by content hash.** Each side carries the
`timeId` of its newest edit for a path, and that was consulted only where one side
had deleted it. Two people editing one file means both sides claim it, so the
claim rule could not separate them either and the greater blob id won — the fleet
converging on the superseded write about half the time it arose. The newer edit
now wins in every branch, and both sides compute the same verdict so one round
settles it.

**A node's own tombstone could refuse a peer's later write.** The comparison puts
a path in `fetch` only when the peer's write is provably newer than this node's
deletion, and the step that performed the plan then skipped it anyway if the path
was still in the local tombstone log. The deleting node stayed permanently short
of a file every peer held, re-advertising a deletion the fleet had moved past,
with nothing to end it. The stale tombstone is lifted and logged. Measured on
Linux at 6 runs in 8 of one churn scenario, now 8 of 8.

### Joining a network

A folder with files and no history does not speak: it asks the network for a head
and applies it before the filesystem. `planJoin` then puts every path in at most
one of four buckets, deciding each against the chain — so a machine restored from
a backup no longer pushes a month of deletions to the fleet, and files it holds
that the history never named are kept as new work.

### Other fixes

- Two concurrent in-place writes no longer blend bytes; there is one
  write-a-file module instead of three.
- A copy still being written is held back on its first sight whatever its
  timestamp says, so a stalled writer cannot get a truncated file published.
- Ignore patterns accept globs.
- Mass-delete refusals are reported through `FsAgent.refusedDeletions`, not only
  logged, so a host application can diagnose a refusal it did not cause.
- `AntiEntropyStatus.localRef` is this node's state **now**, where it used to be
  its state at the last announcement it processed. The two read alike in a quiet
  fleet and differently in exactly the case somebody is debugging, so
  `hubRef === localRef` with `diverged: false` could not be told apart from
  genuinely being in sync.
- The package builds. `crypto` was not externalised, so `pnpm build` had never
  produced a bundle on this line of work; the test run in `prebuild` hid it.

### Documentation

`README.api.md` is new and covers every export. `README.architecture.md`,
`README.tests.md` and `README.public.md` are rewritten against the code — the old
"Client A → Client B" flow described a mechanism this package no longer uses. The
suite is 70 files and 923 scenarios at 100 % coverage, and `README.tests.md` says
what they prove and what they cannot.

## [0.0.85]

### Reverts the 0.0.84 fork fix — it caused a livelock

0.0.84 stopped counting `lastAppliedRef` as "where I am" once a node had
authored something since. The reasoning holds and the fix worked for the case it
was written for: a folder copied onto node-C propagated instead of being
discarded, measured on a real fleet.

**It also removed the only thing making one side yield.** Both nodes then chose
`push`, and a disagreement with nobody yielding is a livelock. From node-C's own
revision log the same afternoon: the folder flipped between the 13-file and the
17-file state **roughly twenty times in ninety seconds** — a delete applied, the
files back within 225 ms, over and over — before settling on the state the user
had deleted.

A folder rewriting itself twenty times a minute is worse than either single
failure, so this goes back to the behaviour that shipped for months: additions
can be discarded on a fork, deletions propagate, one side always yields.

### The defect is recorded, not forgotten

the known-constraints register gains the fork case in full, and the decision test now pins
the WRONG answer with both halves of the trap written down — the fix and what it
cost — so the next person does not rediscover either.

**Why it cannot be fixed by reading this decision more cleverly:** "a peer
deleted what we added" and "a peer forked from an ancestor we share" arrive
identical — the hub holds a state we once held, made from a state we recognise.
Separating them needs the predecessor CHAIN, not one generation of it, and
nothing in the node API, `/state` or the revisions endpoint exposes ancestry at
all. Today's diagnosis was inferred from symptoms for exactly that reason. The
next step is carrying and exposing that ancestry, which is a protocol change.

## [0.0.84]

### A fork is not a lag — anti-entropy no longer discards local work

**Measured on a real fleet, 2026-09-30, and this one loses data.** A folder copied
onto node-C produced `qFU9…` — 15 files, 55 868 bytes — from the fleet state
`ca3ls…` (13 files, 29 873 bytes). The hub never adopted it and went on
announcing `ca3ls…`. node-C then decided **it** was the one behind and chose
`pull`, which means adopt the hub's older state over its own new folder. It
retried five times.

`antiEntropyDecision` asked whether the hub's state was made from a state "we
are in", where

```ts
const statesIAmIn = [currentRef, lastAppliedRef];
```

`lastAppliedRef` is a state this node ONCE adopted. The moment it builds on that
state it has moved on, so a hub state descending from the same ancestor is a
**sibling** of ours, not a successor — a fork, not a lag. Counting it anyway made
a node holding new work conclude it was behind.

**The fix:** `lastAppliedRef` counts only while we have authored nothing since.

```ts
const statesIAmIn = authored ? [currentRef] : [currentRef, lastAppliedRef];
```

The measured case now falls through to the deletion check and then to `merge` — both
sides kept — or to `push` when the hub sits on the very state our work was made
from. Never a silent discard.

### What did not change

Both deletion cases keep working, and they are the reason this code is delicate:
a peer that deletes what we added returns the folder to a state we already hold,
and pushing over that would put the deleted file back. Those match on
`currentRef`, so they never needed `lastAppliedRef`.

Not one existing decision test had `lastPushedRef` set — every one of them
describes a node with no local work to lose, which is why none of them caught
this. Four tests added, including the field scenario verbatim and a control that
a genuine forward is still pulled.

## [0.0.83]

### Changed

- **`@rljson/db` 0.0.48 and `@rljson/server` 0.0.71**, the two halves of the
 gap-fill fix. The server bounds the SIZE of a gap-fill answer (it used to send
 the whole matching ref log in one `socket.emit` — 124 kB for a full log, 203 kB
 with predecessors); db bounds the RATE at which one is asked for (an answer is
 processed ref by ref, so any ref in it that jumped another sender's sequence
 asked again). A cloud relay served 858 answers in 18.2 seconds before
 dying of `Reached heap limit` at 990 MB. Either half survives that; together a
 reconnect costs a couple of 25 kB messages.

## [0.0.82]

### Files move as streams, and the 50 MB ceiling is gone

Every blob on every path was a whole file in memory: the scanner read a file with
`readFile` and handed the Buffer to `setBlob`; a restore fetched the whole blob
with `getBlob` and then wrote it. On a remote store that Buffer also had to cross
as one socket message — so a file larger than the transport's 50 MB
`maxHttpBufferSize` could not be fetched at all, whatever the memory.

That was not hypothetical. One 63 MB file left three of four nodes permanently
holding a file the fourth had deleted; the largest observed document was
45.9 MB against the same cap.

- **Restore streams to disk.** `_atomicWriteStream` is the streaming twin of
 `_atomicWriteFile`, same platform rule, one chunk at a time.
- **Scanning streams off disk** for files above `STREAM_ABOVE_BYTES` (4 MB), and
 still reads smaller ones whole — below one chunk, the whole-file read costs no
 more memory than a stream would, and the scanner runs this once per file across
 trees of hundreds of thousands of files. Files are now **opened** rather than
 read, so a vanished file still announces itself where it always did and the
 held descriptor cannot be truncated by a delete mid-transfer.
- **`FsBlobAdapter` streams both directions**, `fileToBlob` and `blobToFile`.
- **Error attribution preserved.** Bytes now arrive *during* the write, so a peer
 going away mid-file surfaces at the write rather than the fetch. Such errors are
 tagged and reported as an unfetchable blob — one file skipped, the tree applied
 — never as a locked document, which is a different problem with a different
 person to talk to.
- **`BlobUnavailableError`'s record corrected**: the class stays, because a blob
 can still be genuinely unreachable, but size is no longer one of the reasons.

Requires `@rljson/bs` 0.0.27, where `getBlobStream` became a series of ranged
pulls. Before that release it returned a deserialised `{}` over any real socket —
229 test failures' worth of proof that the old contract could not work.

## [0.0.81]

### Changed

- **The simultaneous-write contest now measures what a host client ships, and
 passes.** `simultaneous-edit.spec.ts` built its agents without a hub state
 beacon, so the anti-entropy had no announcement to compare against and could
 never repair what three simultaneous writes left behind; the shipped case was
 therefore encoded as an expected failure. With the beacon on, both cases
 converge — five rounds, three runs, every round on one version within
 18-23 s. the known-constraints register records what this does and does not fix: the
 divergence is repaired, the choice of winner is still arrival order.

## [0.0.80] and earlier — released before every version had a heading

### Changed

- **`@rljson` dependencies lifted to the current releases**: `db` 0.0.47, `io`
 0.0.80, `rljson` 0.0.83, and the `server` dev-dependency 0.0.68 — the release
 that sends the state beacon and carries `p`, which is what the client-server
 tests below need. `db` 0.0.47 also carries the gap-fill fix: without it, a
 message the hub never received made the connector re-ask for the same gap
 until the stack overflowed, which took a random test down with it.

### Added

- **Anti-entropy: a lost message no longer leaves the network divergent**
 Every hub announcement — the server's state beacon, or its
 bootstrap heartbeat — is compared with the agent's own state (the
 tree ref is the folder's checksum); a divergence that outlives a grace period
 while nothing is applying is repaired — **push** when the hub holds an
 earlier push of ours or the state our push was made from, **pull** when the
 hub's state descends from ours, **merge** (then additively) when neither can
 be shown. Every repair goes through the ordinary apply / push paths and their
 guards. On by default (`antiEntropy: { enabled, graceMs, maxBackoffMs }`);
 needs `@rljson/server` 0.0.67+ with `stateBeaconMs` (or a
 `bootstrapHeartbeatMs`), whose announcements carry `p`, and
 `@rljson/db` 0.0.44 (`stateBeaconEvent`). The grace period is measured
 while this node's OWN state stands still — however often the hub's
 changes — so a node that misses every forward while another machine keeps
 writing is still repaired. A stopped sync reports no status.
 `agent.antiEntropyStatus` reports divergence and repairs.
 Covered by `test/client-server/heals-after-forced-divergence.spec.ts`: one
 ref message dropped on purpose per case, including a node deleting its own
 file and a peer deleting it, plus a control run that must stay divergent.

- **Persistent scan cache (`scanCachePath`)**: `FsScanOptions` / `FsAgentOptions`
 gain an opt-in `scanCachePath`. When set, a file whose `mtime` **and** `size`
 are unchanged since the last scan is no longer re-read or re-hashed — its
 cached `blobId` is reused. The cache is loaded once on the first `scan()` and
 re-written (atomically) after every scan, and self-prunes deleted paths, so a
 RESTART does not re-read the whole folder (a cold scan of an 80 GB catalog is
 ~48 min) and the periodic safety-rescan stays cheap. Opt-in: with no
 `scanCachePath` behaviour is unchanged. Requires a persistent blob store
 (e.g. `@rljson/bs-fs`). A missing/corrupt cache file is tolerated (cold scan).

### Breaking Changes

- **API Refactoring**: `syncToDb()` and `syncFromDb()` now require explicit `Connector` parameter
 - Removed union type parameters for better readability
 - Methods now use signature: `syncToDb(db: Db, connector: Connector, treeKey: string, options?: StoreFsTreeOptions)`
 - Methods now use signature: `syncFromDb(db: Db, connector: Connector, treeKey: string, restoreOptions?: RestoreOptions)`
 - Constructor options `db`, `treeKey`, `bidirectional`, `storageOptions`, and `restoreOptions` are deprecated
 - Auto-sync from constructor will throw an error - use explicit `syncToDb()`/`syncFromDb()` methods instead
 - Migration: Create a `Connector` instance and pass it explicitly to sync methods

### Removed

- Removed legacy `db.notify` polling mechanism
- Removed 100+ lines of complex union type parameter mapping logic

### Added

- Added `Connector` import from `@rljson/db`
- Cleaner, more explicit API with required Connector parameter

## [0.0.1]

Initial commit.

