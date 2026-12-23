<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# The test suite, as a document

**79 files, 876 scenarios, 100 % coverage on statements, branches, functions and
lines.** 875 must pass; one is committed inverted, and §2.11 says which and why.
One command runs all of it:

```bash
pnpm test        # vitest --coverage; files in parallel, one by one in CI
```

In CI the files run one after another, and that is not a preference.
**The client-server and mesh files** drive a real `Server`, a real socket pair
or the mesh harness — with real watchers and real timers; on a hosted runner's two
cores they starve each other and invent failures. Four different tests once
failed across four CI runs of the same commit, each passing on re-run — not
four bugs, one scheduler. CI therefore sets `VITEST_MAX_WORKERS=1`: one file
at a time. A developer machine has the cores, and there the suite runs in
parallel in a fraction of the time.

This document says what the suite actually proves, because the number 876 does
not. It is organised by the question answered rather than by file; the file
index is at the end.

---

## 1. Three tiers, and why the distinction is the point

| tier | what it is | files |
| --- | --- | --- |
| **mesh** | a real `Server`, real sockets (`createSocketPair`), real watchers, real files on disk, two to four nodes, with cuts, heals, mutes, deafenings and stopped processes | 17 |
| **client–server** | two or three clients and a real hub, each suite run **twice** — once over `SocketMock`, once over a real socket.io server configured at production's 50 MB limit | 7 |
| **unit / decision** | one agent, or a pure function with no filesystem and no clock | 57 |

A decision-tier test proves a RULE. It does not prove the rule is ever
reached, and the difference has cost this package real defects: every decision
in the join protocol was proven by a pure function while the input was never
assembled, and the defect was in the assembly. So a scenario answered only at
the unit tier is answered only **partly**, and the tiers above exist to close
exactly that gap.

The mesh harness (`test/mesh/fs-mesh.ts`) is the instrument most of the hard
results come from. It can `cut()` a node (both directions), `mute()` it (its
work reaches nobody while it still hears), `deafen()` it (it announces into a
void), `down()` and `up()` it (a stopped PROCESS, which is what a crash is,
rather than a broken network), and `join()` a node whose folder was written
*before* its agent started — which is what restoring a backup actually looks
like. `converged()` compares **file contents**, not refs, and names the paths
that differ when it fails.

---

## 2. What the suite proves

### 2.1 That something arrives at all

The floor. `shared-sync-tests.ts` holds 35 scenarios and is run twice, once per
transport: a file A→B and B→A, content changes, empty files, binaries, files
with spaces and special characters, a file that grows and then shrinks, a
100 KB file, multiple files created at once, a new directory with files,
directory deletion, deeply nested creation, empty directories, nested empty
directories, a rename, convergence that then stops producing traffic, and —
asserted explicitly — that teardown really stops it.

At mesh tier the same floor is `fs-mesh.spec.ts` T1–T7 and
`fs-mesh-field-defects*.spec.ts` F1–F10, each of which is a defect that was
measured in the field rather than an invented case.

### 2.2 That a deletion travels — the hardest thing here

Deletion is where this package has lost data, and it carries the most tests per
line of code anywhere in it.

The architecture is the claim: **an absence is not a deletion.** A tree lacks a
path because its author removed it or because its author never had it, and a
content hash cannot tell the two apart. Every attempt to infer it failed. So a
deletion is applied for one reason only — the head that lacks the file
**descends from this node's own** — and an absence anywhere else reaches the
folder only through a three-way merge against the common ancestor.

What holds it up:

- `fs-relate.spec.ts` — how two heads stand, including that a descent found is
  proof even where another part of the history cannot be read, and that a walk
  out of budget answers `fork`, never `behind`.
- `fs-send.spec.ts` and `fs-agent-mass-delete-guard.spec.ts` — the guards: a
  sender does not author a mass disappearance its watcher did not see, and a
  receiver keeps what an apply would lose.
- `fs-collect-removals.spec.ts` — the net delta a join uses to tell a stale
  copy from new work, netting re-adds against removals in order.
- At mesh tier: T2 (a delete survives a merge with a peer that still holds the
  file), T4 (a delete made while cut off is not resurrected on rejoin), F1
  (removing a **directory** propagates), F7 (100 deletions out of 400 complete
  everywhere), **F11** (deletions from alternating nodes, one with a clock 20 s
  fast, all arrive and none returns), I7 (a peer's deletion does not remove a
  file re-created since), J9 (a deletion made while the agent was **down**
  propagates), and the wiped-and-reverted file (a machine that lost its folder
  does not empty the fleet, and is refilled).

### 2.3 That two people editing one file lose nothing

`fs-merge.spec.ts` carries the conflict table on maps; `fs-conflict-rules.spec.ts`
carries it on disks — one test per row, C1–C6, on two real nodes and a stamping
hub, each forcing its order instead of racing for it, plus *C3 with no stamp*:
nothing is decided, nothing is lost, the wait is told, and two nodes do not
answer each other's announcements in a loop.

The guarantee: both versions survive, the one that reached the fleet later keeps
the name — by the hub's stamp, never a clock — every node reaches the same
verdict, and the conflict is reported. `fs-stamps.spec.ts` holds how a version's
stamp is derived, including a walk that stops at a row it cannot read yet.

At mesh tier: F5 (four nodes editing one file end on one version), F10 (two
nodes keep both versions **and say so**), T3 (both changes kept from a shared
ancestor), and `simultaneous-edit.spec.ts` (three nodes contesting one file).

### 2.4 That a document never goes backwards

`fs-mesh-invariants.spec.ts` and `fs-mesh-invariants-churn.spec.ts` assert
properties over the ROUTE rather than the destination: *a document never goes
backwards while one person edits it*, *a converged deletion does not come
back*, *every node ends on the last save*, *every announcement carries a chain
head*, and — under random churn and partitions across three seeds — *a
disagreement is never silent*.

These are the expensive ones, and they are the tests that caught defects no
example-based test could. One was the scanner's: Node rounds an mtime to the
nearest millisecond, so a file the agent applied in the second half of the
millisecond the next scan started in read as one still being written, and the
receiver announced the version before it. `fs-scanner.spec.ts` now pins it — a
rewrite the agent noted reads as written, an un-noted one as the version before.
Another: a receiver catching up recorded itself as the author of
a file it had never edited, 28 seconds after the real edit, and the whole fleet
settled one version behind the last save about one run in three.

**The churn scenarios found three things, and only one of them was what it
looked like.** One was a real defect and is fixed — a same-path conflict settled
by content hash rather than by when the edit happened, which made the fleet
converge on a superseded write. One did not exist: the test's own count of a
node's tree entries used a field those nodes do not have, so it counted
directories and the folder root as files and reported a consistent fleet as a
loss. The third had never been gated at all, because the test read the fleet's
convergence verdict and used only its snapshot.

All three are now asserted: the same files, the same bytes, and — if that ever
fails — that some node's `diverged` said so. The silence
check is kept beside the equality check rather than instead of it, because a
disagreement nobody noticed is a different defect from one every node is
announcing, and a failure should say which. The seed fixes the write sequence
and nothing else, so each run is a different race; that is why these are run
repeatedly rather than once, and why a count of passes is the only evidence
worth quoting.

### 2.5 That joining a network cannot destroy what is already there

A folder's contents cannot say where a joining node belongs in the history. A
node that authored a lineage root from whatever it happened to hold, and pushed
it as the network's newest claim, would carry one defect with two faces: every
node gets its own root, so every announcement classifies as a fork; and a
machine restored from a backup pushes a month of deleted files back to the
fleet.

`fs-plan-join.spec.ts` (9) decides it against the chain, with every path in at
most one of four buckets — write, announce, recover, conflict — and
`fs-mesh-matrix-join.spec.ts` proves it reached: **J4+J5** (a joiner keeps its own
new work and does not resurrect a deletion) and **J9** twice (work done while
the agent was down is not lost; a deletion made then still propagates).

A node joins once. The hub says its head on every beacon, and a join for each
head heard while the first still ran judged the folder as one that was away: a
file saved right after the first join came back in the network's version, the
save a conflicted copy. `fs-agent-receive-degradation.spec.ts` says the head
three times before the join has ended and counts one join, with the newest head
received after it; `fs-mesh-matrix-join.spec.ts` slows a node's join past four
beacons, saves the file the moment it is there, and finds the save on both
nodes and no copy.

A folder that hears no head within its wait is the origin of its history.
`fs-agent-save-races.spec.ts` saves one file and deletes another during that
wait: both are an edit, on the same root a folder gets that started from the
same files.

A file the history deliberately deleted is neither announced nor destroyed: it
is renamed aside into `.fsagent-recovered/`, which the scanner ignores.

### 2.6 That a lost message heals itself

`heals-after-forced-divergence.spec.ts` (scenarios × 2 hub signals) drops
messages on purpose: a new file whose push the hub never received, a deletion
whose push it never received, a deletion a peer never received, a peer deletion
that must **not** be undone, every node healing when the hub received nothing
at all, and a node that misses every forward while another keeps writing.

There is no separate repair mechanism to test: the hub says its head again on
the beacon or the bootstrap, and `receive` is the repair. `fs-receive.spec.ts`
holds that decision — one case per relation — and
`fs-agent-anti-entropy.spec.ts` the wiring: what the agent hears, what it
reports, that a head nobody can read is said once per pair, and that a stopped
receive side stops reporting.

### 2.6b That a host application is told what happened

`fs-signals.spec.ts` (41) tests the sink with no filesystem at all, which is
what lets it assert the awkward parts directly: the cap dropping the oldest, the
per-kind counters surviving that drop, a listener that throws not costing the
next one its notification, and a persisted log coming back from a shape nobody
validated on the way out.

That last part is most of the file, deliberately. A signal log is read from a
folder that users, backup tools and other builds of this agent all write into,
so it will be truncated, half-written and occasionally produced by a newer
version. Every branch of that tolerance has a case: not an object, `null`, a
`signals` that is not an array, an entry missing each required field in turn, a
total that is not a finite number, and a good entry either side of a bad one.
Two of those encode decisions rather than defences — an unknown `kind` is
**kept**, because it is still a true record of something that happened, and
restoring does **not** fire subscribers, because replaying history through the
callback would make every restart look like a fresh folder-wide conflict.

`fs-agent-signals.spec.ts` (19) is the other half: one case per place in the
agent that does something to a user's folder, asserting the **fields** rather
than that something was emitted. A signal with the right kind and the wrong
`action` is worse than no signal, because it gets filtered into silence.

The sink also derives each signal's `id`, and the same ids again from a log
written before ids existed; two signals saying the same thing in one
millisecond stay two. A join's `copies` keep only the paths the signal names.

The mass-delete guard tests and the mesh harness's `mesh.conflicts` collector
read the signal channel too: there is no other surface left to assert.

### 2.6c That a host can show the history, and go back

`fs-history.spec.ts` (22) walks chains written by hand, because the orders that
matter are the ones a running fleet produces rarely: both sides of a fork that
reached the fleet in one announcement, a stamp that disagrees with the graph, a
merge below a merge. Each states the whole order it expects, and one rule
outranks every key: an entry is never listed above one made on top of it.
Pages are asserted to continue exactly where the last stopped, across a fork
too, and the read-only reader is asserted to leave the store byte for byte as
it found it.

`fs-agent-history.spec.ts` (12) is the same on a running mesh. A pull and a
merge are in the history, in one order on both nodes. And `restoreRevision`
makes a folder exactly a revision, as an edit the other node follows. Its
guards each have a case:

- a file saved a moment before is recorded first rather than pruned. This is
  the case that found the settle rule hiding a brand-new file from the restore;
- a file still being written makes the restore `busy`, not lossy;
- the agent's own log and the set-aside copies survive the prune;
- a revision that would empty the folder is refused before anything is
  written.

### 2.7 That a node claims only what it changed

The standing design rule: one identical chain on every client, an edit exists
only where the change was made, a receiver adopts and never authors.

`fs-agent-authorship.spec.ts` (a received file, a stated deletion, a real edit
after both, and an absence only a lagging scan reports), `fs-agent-no-laundering.spec.ts` (a node does not re-advertise
what it adopted; a partial apply stays quiet; authoring never reads a pass that
began before its own write — the F9 revert, pinned deterministically — and
reads the watcher's last pass otherwise, so a stalled copy is not looked at
again), `fs-agent-own-echo.spec.ts`,
`fs-agent-self-parent.spec.ts` and `fs-agent-stale-reconnect.spec.ts` hold the
edges, with `fs-edit-chain.spec.ts` and `fs-chain-crosses-the-wire.spec.ts`
under them.

The receiving half: an apply writes over nothing it has not read.
`fs-agent-receive-degradation.spec.ts` lands a save between a receive's scan and
its apply — once under an apply, once under a merge. The apply stops, the save
becomes this node's work, and the head is merged; a scan that cannot catch up
stops receiving again after `RECEIVE_AGAIN_MAX` tries, and the next time the
head is said tries again.

Also here: `fs-ref-vs-content.spec.ts` — identical content written at different
times gives **one** ref and one content map. mtime is deliberately not part of
content identity: while it was, the same bytes gave a different ref per machine.

### 2.7b That a node's ignore list is its own

A tree does not say which list made it, so a path one node ignores is, to the
others, a path its edits leave out — a deletion. `mesh/fs-mesh-ignore-lists.spec.ts`
changes one node's list and checks the fleet: a pattern added deletes nothing
anywhere and the node keeps syncing; lists that differ from the start move
nothing either way; a pattern removed takes the network's version first and
keeps the node's own beside it; removed while offline, nothing the node could
not fetch is announced as deleted; a merge carries what the merging node
ignores, and both sides make the same merge. All five fail on 0.2.2 — the
first because the node never authors again.

Under them, `fs-carry.spec.ts` scans one folder twice, once with a narrower
list, and requires the graft of the difference to give the full scan's root
hash: a carried path costs nothing in ref identity. `fs-agent-ignored-paths.spec.ts`
holds the single-node rules — a restore into the folder skips what it ignores
and never removes an ignored entry to make room — and the guard: a node whose
visible files all vanished is refused however many it carries.

### 2.7c That an operation goes out as one edit, and an edit adds at most the limit

`mesh/fs-mesh-operation.spec.ts` (3) runs it on real sockets: twenty files
copied in one by one reach both peers as **one** entry on the writer; a head
that arrives during the copy is received after it and the fleet converges on
both; a node above its limit sends nothing — no peer ever holds the file —
takes a peer's edit meanwhile, and after `rollBackToHead` is in step again.

`fs-agent-operation.spec.ts` (14) holds the window's rules on one agent: one
edit for a trickle of writes, an origin started with one root, a pass forced
every window while the events never stop, the cut at `operationMaxMs` and its
signal, a file still being written keeping the operation open, no head applied
while it is open, nothing sent when the folder is back at its head, the limit
judged while the operation grows, and the operation dropped on `stop()` and
`dispose()`. The end of an operation scans afresh: on Windows a deletion
reaches the watcher only after its retries, and the watcher's last pass still
held the file — measured as an edit for a file already gone.

`fs-agent-growth-guard.spec.ts` (13) is the limit and the way back: refused,
said once, named by `growthRefusal`; sent again below the limit; the root
judged like any edit; a move counting nothing; `restoreRevision` refused while
work is; and `rollBackToHead` moving changes, new directories and a directory
that replaced a file aside, writing the head back, numbering a second rollback
in the same second, and leaving — not overwriting — a path it cannot move.
`fs-send.spec.ts` proves `growthOf` and the limit in `planAuthoring` without a
filesystem.

### 2.8 That a hostile or broken filesystem breaks only itself

| suite | what it survives |
| --- | --- |
| `fs-agent-locked-file.spec.ts` (8) | a file another process holds open — the rest of the restore lands, every locked file is named, a non-lock write failure still aborts, and the half-applied state is **not** advertised to peers |
| `fs-impossible-filename.spec.ts` (4) | a path the filesystem refuses — a 300-character path, `CON.txt`. Each blocks only itself |
| `fs-filenames.spec.ts` (5) | a German filename round-tripping byte for byte, two Unicode spellings of one name not destroying each other, a case-only rename |
| `fs-hostile-tree.spec.ts` (7) | a tree from a peer is not trusted with paths — no escaping the sync root |
| `fs-filetype-changes.spec.ts` (6) | a path that changes what it IS: file → directory, directory → file, symlinks |
| `fs-scanner-vanish.spec.ts` (17) | an entry deleted between `readdir` and `stat`, a locked file, and a file refused while it is being deleted |
| `fs-disk-full.spec.ts` (3) | ENOSPC — a clean abort with a message, not a silent standstill |
| `fs-slow-copy.spec.ts` (3) | a file still being written: never hashed half-done, and one unsettled file does not stop the folder |
| `fs-clock-skew.spec.ts` (6) | a machine whose clock is wrong — a file is visible whatever its timestamp says |
| `fs-agent-blob-stream.spec.ts` (3) | a file larger than one socket message, and a transfer that breaks off mid-file |

### 2.9 That coming back does not cost what you missed

`fs-mesh-catchup-cost.spec.ts` measures, not asserts-and-hopes: a node away for
twenty saves of one document fetches **one** blob, named by content rather than
counted, so the measurement cannot be satisfied by a blob the node already
held. A number that tracked the number of missed saves would mean the cost of
being away is proportional to how long you were away.

`fs-agent-incremental-restore.spec.ts` (8) and `fs-scale.spec.ts` D8 are the
same property on disk: a new file arriving must not rewrite the folder, and a
second scan of 4 000 files re-reads nothing.

`fs-scale.spec.ts` T1 is endurance — memory, handles and the agent's own
bounded structures sampled while the folder churns. Short by default;
`FS_SOAK_MS=14400000` runs the four hours the register asks for and nothing
about the test changes.

### 2.10 That the wire format is what it claims to be

There is no mixed-version test, because there is only one format — every node
announces a chain head, and the fleet is upgraded together.

What holds that is a census rather than a sample: `every announcement carries a
chain head`, in `mesh/fs-mesh-invariants.spec.ts`, records every ref each node
puts on the wire across the whole mesh tier and fails if any is bare. **Zero
bare refs.**

### 2.11 Reproductions, kept verbatim

`field-repro.spec.ts` reproduces reported failures as written,
and `fs-mesh-wiped-and-reverted.spec.ts` the two shapes a machine comes back
in: a folder **wiped** (must not empty the fleet, must be refilled) and a
folder **reverted** to an older copy. Several suites carry a backlog ID in
their `describe` — `F1/D2`, `F1/D5`, `V2/D3`, `L2/D4`, `F5`, `F7`, `S5` — so
the item that paid for the test is readable from the test.

The reverted shape holds the package's **one inverted test**, *a node reverted
to an older copy does not drag the fleet back*. A revert performed underneath a
**running** agent is not decidable from the history: that node had adopted the
edit whose file is now missing, which is the precise condition for a legitimate
deletion, so its own watcher states the removal and every peer is right to obey
it. Three detectors were built for it and each one suppressed ordinary work — a
rename's target, an atomic save, a create/delete/recreate. The test carries that
measurement and runs on every gate, so it turns red the day a protection exists.
The field shape — a backup restored while the agent is **stopped** — is covered,
because that node joins and `planJoin` renames what the history removed into
`.fsagent-recovered/`.

---

## 3. The conventions, and why each exists

**`it.fails` for a known-red test, never `it.skip`.** An inverted test passes
while the body fails and turns red the day it starts working, with "this works
now — remove the inversion and let it gate". A skipped test is silent in both
directions and relies on somebody remembering to come back. Ten were committed
inverted during the edit-chain work; **nine are now ordinary assertions and
there are no skips anywhere in the package.**

**One inversion remains, and it is a proof rather than a backlog item.** *A node
reverted to an older copy does not drag the fleet back*
(`fs-mesh-wiped-and-reverted.spec.ts`) carries its own argument: the reverted
node had ADOPTED the edit whose file is now missing, which is the exact
condition for a legitimate deletion, so under a live agent the two are not
separable from the chain. Three detectors were built and every one of them
suppressed ordinary work — a rename's target, an atomic save, a
create/delete/recreate — because authorship claims are recorded *after* the
push being judged. Closing it needs the **L1 approval path**: a human deciding
whether a bulk disappearance is a restore or a deletion, which is a product
decision and not a defect in this package. The field shape that matters today
(a backup restored while the agent is stopped, then a join) is covered by
`planJoin`'s recover bucket and is green.

**A pass count is a sample, not a measurement.** These suites carry several
units of run-to-run variance — more than most fixes move. A change is confirmed
by a run that *isolates* it, repeated: three for a signal, eight before calling
a mesh scenario fixed. This rule exists because a "6/8 → 4/8 regression" was
once reported from three runs whose only difference was a guard that logged
zero hits.

**Assert WHAT, not HOW MANY.** The catch-up cost test asserted "at most two
blobs" and measured three; the third was the writer's own in-flight push and
the second a blob the node already held. Rewritten to name the contents
touched, it reports one blob on every run. A bound raised to swallow a known
failure stops measuring anything.

**`ORIGIN_FIXTURE` says what is true of a fixture.** A folder with files and no
history defers its first announcement and asks the network for its state first,
because announcing over an established fleet is how a restored backup drags it
back. Nearly every fixture here has exactly that shape and almost none has a
peer with a history to wait for, so `{ joinWaitMs: 0 }` states "this folder is
the first state of its own history". It is not a way around the behaviour — a
test that means to exercise joining sets a real wait.

**Goldens** are snapshots reviewed by a human: `pnpm updateGoldens`, then read
the diff. `test/goldens/example.log` snapshots the agent's own field layout, so
adding a field is expected to change it.

---

## 4. What this suite cannot answer

Named rather than implied.

Of the 23 end-to-end file-sync scenarios an integration environment runs, 14 are answered here at a tier that fails
the build. The rest are of two honest kinds:

- **A budget or a size.** Sync latency, the cold-start budget, and the 44 MB
  file that is a realistic production number. A budget asserted on a developer
  laptop measures the laptop.
- **An environment this suite does not have.** A Windows file lock (the one
  thing on the list a mesh on macOS cannot settle — it wants a Windows
  runner), the OS watcher at a scale that overwhelms it, a transport limit, and
  the real production folder across four workstations.

Open items are in
[README.public.md § Known constraints](README.public.md#known-constraints).

---

## 5. File index

Counts are what `pnpm test` reports per file, so suites that generate cases in a
loop are counted as they run. They sum to the 876 above.

### Mesh tier

| file | n | what it covers |
| --- | --- | --- |
| `mesh/fs-mesh.spec.ts` | 6 | T1–T7, the scenarios the sync has to survive |
| `mesh/fs-mesh-field-defects.spec.ts` | 5 | F1–F5, field defects reduced in process |
| `mesh/fs-mesh-field-defects-f6-f10.spec.ts` | 5 | F6–F10, the same |
| `mesh/fs-mesh-field-defects-f11.spec.ts` | 1 | F11, the same |
| `mesh/fs-mesh-matrix.spec.ts` | 5 | the scenario matrix at mesh tier (L7, L8, I7, I7b, I10) |
| `mesh/fs-mesh-matrix-join.spec.ts` | 5 | the scenario matrix at mesh tier, the J rows (J4+J5, J6, J9 ×2), and a joiner that hears the head again while it joins |
| `mesh/fs-mesh-invariants.spec.ts` | 4 | invariants over the route, not the destination |
| `mesh/fs-mesh-invariants-churn.spec.ts` | 3 | the same under random churn and partitions, three seeds |
| `mesh/fs-mesh-wiped-and-reverted.spec.ts` | 8 | a node comes back empty, or holding an older copy |
| `mesh/fs-mesh-ignore-lists.spec.ts` | 5 | per-node ignore lists: a pattern added, lists that differ, a pattern removed — online and offline — and a merge |
| `mesh/fs-mesh-catchup-cost.spec.ts` | 2 | coming back does not cost what you missed |
| `mesh/fs-mesh-operation.spec.ts` | 3 | a copy is one edit on the peers, a head during it is received after it, a node above its limit sends nothing and rolls back |
| `fs-conflict-rules.spec.ts` | 8 | the conflict table C1–C6 on disks, and C3 before a stamp is known |
| `fs-agent-history.spec.ts` | 12 | the history a host shows — a pull, a merge, one order — and going back to a revision exactly |
| `fs-editor-patterns.spec.ts` | 6 | how real programs save |
| `fs-chain-crosses-the-wire.spec.ts` | 3 | the chain crosses the wire |
| `field-repro.spec.ts` | 3 | reported failures, reproduced verbatim |

### Client–server tier

| file | n | what it covers |
| --- | --- | --- |
| `client-server/socket-mock.spec.ts` | 35 | the shared suite (`shared-sync-tests.ts`) over `SocketMock` |
| `client-server/socket-io.spec.ts` | 35 | the same shared suite over a real socket.io server at production's 50 MB limit |
| `client-server/large-file.spec.ts` | 2 | a 60 MB file over a real socket.io server at the 50 MB limit: added, changed, deleted, and edited on both sides while apart; counts the bytes the hub carries |
| `client-server/advanced-sync.spec.ts` | 15 | three clients, catch-up, teardown and restart, 10 MB, 100 files, rapid overwrites |
| `client-server/heals-after-forced-divergence.spec.ts` | 14 | deliberately dropped messages |
| `client-server/conflict-sync.spec.ts` | 2 | a real offline divergent edit, both versions preserved |
| `client-server/simultaneous-edit.spec.ts` | 4 | five rounds of three nodes contesting one file |

### Unit and decision tier

| file | n | what it covers |
| --- | --- | --- |
| `fs-agent.spec.ts` | 81 | the agent's surface |
| `fs-scanner.spec.ts` | 65 | scanning, watching, the scan cache, the agent's own writes |
| `fs-agent-degradation.spec.ts` | 16 | what the agent does when a dependency fails, and the shapes no scenario reaches |
| `fs-agent-receive-degradation.spec.ts` | 17 | receiving when a part of it fails — a tree it cannot read, a stamp or state it cannot file, a folder that moves under the apply, a join, and a join that hears the head again |
| `fs-agent-save-races.spec.ts` | 6 | a file saved right after the agent wrote it — by a restore, a merge, as a conflicted copy — and a folder edited while it waits for the network's head |
| `fs-receive.spec.ts` | 11 | what a node does with a head that arrived |
| `fs-relate.spec.ts` | 11 | same / behind / ahead / fork / incomplete |
| `fs-merge.spec.ts` | 22 | `merge3` — the conflict table by example — and copy naming |
| `fs-stamps.spec.ts` | 11 | where each version reached the fleet, derived from payloads |
| `fs-send.spec.ts` | 25 | the sender answers for its edits, a refusal holds its files, and an edit adds at most the limit (`planAuthoring`, `growthOf`) |
| `fs-agent-operation.spec.ts` | 14 | one operation, one edit: the window, the forced pass, the cut, heads held while it is open, a head a queued pass holds, a failed end |
| `fs-agent-growth-guard.spec.ts` | 13 | the limit on what an edit adds, the restore it refuses, and `rollBackToHead` |
| `fs-collect-removals.spec.ts` | 26 | the removal walk, and `lastEditOf` |
| `fs-edit-chain.spec.ts` | 16 | the chain |
| `fs-plan-join.spec.ts` | 9 | joining, decided before anything is written |
| `fs-agent-mass-delete-guard.spec.ts` | 14 | refusing a deletion that looks like a loss — before anything is written — and reporting it; a prune never touches what the scanner ignores |
| `fs-agent-anti-entropy.spec.ts` | 7 | receiving what the hub says |
| `fs-agent-stale-reconnect.spec.ts` | 14 | a peer reconnecting with a stale tree |
| `fs-agent-no-laundering.spec.ts` | 8 | a node does not re-advertise what it adopted |
| `fs-agent-authorship.spec.ts` | 4 | a node claims only what it changed |
| `fs-divergence-is-content.spec.ts` | 2 | a divergence is a difference in CONTENT |
| `fs-ref-vs-content.spec.ts` | 6 | ref identity vs content identity |
| `fs-agent-concurrent-write.spec.ts` | 19 | two writes of one path must not blend — 200 rounds per assertion — what a write says it wrote, the synchronous writer the bookkeeping uses, and a rename that waits out a held file and names a refused name |
| `fs-agent-incremental-restore.spec.ts` | 8 | a restore writes only what changed |
| `fs-agent-locked-file.spec.ts` | 8 | a file held open by another process |
| `fs-agent-blob-stream.spec.ts` | 3 | a restore streams the blob |
| `fs-agent-signals.spec.ts` | 19 | one case per thing the agent signals, asserting the fields |
| `fs-signals.spec.ts` | 41 | the signal sink: the cap, the counters, ids, and a log read from a hostile folder |
| `fs-history.spec.ts` | 22 | the history walk: its order on hand-written chains, pages, cursors, and the read-only reader |
| `fs-ignore.spec.ts` | 32 | glob ignore patterns, every legacy prefix, and what a scan leaves out |
| `fs-carry.spec.ts` | 10 | what a node does not see, it carries: the graft is the scanner's own tree |
| `fs-agent-ignored-paths.spec.ts` | 12 | what a node ignores it neither writes, deletes nor makes room over; the guard counts the folder; the list a restart compares |
| `fs-blob-adapter.spec.ts` | 26 | file ↔ blob |
| `fs-db-adapter.spec.ts` | 6 | storing a tree with its predecessors |
| `blob-io.spec.ts` | 5 | storing a file as a blob |
| `fs-scanner-vanish.spec.ts` | 17 | an entry that vanishes mid-scan, a locked file, one being deleted |
| `fs-scanner-scan-coalescing.spec.ts` | 4 | a burst collapses into at most two passes |
| `fs-hostile-tree.spec.ts` | 7 | a peer's tree is not trusted with paths |
| `fs-impossible-filename.spec.ts` | 4 | a path the filesystem refuses |
| `fs-filetype-changes.spec.ts` | 6 | a path changes what it is |
| `fs-filenames.spec.ts` | 5 | unicode and case |
| `fs-clock-skew.spec.ts` | 6 | a file is visible whatever its timestamp says |
| `fs-slow-copy.spec.ts` | 3 | a file being written is not distributed half-done |
| `fs-disk-full.spec.ts` | 3 | a full disk |
| `fs-scale.spec.ts` | 3 | scale and endurance |
| `fs-agent-silent-joiner.spec.ts` | 4 | an agent with nothing to say does not speak |
| `fs-stage-timings.spec.ts` | 4 | per-stage timings |
| `fs-agent-rescan-commits.spec.ts` | 1 | a change found only by the safety rescan |
| `fs-agent-self-parent.spec.ts` | 2 | a push that parents itself |
| `fs-rename-folder.spec.ts` | 2 | renaming a folder |
| `fs-agent-own-echo.spec.ts` | 1 | its own advertisement echoed back |
| `example.spec.ts` | 1 | the README example, against a golden |
| `setup/goldens.spec.ts` | 1 | the golden mechanism itself |
| `dna/dna.spec.ts` | 1 | the files the rljson DNA generates are as it ships them |
| `fs_agent_version.test.ts` | 1 | the version file gg writes agrees with `package.json` |
