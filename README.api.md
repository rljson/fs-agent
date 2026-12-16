<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# @rljson/fs-agent — API reference

Every symbol the package exports, grouped by what it is for. **63 exports.**

Most consumers need only the first section. The rest is exported because a host
builds on it — a scanner to watch a folder, the chain to show a history, an
atomic write to touch a synced folder safely — not because a caller is expected
to reach for every part.

| if you want | read |
| --- | --- |
| to sync a folder | [The agent](#the-agent) |
| to know what the agent did | [Signals](#signals) · [Observability](#observability) |
| to show a folder's history, or go back to a revision | [The history](#the-history) |
| the chain underneath | [The edit chain](#the-edit-chain) |
| to scan, store or restore a folder yourself | [Scanner and adapters](#scanner-and-adapters) |
| to write into a synced folder | [Utilities](#utilities) |
| the design behind any of it | [README.architecture.md](README.architecture.md) |

---

## The agent

### `class FsAgent`

One folder, one agent. Construct it, then start both directions.

```ts
new FsAgent(rootPath: string, bs?: Bs, options?: FsAgentOptions)
```

`bs` defaults to a fresh `BsMem`, which is **local only**: an agent with a bare
`BsMem` can store its own blobs and never fetch a peer's. For a synced folder
pass `client.bs`, or use `FsAgent.fromClient`, which wires this correctly.

| member | returns | what it does |
| --- | --- | --- |
| `static fromClient(rootPath, treeKey, client, socket, options?)` | `Promise<FsAgent & …>` | the production path: takes `client.io`/`client.bs` and a `Connector` with the sync config the fleet needs; adds `syncToDbSimple()` and `syncFromDbSimple()` |
| `syncToDb(db, connector, treeKey)` | `Promise<() => void>` | **sending.** Watches the folder, authors an entry per change, announces its head. Returns `stop()` |
| `syncFromDb(db, connector, treeKey)` | `Promise<() => void>` | **receiving.** Hears the heads the network says and applies, adopts, announces or merges. Returns `stop()` |
| `ownHead` | `string \| undefined` | the chain entry this folder stands on; persisted in `.fsagent-state.json` |
| `headInfo()` | `Promise<FsHistoryEntry \| undefined>` | that entry as the history lists it — what it changed, when, and its stamp. See [The history](#the-history) |
| `history(options?)` | `Promise<FsHistoryPage>` | one page of the folder's history, newest first |
| `relationTo(head)` | `Promise<Relation \| undefined>` | how this folder's head stands to another: `same`, `behind`, `ahead`, `fork` or `incomplete` |
| `restoreRevision(head)` | `Promise<'restored' \| 'unknown' \| 'busy'>` | makes the folder exactly that revision, as a new edit every node follows. Rejects with `GrowthRefusedError` while local work is refused for its size |
| `rollBackToHead()` | `Promise<FsRollBack>` | puts the folder back to its own head: every new or changed path moves into `.fsagent-recovered/rollback <time>/` under its path, the head's versions are written back, nothing is deleted and nothing authored. `kept` says where each path went, `left` what could not be moved |
| `growthRefusal` | `FsGrowthRefusal \| undefined` | the local work refused for its size — `bytes`, `limit`, the largest `paths`, `since` — while it is. See `growthLimit` |
| `operationOpen` | `boolean` | whether local changes wait for the folder to be quiet. See `operationQuietMs` |
| `dispose()` | `void` | releases the watcher and abandons a pending join |
| `extract()` | `Promise<FsTree>` | scans the folder into a tree, without storing or announcing it |
| `restore(tree, targetPath?, options?)` | `Promise<void>` | writes a tree to disk. See [`RestoreOptions`](#interface-restoreoptions) and [the restore errors](#restore-errors) |
| `storeInDb(db, treeKey, options?)` | `Promise<string>` | scans and stores, returning the tree ref |
| `loadFromDb(db, treeKey, rootRef, targetPath?, options?)` | `Promise<void>` | fetches a tree by ref and writes it out |
| `getTree()` | `FsTree \| null` | the last scanned tree |
| `hasBlob(blobId)` · `getFileContent(blobId)` | `Promise<boolean>` · `Promise<Buffer>` | the blob store, as this agent sees it |
| `rootPath` · `bs` · `scanner` · `adapter` · `timeouts` | | what the agent was built with |

Both `sync*` methods return a `stop()`. Stopping the receive side also clears
`antiEntropyStatus`, unless a newer receive side replaced it.

### `interface FsAgentOptions`

Everything optional. [README.public.md](README.public.md#configuration) says
what each one costs; this is the shape.

| field | type | |
| --- | --- | --- |
| `joinWaitMs` | `number` | how long a folder with files and no history waits for the network's head before it becomes the origin of its own. `0` means at once |
| `operationQuietMs` | `number` | how long the folder has to be quiet before its local changes go out as one edit. Default `0`: an edit after every debounce. While an operation is open no head is applied; the newest is received after it |
| `operationMaxMs` | `number` | the longest an operation stays open; default `OPERATION_MAX_MS` (30 min). Then it is sent all the same, with `operation/cut` |
| `growthLimit` | `number` | the most new content — what the own head holds nowhere — one edit may add, in bytes. Default: no limit. Above it nothing is sent, `growth/refused` says so, and heads from others are still received |
| `syncConfig` | `SyncConfig` | forwarded to the `Connector` `fromClient` builds. `includeClientIdentity` lets the hub tell a re-announcement from an echo |
| `clientIdentity` | `ClientId` | who this machine is on the wire |
| `onSignal` | `(signal: FsSignal) => void` | the [signal](#signals) channel, from the constructor |
| `timeouts` | [`TimeoutConfig`](#interface-timeoutconfig) | every async step is bounded |
| `logName` | `string` | tags this agent's log lines |
| `ignore` | `string[]` | patterns not to sync; globs, see [`compileIgnore`](#compileignorepatterns) |
| `maxDepth` · `followSymlinks` · `scanCachePath` | | forwarded to the [`FsScanner`](#class-fsscanner) |

### `interface TimeoutConfig`

Every field optional; defaults shown.

```ts
{ dbQuery: 10_000, fetchTree: 20_000, extract: 15_000, restore: 15_000,
  debounceMs: 300 }
```

`restore` bounds every apply: the sending and receiving sides share one lock, so
an apply that hung on a blob nobody serves would keep the folder's own work from
being authored. `debounceMs` coalesces a burst of filesystem events into one
edit.

### `interface RestoreOptions`

`cleanTarget` deletes anything the tree does not contain. **The sync never sets
it**: an apply deletes only what a descending head removed. Read
[README.public.md](README.public.md#restoreoptionscleantarget--read-this-before-setting-it)
before you do.

### `SYNC_ERROR_FILE`

`'.sync-errors.log'` — the keyed, append-only record of internal failures, in
the synced folder and never synced. A refusal is a [signal](#signals), not an
error.

---

## Signals

**The channel a host application should read.** It reports everything a person
might care about, through one type, and is the only surface that says whether
somebody still has to act.

| member | type | |
| --- | --- | --- |
| `agent.signals` | `readonly FsSignal[]` | everything signalled, oldest first; seeded from disk on first read |
| `agent.signalsNeedingAction` | `readonly FsSignal[]` | only `action: 'required'` — the list a UI should surface |
| `agent.signalTotals` | `Record<string, number>` | how many of each kind ever happened, dropped ones included |
| `agent.onSignal(cb)` | `() => void` | subscribe; returns an unsubscribe |

### `class FsSignals`

The sink itself: bounded, countable, subscribable, and no I/O. Exported because
a host aggregating several agents can own one and feed it from each `onSignal`.

### `interface FsSignal`

| field | type | |
| --- | --- | --- |
| `id` | `string` | the signal's identity: a hash of what it says, unique within the log, the same on every read. Key a row by it, or remember by it what a person has seen |
| `kind` | `FsSignalKind` | what happened |
| `at` | `number` | epoch ms |
| `paths` | `readonly string[]` | affected paths, sorted, at most `SIGNAL_PATHS_MAX` |
| `pathCount` | `number` | how many were affected, which may exceed `paths.length` |
| `action` | `FsSignalAction` | whether a person has to do something |
| `decidedBy` | `FsSignalDecidedBy` | who chose the outcome |
| `copyPath` | `string` | where the version that lost the path was kept |
| `copies` | `Record<string, string>` | for a join: where each named path's own version went, original → copy. A path the join could not move has none |
| `head` | `string` | the chain entry the signal belongs to — for a merge conflict, the merge, which `history()` lists |
| `detail` | `string` | one sentence for a person; never a stack trace |

### `type FsSignalKind`

| `kind` | `action` | what it means |
| --- | --- | --- |
| `conflict/arbitrary` | `review` | two machines changed one file at once, or one deleted what the other edited. Both versions were kept (`copyPath`, `decidedBy: 'stamp'`): which keeps the name follows the order the fleet heard them in. Or the edit was (no `copyPath`, `decidedBy: 'chain'`): an edit beats a deletion by rule |
| `collision/type` | **`required`** | a directory and a file at one path: the directory keeps it, the file is at `copyPath` |
| `deletion/refused` | **`required`** | a deletion beyond the guard's floors was not made — not authored at the sender, not applied at a receiver |
| `join/recovered` | `review` | a joining machine moved files the history had removed into `.fsagent-recovered/` |
| `join/conflicted` | `review` | a joining machine kept its own version of a path beside the network's |
| `repair/blocked` | `review` | nothing could be decided — a history that cannot be read, or a stamp the hub never sent. Retried |
| `path/unwritable` | **`required`** | a path this filesystem rejects. It will not arrive until renamed |
| `growth/refused` | **`required`** | local work adds more new content than `growthLimit`, so none of it was sent (`decidedBy: 'guard'`). Its largest paths; the size and the limit in `detail`. Said once per refusal; `growthRefusal` holds it while it lasts |
| `growth/rolledBack` | `review` | `rollBackToHead()` moved the local changes aside (`copies`) and wrote the head back. **`required`** when a path could not be moved |
| `operation/cut` | `review` | an operation was still changing after `operationMaxMs`; what it held was sent, the rest follows as another edit |

### `type FsSignalAction`

`'none' | 'review' | 'required'`. `review`: the agent dealt with it and a person
may want to know. `required`: nothing in this package will resolve it.

### `type FsSignalDecidedBy`

`'chain' | 'stamp' | 'guard'` — the edit chain (which edit came after which),
the hub's stamps (which version reached the fleet later), or a guard that
refused, so nothing was chosen. None of them compares two machines' clocks.

### `type FsSignalInput`

What a producer passes before the sink stamps `at`, derives `id` and counts
`paths`.

### `type FsSignalLog`

The persisted shape: `{ signals, totals }`.

### `SIGNAL_LOG_FILE`

`'.fsagent-signals.json'` — where the log persists, inside the synced folder.

### `SIGNAL_LOG_MAX`

`200` signals kept. The per-kind totals are not bounded.

### `SIGNAL_PATHS_MAX`

`20` paths named by one signal before it only counts them.

### `SIGNAL_ONCE_MAX`

`500` distinct "report once" keys remembered.

---

## The history

**What a host shows about a folder's past, and how it goes back.** Read from
the edit chain, the one order every node agrees on — not from a node's own
insert rows, which miss every state it took from a peer.

| member | |
| --- | --- |
| `agent.headInfo()` | where the folder stands, as one `FsHistoryEntry` |
| `agent.history(options?)` | one page, newest first, from the own head or `options.from` |
| `agent.relationTo(head)` | how the own head stands to another |
| `agent.restoreRevision(head)` | goes back to a revision, exactly |
| `readFsHistory(db, treeKey, options)` | the same pages from a store this process does not own |

**The order.** Newest first by stamp — the announcement that first carried an
entry to the fleet; an entry not stamped yet first of all — then, within one
announcement, by the authoring node's time. Never an entry above one made on
top of it. A page continues exactly where the last stopped:

```ts
let page = await agent.history({ limit: 50 });
show(page.entries);
while (page.cursor) {
  page = await agent.history({ cursor: page.cursor });
  show(page.entries);
}
if (page.missing.length > 0) say('older history is not on this machine');
```

**Going back.** `restoreRevision(head)` makes the folder exactly that
revision: what it holds is written, what it lacks is deleted, and the result is
authored as a new edit, so every node follows and the revision being left stays
in the history. Work not yet recorded is recorded first, and a file still being
written is waited out. It returns `unknown` for an entry this node cannot read,
and `busy` when a file is still being written after the wait. It rejects with a
`MassDeleteRefusedError` when the revision would delete a large part of the
folder. In all three cases the folder is unchanged.

### `interface FsHistoryEntry`

An `FsChainEntry` (`head`, `timeId`, `treeRef`, `previous`, `changed`,
`removed`) and:

| field | type | |
| --- | --- | --- |
| `kind` | `'edit' \| 'merge' \| 'root'` | a change one node made; two lineages joined (`previous` names both); where a lineage began |
| `at` | `number` | when the authoring node made the edit, epoch ms by **its** clock. Absent for a merge and a root, which carry no time |
| `stamp` | `RefStamp` | the announcement that first carried it to the fleet, as this node learned it — the order no clock decides. Absent until this node learned it |

Two entries with one `treeRef` hold the same files — a restore, or two merges
of one fork.

### `interface FsHistoryOptions`

`from` — the entry to start from (the agent defaults it to its own head);
`cursor` — the previous page's, which wins over `from`; `limit` — entries per
page, default `FS_HISTORY_PAGE` (50), at most 500.

### `interface FsHistoryPage`

`entries`, newest first; `cursor`, absent when nothing is left (opaque — pass it
back as it came); `missing`, entries named as a `previous` that this node cannot
read, below which nothing can be listed.

### `readFsHistory(db, treeKey, options)`

The history from a database this process does not own — the store of an agent
running in another process, opened read-only. Writes nothing: no table is
created, and stamps are absent when their table is.

### `walkFsHistory(source, options)` · `interface FsHistorySource`

The walk underneath both, over any source that can read an entry
(`entry(head)`) and its stamp (`stamp(head)`).

### `readFsStamps(db, treeKey)`

Every stamp a route's entries carry, read without writing: `Map<entry, RefStamp>`.

### `FS_HISTORY_PAGE`

`50` — a page's size when the caller does not say.

### `type Relation`

`{ verdict: 'same' | 'behind' | 'ahead' | 'incomplete' }` or
`{ verdict: 'fork'; base }`. `incomplete`: an entry could not be read, so a
fork cannot be told from a lag. Two different heads can hold the same files;
compare their tree refs for that.

### `type ReceiveOutcome`

What receiving one head made a node do: `no-head`, `in-sync`, `applied`,
`refused`, `announced`, `adopted`, `merged`, `deferred` or `blocked`.

### Restore errors

A restore that could not finish rejects with a `RestoreIncompleteError`:

| class | |
| --- | --- |
| `MassDeleteRefusedError` | the prune would delete a large part of the folder (`wouldPrune`, `totalFiles`, `incomingFiles`). Judged before anything is written: the folder is unchanged |
| `PartialRestoreError` | files another process holds open; everything else was written |
| `BlobUnavailableError` | content no reachable store serves yet |
| `UnwritablePathError` | a path this filesystem rejects |
| `DiskFullError` | no space left |

`restoreRevision` also rejects with a `GrowthRefusedError` (`bytes`, `limit`),
changing nothing, while local work is refused for its size: a restore records
the folder first, which the limit refuses, and its prune would then delete
files no other node has.

---

## Observability

| member | type | |
| --- | --- | --- |
| `agent.antiEntropyStatus` | `AntiEntropyStatus \| null` | what the last head the hub said made this node do |
| `agent.stageTimings` | `Record<string, number>` | milliseconds per stage of the last cycle — see below |
| `agent.scanner.onChange(cb)` | `() => void` | every filesystem event the scanner accepted |

### Per-stage timings

A total tells you a sync was slow. It does not tell you whether the folder
was being hashed, a blob was crossing the network, or a disk was writing —
and those have different people to talk to.

| stage | what it covers |
| --- | --- |
| `push.scan` | the whole scan of the folder |
| `push.hash` | checksumming the tree nodes, summed — inside `push.scan` |
| `push.store` | reading changed files into blob storage, summed — inside `push.scan` |
| `push.announce` | putting the resulting ref on the wire |
| `apply.fetch` | the tree, then each blob, summed |
| `apply.write` | restoring the folder |

A stage that is **absent did not run** in the last cycle; `0` would read as
"instant". Every figure is the last cycle, never a running total.

**The stages do not partition the cycle.** `push.hash` and `push.store` lie
inside `push.scan`. `apply.fetch` is a sum over work done in parallel — a
restore fetches up to sixteen blobs at once — and lies inside `apply.write`,
because a streamed blob's bytes travel while its file is written. On a slow
link `apply.fetch` therefore exceeds both `apply.write` and the cycle's own
wall time, and that reading is what says the link is the bottleneck. Compare
the stages against each other; never subtract them from the total.

A push cycle is one scan and the announce that follows it. A re-announce
without a scan — the stamp backoff re-sending a head — is not a cycle and is
not reported.

| where | |
| --- | --- |
| `FsAgentOptions.onTimings(report)` | called once per finished cycle with a `StageReport`. Never rate-limited. May be `async`: a rejection is swallowed rather than left to end the process |
| `FsAgentOptions.logTimings` | one console line per cycle, off by default |
| `RLJSON_FS_TIMINGS_MS` | the gap between two ordinary log lines, default `1000`. A cycle slower than `ALWAYS_LOG_ABOVE_MS` (3 s) is never held back. Blank reads as unset; write `0` to turn the limit off |

### `interface StageReport`

| field | |
| --- | --- |
| `side` | `'push'` (sending) or `'apply'` (receiving) |
| `totalMs` | the cycle's wall time — **not** the sum of its stages |
| `stages` | `Record<string, number>`, as `stageTimings` reports them |

### `interface AntiEntropyStatus`

| field | |
| --- | --- |
| `diverged` | whether this node's head was not the hub's after receiving it |
| `divergedSince` | since when, epoch ms by this node's clock |
| `hubRef` | the head the hub said last |
| `localRef` | this node's head now |
| `repairs` | how often the hub's head made this node act |
| `lastRepair` | `{ action: 'pull' \| 'push' \| 'merge' \| 'blocked', at, hubRef, localRef, attempt }` — `attempt` counts how often in a row the same hub head made it act |

---

## The edit chain

`src/fs-edit-chain.ts` — the history every decision is made from.

### `class FsEditChain`

```ts
new FsEditChain(db: Db, treeKey: string)
```

| member | returns | |
| --- | --- | --- |
| `init()` | `Promise<void>` | creates the tables if absent |
| `append(opts)` | `Promise<FsChainEntry>` | writes one entry |
| `entry(head)` | `Promise<FsChainEntry \| undefined>` | reads one back; `undefined` when no peer can resolve it |
| `relate(ours, theirs, maxWalk?)` | `Promise<{ verdict, base? }>` | `same` · `behind` · `ahead` · `fork` (with the `base` to merge against) · `incomplete` |
| `lastEditOf(head, path, maxWalk?)` | `Promise<FsChainEntry \| undefined>` | the nearest entry that changed or removed a path |
| `collectRemovals(head, ourHead, maxWalk?)` | `Promise<{ removed, changed, complete }>` | the net delta between a head and a state this node knows |

### `interface FsChainEntry`

```ts
{ head: string; timeId: string; treeRef: string;
  previous: string[]; changed: string[]; removed: string[]; }
```

### `interface FsAppendOptions`

`{ treeRef, previous, changed?, removed?, timeId? }`. `previous` is required: the
agent says what every entry was made from. `timeId` is passed for an entry that
must be a function of its content — a merge — and minted otherwise; a root's is
derived from its tree.

### `interface FsEditData`

`{ treeRef, changed, removed }` — what is stored inside the edit row.

### `FS_EDIT_ACTION`

The action name every edit row carries.

### `createFsChainTables(db, treeKey)`

Creates the three chain tables. Idempotent, so the agent creates its own and a
host one release behind cannot break it.

---

## Scanner and adapters

### `class FsScanner`

Scans and watches a folder. `scan()` reads it into an `FsTree`; `scanFresh()`
returns a pass that started after the call, sharing one with anyone else asking
meanwhile — what a caller that acts on the folder must use. `watch()`,
`stopWatch()`, `pauseWatch()`, `onChange(cb)`, `knownFile(path)`.
`ignore` is the list it applies; `ignores(path, isDirectory?)` and
`excludes(path, isDirectory)` answer for one path, as
[`IgnoreMatcher`](#interface-ignorematcher) does.

### `interface FsScanOptions`

`ignore`, `maxDepth`, `followSymlinks`, `scanCachePath`, `settleMs`, `bs`.

### `interface FsTree`

`{ rootHash, trees }` — the RLJSON tree of a folder, by node hash.

### `interface FsNodeMeta`

What a tree node says about its path: `name`, `type`, `relativePath`, and for a
file `blobId` and `size`.

### `interface FsChange`

`{ type, path }` — one event the scanner accepted.

### `type FsChangeType`

`'added' | 'modified' | 'deleted' | 'safety-rescan'`.

### `type FsChangeCallback`

`(change: FsChange) => void | Promise<void>`.

### `class FsBlobAdapter`

Moves file content between the folder and a blob store: `fileToBlob` and
`blobToFile`, streaming large files.

### `interface FileBlobMeta`

What a stored blob says about the file it came from.

### `interface FileToBlobOptions`

How a file is read into the blob store.

### `interface BlobToFileOptions`

How a blob is written out; `preserveMtime`.

### `class FsDbAdapter`

Stores an `FsTree` in a `Db` and reads it back: `storeFsTree(tree, options?)`
returns the tree ref.

### `interface StoreFsTreeOptions`

`skipNotification` — store without the `Connector` announcing the insert. The
agent announces chain heads itself.

---

## Utilities

**Write into a synced folder through `fs-atomic-write`, always.** `writeFile`
truncates and then writes, so two concurrent writes of one path interleave and
produce bytes nobody wrote — measured at 1 520 blended pairs in 2 000.

### `atomicWriteFile(path, content)`

Writes to a temporary file beside the target and renames it into place.

On Windows, a rename onto a target that another rename or a program holds
(EPERM, EBUSY, EACCES) is tried again for about half a second before the error
reaches the caller. A name the filesystem refuses — on Windows one over 255
characters or with `?`, `*`, `:` — throws EINVAL, not the ENOENT Windows
reports for it.

### `atomicWriteFileSync(path, content)`

The same, synchronously — for a small file that must be on disk before the
caller returns. The agent writes its signal log and state file through it.

### `atomicWriteStream(path, stream)`

The same, from a stream.

### `atomicTmpPath(path)`

The temporary path `atomicWriteFile` uses for `path`.

### `ATOMIC_TMP_PREFIX`

`'.fsagent-tmp-'` — the prefix of those temporary files, which the scanner
ignores.

### `compileIgnore(patterns)`

Compiles ignore patterns into a matcher once: globs (`*`, `?`, `**`, folders
with `/`, `!` exceptions with last-match-wins), case-insensitive. A pattern with
no glob characters keeps its old prefix meaning, case-sensitive as before —
`~$`, `.~lock.` and `ATOMIC_TMP_PREFIX` depend on it.

### `globToRegExp(pattern)`

One glob as a regular expression.

### `interface IgnoreMatcher`

`{ ignores(relativePath, isDirectory?), excludes(relativePath, isDirectory) }`.

- `ignores` — what the list says about the path itself. Pass `isDirectory`
  when known, because a directory-only pattern needs it.
- `excludes` — whether a scan leaves the path out: the path, or a directory
  above it. A scan does not descend into an ignored directory, so a path
  below one is excluded even where an `!` line would rescue it.

---

## Client-server

### `runClientServerSetup(options?)`

Builds a hub and two clients over socket pairs, syncs a folder from one to the
other, and returns where it all is — a demo of the whole loop, and a smoke test.

### `interface ClientServerSetupOptions`

`{ baseDir?, treeKey? }` — where the two folders go, and the tree table.

### `interface ClientServerSetupResult`

`{ baseDir, folderA, folderB, contentB, cleanup }` — the two folders, what
arrived in the second, and `cleanup()`.

---

## Further reading

| | |
| --- | --- |
| [README.public.md](README.public.md) | install, production configuration, what each option costs, troubleshooting |
| [README.architecture.md](README.architecture.md) | the mechanism, and why each rule exists |
| [README.tests.md](README.tests.md) | what the suite proves, and what it cannot |
