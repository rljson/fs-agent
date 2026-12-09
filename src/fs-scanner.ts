// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { Bs, BsMem } from '@rljson/bs';

import { storeFileAsBlob } from './blob-io.ts';
import { accumulateStage } from './fs-stage-timings.ts';
import { compileIgnore, type IgnoreMatcher } from './fs-ignore.ts';
import { hip } from '@rljson/hash';
import { Json } from '@rljson/json';
import { Tree, TreeRef } from '@rljson/rljson';

import { FSWatcher, watch } from 'fs';
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'fs/promises';
import { dirname, join } from 'path';

/**
 * How often the safety rescan runs.
 *
 * It is the only thing that notices a write while the watcher is deaf — a
 * dropped native event, or a pause that was never resumed — so the interval is
 * the worst-case latency for those writes, not a background-maintenance knob.
 * Thirty seconds made a stuck node look broken rather than slow.
 *
 * Five seconds was blocked for months because shortening it made a
 * three-client delete test fail consistently, which read as "the rescan lands
 * inside a delete round trip and undoes the deletion". It does not: tracing
 * every sync trigger showed no push comes from the rescan at all. The interval
 * only shifted which bootstrap refs landed in a window where they were marked
 * received and never delivered, and that is fixed at its source. See
 * `doc/en/safety-rescan.md`.
 *
 * Overridable per deployment so a large or deep tree can back it off (the scan
 * is O(N), though {@link FsScanOptions.scanCachePath} makes a warm one cheap)
 * without a code change.
 */
/* v8 ignore start -- @preserve env-overridable interval */
const _envRescan = Number(process.env['RLJSON_FS_RESCAN_MS']);
export const SAFETY_RESCAN_INTERVAL_MS =
  Number.isFinite(_envRescan) && _envRescan > 0 ? _envRescan : 5_000;
/* v8 ignore stop -- @preserve */

/**
 * How long a pause must last before the safety rescan treats it as stuck and
 * reports through it.
 *
 * Longer than any restore takes, so ordinary loop-suppression is untouched;
 * short enough that a pause whose resume never arrives costs seconds, not
 * every write from then on.
 */
export const STUCK_PAUSE_MS = 15_000;

// .............................................................................
// Types
// .............................................................................

/**
 * Metadata stored in Tree.meta for file system nodes
 */
export interface FsNodeMeta extends Json {
  /** Node name (file or directory name) */
  name: string;
  /** Type of node */
  type: 'file' | 'directory';
  /** Relative path from scan root (the cross-client-stable content identity) */
  relativePath: string;
  /** File size in bytes (for files) */
  size?: number;
  /** Blob ID for file content (files only) */
  blobId?: string;
  /**
   * Absolute path — informational only, NOT part of the content identity.
   * Excluded from stored meta so tree refs are folder-independent (shared
   * across clients). Retained in the type for back-compat.
   */
  path?: string;
  /**
   * Last modified timestamp — NOT part of the content identity (environment-
   * specific). Excluded from stored meta so refs are mtime-independent.
   */
  mtime?: number;
}

/**
 * Tree structure with hash mapping
 */
export interface FsTree {
  /** Root tree hash */
  rootHash: TreeRef;
  /** Map of hash to tree node */
  trees: Map<TreeRef, Tree>;
}

/**
 * Type of file system change
 */
export type FsChangeType =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'safety-rescan';

/**
 * File system change event
 */
export interface FsChange {
  /** Type of change */
  type: FsChangeType;
  /** Path that changed (relative to scan root) */
  path: string;
  /** Tree node (for added/modified) */
  tree?: Tree;
}

/**
 * Callback for file system changes
 */
export type FsChangeCallback = (change: FsChange) => void | Promise<void>;

/**
 * Options for scanning
 */
/**
 * Default for {@link FsScanOptions.settleMs}.
 *
 * Matched to the agent's debounce: below it a scan can still catch a copy
 * mid-flight, and above it every new file pays latency for a hazard that is
 * already covered.
 */
export const DEFAULT_SETTLE_MS = 100;

/** How many of this process's own writes the scanner remembers. */
const OWN_WRITES_MAX = 10_000;

/**
 * The pauses, in ms, before the scanner opens a refused file again.
 *
 * Windows deletes a file in two steps: the deleting call opens the file, marks
 * it and closes it, and the name goes with the close. An open in between is
 * refused with EPERM, the code of a file another program holds. Taken for a
 * lock, the deleted file kept the version the last scan read — so its deletion
 * was never authored, and the next apply wrote it back (field defect F6). The
 * window lasts microseconds; a look after these pauses finds a deleted file
 * gone and a held one still refused. Seventy milliseconds in all, paid only
 * by a file that refuses.
 */
export const LOCK_RECHECK_MS: readonly number[] = [10, 20, 40];

/**
 * The format of a persisted scan cache. A cache of any other version is
 * discarded, and the next scan reads and stores every file once.
 *
 * A cached blobId is only worth reusing while the blob store still holds that
 * blob. Version 2 came with a blob store that keeps blobs as blocks in a new
 * layout: a node coming up with an older cache would announce blobs its store
 * no longer holds, and nobody could fetch them until each file changed again.
 */
export const SCAN_CACHE_VERSION = 2;

export interface FsScanOptions {
  /** Patterns to ignore (glob patterns) */
  ignore?: string[];
  /** Maximum depth to scan (undefined = unlimited) */
  maxDepth?: number;
  /** Follow symbolic links */
  followSymlinks?: boolean;
  /** Blob storage implementation (defaults to BsMem) */
  bs?: Bs;
  /**
   * Persist a path→(mtime, size, blobId) scan cache at this file path. When set,
   * a file whose mtime AND size are unchanged since the last scan is NOT re-read
   * or re-hashed — its cached `blobId` is reused. The cache is loaded once on the
   * first {@link FsScanner.scan} and re-written after every scan, so a RESTART
   * does not re-read the whole folder (a cold scan of an 80 GB catalog is ~48
   * min) and the periodic safety-rescan stays cheap. Requires a PERSISTENT blob
   * store (e.g. `@rljson/bs-fs`) — with an in-RAM store the cached blob is gone
   * after a restart. Omit to disable (default: full read+hash every scan).
   */
  scanCachePath?: string;
  /**
   * How long to wait before coming back for a file that was still being
   * written.
   *
   * A copy takes seconds, and for those seconds the file on disk is a PREFIX
   * of the real one. Reading it there produces a blob of the prefix, and a
   * blob is what gets announced — so the fleet is told a truncated file is the
   * complete state, and on every peer it then IS the complete state.
   *
   * Measured before this existed: a 2 MB file written in 8 slices was hashed
   * at 262 144 bytes, matching the field report exactly — *"eine große Datei
   * wird 0,3 Sekunden nach dem ersten Byte gelesen und als vollständiger Stand
   * an alle verteilt"*.
   *
   * The cost is latency: a new file waits this long before it can propagate.
   * Kept at the same order as the agent's debounce so it adds nothing a user
   * would notice, and a deferral schedules its own follow-up scan rather than
   * waiting for the five-second safety rescan.
   */
  settleMs?: number;
}

// .............................................................................
// FsScanner Class
// .............................................................................

/**
 * Scans and watches file system changes, extracting RLJSON tree structure
 */
export class FsScanner {
  private _rootPath: string;
  private _tree: FsTree | null = null;
  private _watcher: FSWatcher | null = null;
  private _changeCallbacks: FsChangeCallback[] = [];
  private _options: FsScanOptions;
  /**
   * The ignore list, compiled once.
   *
   * Compiled rather than re-read per entry because a scan of a production
   * catalogue asks this question once per file, and a glob is a regular
   * expression that should be built once. `fs-ignore.ts` carries the
   * compatibility rule that keeps every prefix pattern working.
   */
  private readonly _ignoreMatcher: IgnoreMatcher;
  private _bs: Bs;
  private _paused: boolean = false;
  private _missedChangesDuringPause: boolean = false;
  /** Periodic full-rescan timer that catches events the native watcher drops. */
  private _safetyTimer: ReturnType<typeof setInterval> | null = null;
  /** Whether a safety rescan is running; a tick meanwhile is skipped. */
  private _safetyRescanRunning = false;
  /** Files that could not be opened, reported once until they can be. */
  private readonly _locked = new Set<string>();
  /** When the current pause began, or null when not paused. */
  private _pausedAt: number | null = null;

  /** Releases a pause whose resume never arrived (see {@link pauseWatch}). */
  private _autoResumeTimer: ReturnType<typeof setTimeout> | null = null;

  /** Set by stopWatch() so a pending watcher reinstall / rescan bails out. */
  private _stopRequested: boolean = false;

  /** Path→content cache backing {@link FsScanOptions.scanCachePath} (unused when unset). */
  private _scanCachePath?: string;

  /**
   * Paths this scan refused to read because they were still being written.
   *
   * Counted so {@link scan} knows to come back, and reported so a folder that
   * never settles is diagnosable rather than mysteriously stale.
   */
  private _unsettledDuringScan: string[] = [];

  /**
   * When the scan now running began.
   *
   * A file whose timestamp is newer than this is still being written: the
   * bytes moved while this scan was in progress. See the gate in
   * {@link _scanDirectory}.
   */
  private _scanStartedAt = 0;

  /** When the pass that produced {@link tree} began; 0 before the first. */
  private _treeStartedAt = 0;

  /**
   * What the parts of the LAST scan cost, in milliseconds.
   *
   * Cleared at the start of every scan, so a reader always sees the cycle it
   * is asking about rather than a total that only ever grows. A part that
   * does not appear did not run — a scan over an unchanged folder stores no
   * blob, and reporting that as `0` would read as "instant" instead of "not
   * done".
   *
   * Fractional: one tree node hashes in well under a millisecond, and a
   * counter that rounded each node to an integer would stay at zero over a
   * hundred thousand of them.
   */
  private _stageMs: Record<string, number> = {};

  /**
   * Adds what one part of the scan just cost to {@link _stageMs}.
   * @param stage - The part's name, as {@link stageTimings} reports it.
   * @param startedAt - Its `performance.now()` reading from before the work.
   */
  private _accumulate(stage: string, startedAt: number): void {
    accumulateStage(this._stageMs, stage, startedAt);
  }

  /**
   * What each part of the last scan cost, in milliseconds.
   *
   * `push.scan` is the whole pass. `push.store` is reading a changed file and
   * handing its bytes to blob storage, `push.hash` is checksumming the tree
   * nodes that describe the folder; both lie INSIDE `push.scan`, and what the
   * three do not account for between them is walking the directories and
   * stat'ing their entries.
   */
  get stageTimings(): Readonly<Record<string, number>> {
    return { ...this._stageMs };
  }

  /**
   * Large files whose size this scanner has seen but not yet seen settle.
   *
   * path → the size observed last time. A file leaves the map the scan after
   * its size stops changing, which is when it is finally read. Bounded by the
   * number of large files being written at once, which is a handful.
   */
  private readonly _growing = new Map<string, number>();

  /** Pending follow-up scan for {@link _unsettledDuringScan}. */
  private _settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last-scan cache (loaded from disk); consulted to skip re-read/re-hash. */
  private _blobCache = new Map<
    string,
    { mtime: number; size: number; blobId: string }
  >();
  /** Cache rebuilt during the CURRENT scan; becomes `_blobCache` at the end (self-pruning). */
  private _nextBlobCache = new Map<
    string,
    { mtime: number; size: number; blobId: string }
  >();
  /** Ensures the persisted cache is read from disk only once. */
  private _cacheLoaded = false;

  /** Entries that vanished mid-scan, counted per {@link scan} for one summary. */
  private _vanishedDuringScan = 0;

  /** The scan pass running right now, if any. See {@link _scanAfterNow}. */
  private _activeScan: Promise<FsTree> | null = null;
  /**
   * Files this process wrote whole a moment ago — by an atomic rename — keyed
   * by relative path. See {@link noteWrite}.
   */
  private readonly _ownWrites = new Map<
    string,
    { blobId: string; size: number; mtime: number }
  >();

  /** The single follow-up pass everyone who arrived mid-scan is waiting on. */
  private _pendingScan: Promise<FsTree> | null = null;

  constructor(rootPath: string, options: FsScanOptions = {}) {
    this._rootPath = rootPath;
    this._options = {
      ignore: options.ignore || ['node_modules', '.git', 'dist', 'coverage'],
      maxDepth: options.maxDepth,
      followSymlinks: options.followSymlinks ?? false,
      bs: options.bs,
      scanCachePath: options.scanCachePath,
      settleMs: options.settleMs ?? DEFAULT_SETTLE_MS,
    };
    this._ignoreMatcher = compileIgnore(this._options.ignore);
    this._bs = options.bs || new BsMem();
    this._scanCachePath = options.scanCachePath;
  }

  /** The ignore list this scanner applies, in order, as it was given. */
  get ignore(): readonly string[] {
    return this._options.ignore as string[];
  }

  get tree(): FsTree | null {
    return this._tree;
  }

  /**
   * The files the last pass left out because they were not finished yet —
   * seen for the first time, or written to while it ran. A later pass reads
   * them once they settle.
   * @returns Relative paths, `/`-separated.
   */
  get deferred(): readonly string[] {
    return this._unsettledDuringScan;
  }

  /**
   * How long a file has to be quiet before a pass reads it.
   * @returns Milliseconds.
   */
  get settleMs(): number {
    return this._options.settleMs as number;
  }

  /**
   * When the pass that produced {@link tree} began — 0 before the first. A
   * caller that wrote to the folder tells from it whether that pass could have
   * read its write half-done.
   * @returns Epoch ms.
   */
  get treeStartedAt(): number {
    return this._treeStartedAt;
  }

  /**
   * The folder as it is now: a scan guaranteed to have STARTED after this
   * call, sharing one pass with anyone else asking meanwhile. What a caller
   * that acts on the folder must use — {@link tree} is the last pass, which
   * may have run while something was still writing.
   * @returns The tree.
   */
  scanFresh(): Promise<FsTree> {
    return this._scanAfterNow();
  }

  /**
   * Tells the scanner a file was just written whole by this process, with the
   * given content. The next scan takes it as written — never as a copy still
   * in progress, whatever its timestamp says. A file that changed since is
   * read as usual.
   *
   * Without it, a write in the second half of the millisecond a scan starts
   * in reads as "changed during this scan" — Node rounds an mtime to the
   * nearest millisecond, the scan's start is truncated — and the scan reused
   * the version BEFORE the write: measured as a receiver announcing the
   * previous save of a file it had just applied, which reverted the writer's
   * own copy.
   * @param relativePath - The file, `/`-separated.
   * @param blobId - Its content.
   * @param size - Its size as written.
   * @param mtime - Its mtime as written, ms.
   */
  noteWrite(
    relativePath: string,
    blobId: string,
    size: number,
    mtime: number,
  ): void {
    if (this._ownWrites.size >= OWN_WRITES_MAX) {
      this._ownWrites.delete(this._ownWrites.keys().next().value as string);
    }
    this._ownWrites.set(relativePath, { blobId, size, mtime });
  }

  /** Whether a watcher is currently installed. */
  get isWatching(): boolean {
    return this._watcher !== null;
  }

  get rootPath(): string {
    return this._rootPath;
  }

  get bs(): Bs {
    return this._bs;
  }

  async scan(): Promise<FsTree> {
    // `push.scan` is measured HERE rather than by the agent, because only the
    // scanner knows when a pass began — the agent is handed finished trees by
    // the watcher and never sees the start. Measured in a `finally` because
    // the walk has an early exit: a pass that lost entries returns the last
    // complete picture instead, and that pass still cost what it cost.
    const startedAt = performance.now();
    this._scanPerfStartedAt = startedAt;
    try {
      return await this._scanPass();
    } finally {
      this._stageMs['push.scan'] = performance.now() - startedAt;
    }
  }

  /**
   * When the pass now running began, on the monotonic clock.
   *
   * Separate from {@link _scanStartedAt}, which is a wall clock reading and is
   * compared against file mtimes. A duration must not be taken from a wall
   * clock: it moves when the machine syncs its time.
   */
  private _scanPerfStartedAt = 0;

  /** When the pass that produced {@link tree} began, on the monotonic clock. */
  private _treePerfStartedAt = 0;

  /**
   * When the pass that produced {@link tree} began, on the monotonic clock.
   *
   * What a push cycle is measured from: the scan that produced the tree being
   * authored, not whenever the agent happened to be constructed.
   */
  get treePerfStartedAt(): number {
    return this._treePerfStartedAt;
  }

  /** The body of {@link scan}, which times it. */
  private async _scanPass(): Promise<FsTree> {
    // Validate root path exists
    try {
      const stats = await stat(this._rootPath);
      if (!stats.isDirectory()) {
        throw new Error(
          `Root path "${this._rootPath}" exists but is not a directory`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `Root path "${this._rootPath}" does not exist. Cannot scan non-existent directory.`,
        );
      }
      /* v8 ignore start -- @preserve */
      throw new Error(
        `Cannot access root path "${this._rootPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    /* v8 ignore stop -- @preserve */

    // Load the persisted scan cache once, and start a fresh cache for this scan
    // (only files still present are re-added → the cache self-prunes deletions).
    if (this._scanCachePath) {
      await this._loadPersistedCache();
      this._nextBlobCache = new Map();
    }

    const trees = new Map<TreeRef, Tree>();
    this._vanishedDuringScan = 0;
    // Per-scan state, reset for EVERY scan — these first landed inside the
    // cache block above, which only runs when a cache FILE is configured.
    // `_scanStartedAt` left at 0 makes `mtime > scanStartedAt` true for every
    // file in existence, so the whole folder reads as "still being written"
    // and nothing is ever published. Twelve tests at once, which is at least a
    // loud way to fail.
    this._unsettledDuringScan = [];
    this._stageMs = {};
    this._scanStartedAt = Date.now();
    let rootTree;
    try {
      rootTree = await this._scanDirectory(this._rootPath, '.', 0, trees);
    } catch (error) {
      /* v8 ignore start -- @preserve */
      throw new Error(
        `Failed to scan directory "${this._rootPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    /* v8 ignore stop -- @preserve */

    // Hash root tree in place (content-addressed by JSON)
    const rootHashStartedAt = performance.now();
    hip(rootTree);
    this._accumulate('push.hash', rootHashStartedAt);
    const rootHashStr = rootTree._hash as string;

    /* v8 ignore if -- @preserve */
    if (!rootHashStr) {
      throw new Error(
        'Failed to generate hash for root tree. Tree structure may be invalid.',
      );
    }

    // One line per scan rather than one per entry: under real churn this is
    // routine, and a message per file would bury everything else.
    if (this._vanishedDuringScan > 0) {
      console.warn(
        `[fs-scanner] ${this._vanishedDuringScan} entr` +
          `${this._vanishedDuringScan === 1 ? 'y' : 'ies'} vanished during the ` +
          `scan of ${this._rootPath} — this scan is a partial picture`,
      );

      // A scan that skipped entries is NOT this folder's state. Tolerating a
      // vanished child keeps the walk alive, which is the point — but
      // publishing the result would trade a stalled watcher for something
      // worse: peers apply a tree as authoritative, so a file merely MISSED
      // reads as a file DELETED, on every other machine.
      //
      // Measured, not theorised: making the walk survive without this guard
      // turned a four-node concurrency scenario from green into two failures in
      // three runs, with the writer keeping its file and every peer losing it.
      //
      // So keep the last picture that WAS complete. Nothing is lost — the
      // safety rescan comes back within its interval, and the first scan that
      // completes cleanly reports the drift. The cache swap is skipped too: a
      // cache rebuilt from a partial walk would prune entries for files that
      // are still there.
      if (this._tree) {
        return this._tree;
      }
      // No previous picture — the very first scan. A partial tree beats
      // refusing to start; the same rescan settles it.
      console.warn(
        `[fs-scanner] no previous scan of ${this._rootPath} to fall back on — ` +
          `starting from the partial one`,
      );
    }

    // Add the root tree to the map
    trees.set(rootHashStr, rootTree);

    this._tree = {
      rootHash: rootHashStr,
      trees,
    };
    this._treeStartedAt = this._scanStartedAt;
    this._treePerfStartedAt = this._scanPerfStartedAt;

    // A file this scan would not read has to be come back for, or it waits on
    // the five-second safety rescan — which turns a 300 ms settle window into
    // seconds of latency for every new file, and sync latency is already a
    // complaint. One timer per scan, replacing any still pending.
    if (this._unsettledDuringScan.length > 0) {
      const waiting = [...this._unsettledDuringScan];
      // NOT rescheduled if one is already pending.
      //
      // Clearing and re-arming it on every scan looks like the obvious thing
      // and starves the files it exists for: a folder written to steadily —
      // one file every 300 ms, which is an ordinary burst — defers something
      // on every scan, pushes the timer out every time, and the follow-up
      // never fires at all. Measured as a peer that never received the FIRST
      // file of a burst while the writer kept going.
      if (this._settleTimer === null) {
        this._settleTimer = setTimeout(() => {
          this._settleTimer = null;
          /* v8 ignore next -- @preserve a stopped scanner has nobody to tell */
          if (this._stopRequested) return;
          // A SCAN, not just a notification. The agent's push reads
          // `scanner.tree` rather than scanning itself — scanning is the
          // watcher handler's job — so telling it about a change without
          // re-reading the folder hands it the very tree that left the file out.
          // Measured: the deferral worked and the finished file was then never
          // hashed at all.
          void this._rescanAfterSettle(waiting[0]);
        }, (this._options.settleMs as number) + 50);
        this._settleTimer.unref?.();
      }
    }

    // Swap in the freshly-built cache; persist it only if asked.
    //
    // The SWAP is unconditional and the PERSIST is not, because they serve
    // different callers: `knownFile` answers "what did I last see on disk",
    // which every agent needs, while persistence only saves re-reading across
    // a restart. Gating the swap on the persistence option meant the first
    // was silently unavailable unless the second had been configured.
    this._blobCache = this._nextBlobCache;
    if (this._scanCachePath) {
      await this._persistCache();
    }

    return this._tree;
  }

  private async _scanDirectory(
    absolutePath: string,
    relativePath: string,
    depth: number,
    trees: Map<TreeRef, Tree>,
  ): Promise<Tree> {
    const entries = await readdir(absolutePath, { withFileTypes: true });
    const childTrees: Tree[] = [];
    const childRefs: TreeRef[] = [];

    for (const entry of entries) {
      const childPath = join(absolutePath, entry.name);
      const childRelPath =
        relativePath === '.' ? entry.name : `${relativePath}/${entry.name}`;

      // THE RELATIVE PATH, not the bare name. A pattern with a `/` in it —
      // `logs/*.txt`, `build/`, `**/tmp` — can never match a basename, so
      // testing `entry.name` here is why a path pattern had no effect even
      // after the matcher understood one.
      if (this._shouldIgnorePath(childRelPath, entry.isDirectory())) {
        continue;
      }

      if (entry.isSymbolicLink() && !this._options.followSymlinks) {
        continue;
      }

      // Check max depth before processing children
      if (
        this._options.maxDepth !== undefined &&
        depth >= this._options.maxDepth
      ) {
        continue;
      }

      // Everything from here on can fail because the entry stopped existing
      // between `readdir` naming it and this loop reaching it — the `stat`,
      // the `readFile`, or the `readdir` inside a recursive descent. One
      // vanished child used to abort the entire scan, and with it the watcher
      // that depends on it: a folder under active churn could stop syncing
      // altogether. Skip the child, keep the scan.
      try {
        const childStats = await stat(childPath);
        /* v8 ignore else -- @preserve */
        if (entry.isDirectory()) {
          // Recursively scan directory
          const childTree = await this._scanDirectory(
            childPath,
            childRelPath,
            depth + 1,
            trees,
          );
          childTrees.push(childTree);

          // Hash directory tree node in place (JSON hash, NOT stored in Bs)
          const dirHashStartedAt = performance.now();
          hip(childTree);
          this._accumulate('push.hash', dirHashStartedAt);
          const childHashStr = childTree._hash as string;

          // Add child tree to map
          trees.set(childHashStr, childTree);
          childRefs.push(childHashStr);
        } else if (entry.isFile()) {
          /* v8 ignore else -- @preserve */
          const mtimeMs = childStats.mtime.getTime();

          // Is this file still being written?
          //
          // A copy takes seconds, and during them the file is a PREFIX of
          // itself. Hashing that produces a blob of the prefix, which is what
          // gets announced — so every peer is told a truncated file is the
          // finished one. Measured: a 2 MB file written in slices was hashed
          // at 262 144 bytes.
          //
          // What happens instead is deliberately NOT "omit it": omitting a
          // path peers already hold reads as a DELETION, and a user saving
          // over a document would have it deleted everywhere. So the previous
          // scan's node is reused — the change simply has not happened yet as
          // far as the network is concerned — and only a file nobody has ever
          // seen is left out.
          //
          // A file that never settles (something appended to continuously)
          // therefore stops updating while everything else in the folder keeps
          // syncing. That is the right way round, and it is why this does not
          // mark the whole scan partial the way a vanished entry does.
          // CHANGED SINCE THIS SCAN BEGAN — which is the question, and it
          // took three attempts to ask it properly.
          //
          // Asking "is the file younger than N milliseconds" seemed
          // equivalent and is not. It delays every newly written file by N
          // whether or not anything is still writing it, and whether it
          // delays one depends on a race: the first scan either runs before
          // the watcher is attached, and reads the file, or after it, and
          // defers it. Same folder, same file, two outcomes. Twenty tests
          // moved around under it before that was clear.
          //
          // A file still being copied writes continuously, so its timestamp
          // moves past the moment this scan started. A file that was written
          // and closed does not. That distinction needs no window, has no
          // latency, and cannot race — and it is the first half of the rule
          // the register asks for, the second being the re-check after the
          // read below.
          //
          // Still not while PAUSED: a pause means this agent is writing the
          // folder itself, every file a restore just wrote looks fresh, and
          // deferring those made the post-restore scan reuse PRE-restore
          // nodes — re-deriving a ref for a state the folder had left, which
          // is exactly what takes a node out of the ancestry conversation and
          // gets its deletions refused everywhere. A restore needs no
          // protection here anyway: it writes to a temp file and renames, so
          // its files are never visible partial.
          // Is a large file still GROWING, scan over scan?
          //
          // The free half of the rule — "did it change while this scan ran" —
          // misses a writer whose gaps are wider than one read. Asking
          // instead whether the SIZE has stopped moving needs no timer and no
          // guess about how fast a copy writes: a file is read once its size
          // has been seen twice unchanged.
          //
          // Only for large files, because that is where the hazard is and
          // where the cost is affordable. A document somebody saves is written
          // in one operation and goes out as fast as it ever did; a
          // multi-megabyte copy waits one extra scan, and the alternative for
          // it is being published truncated and *"dort gilt sie als gültig"*.
          // A timestamp in the FUTURE is not evidence of anything.
          //
          // Both halves of the settle rule compare the file's mtime to a
          // moment of this machine's own clock, and both read a future
          // timestamp as "touched just now": `mtime > scanStartedAt` is
          // permanently true and `now - mtime` is negative, so the file is
          // deferred on every scan and NEVER published. Measured: a file dated
          // one day ahead was invisible to the tree for good.
          //
          // That is not exotic. Clock skew between these machines is a known
          // problem in its own right (`the weakness register` F7/S3/M6 —
          // the host application lets a machine take its time from the BIOS
          // clock alone), an archive can
          // carry any timestamp it likes, and a file copied from a machine
          // running fast arrives dated ahead. None of those is a file being
          // written, so none of them may be held back.
          // Written whole by this process a moment ago: not a copy in
          // progress, and not to be read as the version before it.
          const written = this._ownWrites.get(childRelPath);
          const ownWrite =
            written !== undefined &&
            written.size === childStats.size &&
            Math.abs(written.mtime - mtimeMs) < 1;
          if (written !== undefined && !ownWrite) {
            this._ownWrites.delete(childRelPath);
          }

          const now = Date.now();
          const inTheFuture = mtimeMs > now;
          const seen = this._growing.get(childRelPath);
          const growing = seen !== undefined && seen !== childStats.size;

          // A file this scanner has never completed a scan with, and for which
          // it has not recorded a size either.
          //
          // This is the only condition that can catch the FIRST sight of a
          // copy in progress, and the growth check above cannot: a file on its
          // way to 24 MB is 512 KB at some point, so no size threshold
          // excludes it and no second observation exists yet. It is also the
          // only half that costs anything — a newly seen file is published one
          // scan later than it otherwise would be.
          //
          // Worth it: without it a large copy is announced truncated and
          // *"dort gilt sie als gültig"* on every peer — `the weakness register`
          // D3, rated kritisch. A file being MODIFIED pays nothing, because
          // the last scan knew it; only the first sight of a new one waits.
          //
          // Two signals, and the file waits if EITHER fires. Each one alone
          // has a hole the other covers.
          //
          // `touchedJustNow` — a timestamp inside `settleMs` — is the strong
          // one while a copy is actually writing: its mtime keeps moving, so
          // the file is deferred scan after scan for as long as the writing
          // lasts. Its hole is a writer that STALLS longer than the window. A
          // loaded machine, a slow disk or a network share can stall one
          // `fsync` past 100 ms, and the file is then seen "cold" — a
          // timestamp that looks finished, a size that has not moved since the
          // last scan — and published truncated. Measured at roughly one run
          // in ten of `fs-clock-skew.spec.ts`.
          //
          // `seen === undefined` covers that hole with no clock term at all:
          // the very first sight of a file this scanner has never read waits
          // once, whatever its timestamp says. It terminates through
          // `_growing` rather than through a window — the first sight records
          // the size, so the next scan has `seen !== undefined` and reads the
          // file if its size has stopped moving.
          //
          // Neither replaces the other. Dropping the window and keeping only
          // the first sight was measured too, and it is WORSE: it leaves a
          // copy in progress with only the size comparison to protect it, and
          // one stalled `fsync` between two scans then reads the file. Three
          // truncated hashes of a 24 MB copy in one run, where the union gives
          // none.
          const neverRead = !this._blobCache.has(childRelPath);
          const touchedJustNow =
            !inTheFuture &&
            now - mtimeMs < (this._options.settleMs as number);
          const firstSight = neverRead && (touchedJustNow || seen === undefined);

          if (!ownWrite && (growing || firstSight)) {
            this._growing.set(childRelPath, childStats.size);
          } else {
            this._growing.delete(childRelPath);
          }

          // And only while WATCHING. A deferral is a promise to come back, and
          // only a watching scanner can keep it: a one-shot `extract()` or
          // `storeInDb()` has no follow-up scan and no next event, so
          // deferring there does not delay a file, it drops one. `extract()`
          // is public API, and without this it returned a tree with the
          // caller's fresh files missing — twice, because the guard was lost
          // again when the predicate changed.
          //
          // "Changed while this scan ran" over-reaches by up to half a
          // millisecond: Node rounds an mtime to the NEAREST millisecond and
          // `Date.now()` truncates, so a write in the second half of the
          // millisecond the scan started in reads as after the start even when
          // it finished before. For a save that costs one follow-up scan. For
          // the agent's own apply it was the version before the apply going
          // back out as an edit — hence `ownWrite`, see `noteWrite`.
          if (
            !ownWrite &&
            this._watcher !== null &&
            !this._paused &&
            ((mtimeMs > this._scanStartedAt && !inTheFuture) ||
              growing ||
              firstSight)
          ) {
            this._unsettledDuringScan.push(childRelPath);
            this._reuse(childRelPath, trees, childTrees, childRefs);
            continue;
          }

          // Scan cache: if this file's mtime AND size are unchanged since the last
          // scan, reuse its cached blobId instead of re-reading + re-hashing the
          // content. (mtime+size is the rsync-style heuristic; a same-size edit
          // within the same mtime tick is not detected — acceptable in practice.)
          const cached = this._scanCachePath
            ? this._blobCache.get(childRelPath)
            : undefined;

          let blobId: string;
          if (ownWrite) {
            blobId = (written as { blobId: string }).blobId;
          } else if (
            cached &&
            cached.mtime === mtimeMs &&
            cached.size === childStats.size
          ) {
            blobId = cached.blobId;
          } else {
            // Store ONLY file content in blob storage (NOT tree node).
            //
            // Opened rather than read: the open is where a vanished file
            // announces itself, and holding the descriptor means the transfer
            // that follows cannot be truncated by a delete. Large files then
            // stream off that handle — see `storeFileAsBlob`.
            let handle;
            try {
              handle = await FsScanner._openToRead(childPath);
            } catch (error) {
              // A file deleted between stat and read is the same race as one
              // deleted before the stat — rethrow it unwrapped so the per-entry
              // handler can recognise and skip it, rather than burying the code
              // in a message string and killing the whole scan.
              if (FsScanner._isVanished(error)) throw error;
              // Locked — Windows refuses to open a file while a program
              // copies or holds it. Failing the scan for it stopped every
              // other change of the folder for as long as the copy ran. It
              // keeps the version the last scan read, and is read again by
              // the next scan: the watcher event of the copy closing it, or
              // the safety rescan. Not a deferral that comes back after
              // `settleMs`: a file a program keeps open for hours would
              // rescan the folder several times a second.
              if (this._watcher !== null && FsScanner._isLocked(error)) {
                this._reportLocked(childRelPath, error);
                this._keepPrevious(childRelPath, trees, childTrees, childRefs);
                continue;
              }
              throw new Error(
                `Failed to read file "${childRelPath}": ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            this._locked.delete(childRelPath);

            let blobProps;
            // Timed as `push.store`, summed over every file this scan reads:
            // the bytes off the disk, their checksum, and the write into blob
            // storage. On a folder whose files barely change this stays near
            // zero while `push.scan` does not — which is the difference
            // between a slow disk and a large directory tree.
            const storeStartedAt = performance.now();
            try {
              blobProps = await storeFileAsBlob(
                this._bs,
                handle,
                childStats.size,
              );
            } catch (error) {
              throw new Error(
                `Failed to store blob for file "${childRelPath}": ${error instanceof Error ? error.message : String(error)}`,
              );
            } finally {
              // Must run: a store that threw half-way leaves the handle open,
              // and a scan over a large tree would leak one descriptor per
              // failure until it ran out. Bare, because `readableWebStream`
              // closes the handle itself once the stream is fully read and a
              // second close resolves rather than throwing.
              await handle.close();
              // In the `finally`, so a file that failed to store still shows
              // what it cost: a store that throws after a long read is
              // exactly the case a reader needs to see.
              this._accumulate('push.store', storeStartedAt);
            }

            if (!blobProps || !blobProps.blobId) {
              throw new Error(
                `Blob storage returned invalid blobId for file "${childRelPath}"`,
              );
            }
            blobId = blobProps.blobId;
          }

          // And re-checked AFTER the read, because the settle window above
          // only proves the file was quiet when the scan REACHED it. A write
          // that lands while the bytes are being read leaves this scan holding
          // a prefix with nothing to show it — so the file is stat'd again,
          // and a changed size or timestamp means what was just hashed is not
          // what is on disk. Second half of the same rule, and the cheaper
          // half: one extra stat, only for files actually read.
          const after = await stat(childPath).catch(
            /* v8 ignore next -- @preserve a vanished file already threw above */
            () => undefined,
          );
          /* v8 ignore else -- @preserve */
          if (
            !this._paused &&
            (after === undefined ||
              after.size !== childStats.size ||
              after.mtime.getTime() !== mtimeMs)
          ) {
            this._reuse(childRelPath, trees, childTrees, childRefs);
            continue;
          }

          // Recorded unconditionally, not only when a scan cache is being
          // PERSISTED. Two consumers want it for different reasons: the
          // persisted cache skips re-reading unchanged files across restarts,
          // and `FsAgent` needs to know what it last saw on disk to decide
          // whether a restore can skip a write. The second is what keeps an
          // 80 GB catalogue from being rewritten on every sync, and tying it
          // to the first meant it silently did not apply unless the caller
          // had asked for persistence.
          this._nextBlobCache.set(childRelPath, {
            mtime: mtimeMs,
            size: childStats.size,
            blobId,
          });

          const fileMeta: FsNodeMeta = {
            name: entry.name,
            type: 'file',
            relativePath: childRelPath,
            size: childStats.size,
            // NO mtime, and no absolute `path` — see {@link FsNodeMeta}, which
            // has documented both as excluded from the content identity all
            // along. `path` was; mtime was not, and the gap is what made a
            // node's deletions refusable by everybody.
            //
            // A tree ref is meant to be a SHARED IDENTITY: the same bytes give
            // the same ref on every machine, which is what lets a receiver
            // check a sender's claimed ancestry. mtime breaks that for any
            // file created independently rather than restored — the same
            // document saved on two machines, a seeded fixture, a folder
            // copied to two laptops — and it breaks it at MILLISECOND
            // granularity, which is far finer than anything a user does.
            // Measured on four nodes: one `keeper.txt`, written by a loop, held
            // `…104.2852`, `…104.4375` and `…104.5483` on disk, and
            // `stats.mtime.getTime()` truncates — so which side of a
            // millisecond boundary a write landed on decided the folder's ref.
            //
            // A node whose ref disagrees with its peers' for identical content
            // is out of the ancestry conversation: it announces parents nobody
            // can be in, so every deletion it sends is refused by everybody.
            // That is the register's most-reproduced entry, and a directory
            // removal is what makes it
            // visible because it returns a folder to a state whose ref must
            // still agree. Measured: 10 of 10 on the four-node directory
            // deletion with mtime out, 8 of 10 with it in.
            //
            // The cost is real and accepted: a restored file carries the time
            // it arrived, not the time the author saved it. Timestamps still
            // round-trip for a tree that carries them (the restore honours
            // `meta.mtime` when a peer sends one), and this agent keeps every
            // mtime it observes in the scan cache, where the skip-a-write
            // optimisation needs it. What is given up is propagating the
            // author's clock, and no part of sync correctness depends on it.
            blobId, // Link to content in Bs
          };

          const fileTree: Tree = {
            id: entry.name,
            isParent: false,
            meta: fileMeta,
            children: null,
          };

          childTrees.push(fileTree);

          // Hash file tree node in place (JSON hash, NOT stored in Bs)
          const fileHashStartedAt = performance.now();
          hip(fileTree);
          this._accumulate('push.hash', fileHashStartedAt);
          const fileTreeHashStr = fileTree._hash as string;

          // Add file tree to map
          trees.set(fileTreeHashStr, fileTree);
          childRefs.push(fileTreeHashStr);
        }
      } catch (error) {
        if (!FsScanner._isVanished(error)) throw error;
        this._vanishedDuringScan++;
        continue;
      }
    }

    // Create directory tree node. The root's name is normalised to '.' (the
    // mount-point folder name is environment-specific and would otherwise make
    // the root hash folder-dependent, breaking shared cross-client refs).
    // `split` always yields a last segment, and a relative path built here
    // never ends in a separator, so the name is never empty.
    const dirName =
      relativePath === '.' ? '.' : (relativePath.split('/').pop() as string);

    const dirMeta: FsNodeMeta = {
      name: dirName,
      type: 'directory',
      relativePath,
    };

    // SORTED, and that is a correctness property rather than tidiness.
    //
    // `readdir` above is not ordered, and the order it happens to return is a
    // property of the filesystem, not of the folder. The tree ref hashes this
    // array; `_getFileContentMap` does not. So two machines holding
    // byte-identical content could derive DIFFERENT refs for it — and the
    // divergence signal, which every repair decision is built on, would say
    // they disagree when they do not.
    //
    // measured on a real fleet: after a forced 40 s partition both machines held 38
    // identical files with identical hashes, and one reported `diverged: true`
    // for over eight minutes across six merge repairs, logging "equivalent
    // content, skipping restore" every time. The apply path correctly saw
    // nothing to transfer; the anti-entropy correctly saw two refs; neither was
    // wrong. See `README.architecture.md`, "One Folder, One Ref", and
    // `test/fs-ref-vs-content.spec.ts`.
    //
    // Sorting makes the ref a function of CONTENT alone, which is what a
    // content hash was always supposed to be.
    const dirTree: Tree = {
      id: dirName,
      isParent: childRefs.length > 0,
      meta: dirMeta,
      children: childRefs.length > 0 ? [...childRefs].sort() : null,
    };

    return dirTree;
  }

  /**
   * Load the persisted scan cache from {@link FsScanOptions.scanCachePath} once.
   * A missing or corrupt cache file is tolerated (the scan just starts cold).
   */
  private async _loadPersistedCache(): Promise<void> {
    if (this._cacheLoaded) return;
    this._cacheLoaded = true;
    /* v8 ignore next -- @preserve: only called when scanCachePath is set */
    if (!this._scanCachePath) return;
    try {
      const raw = await readFile(this._scanCachePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        version?: number;
        entries?: [string, { mtime: number; size: number; blobId: string }][];
      };
      if (
        parsed.version === SCAN_CACHE_VERSION &&
        Array.isArray(parsed.entries)
      ) {
        this._blobCache = new Map(parsed.entries);
      }
    } catch {
      // No cache yet, or unreadable/corrupt → start from an empty cache.
    }
  }

  /**
   * Write the current scan cache to {@link FsScanOptions.scanCachePath} atomically
   * (temp + rename). Best-effort: a failed cache write never fails the scan.
   */
  private async _persistCache(): Promise<void> {
    /* v8 ignore next -- @preserve: only called when scanCachePath is set */
    if (!this._scanCachePath) return;
    const body = JSON.stringify({
      version: SCAN_CACHE_VERSION,
      entries: [...this._blobCache.entries()],
    });
    const tmp = `${this._scanCachePath}.${Date.now().toString(36)}.tmp`;
    /* v8 ignore start -- @preserve: cache persistence is best-effort; a write
       failure (e.g. read-only dir) must never fail the scan itself. */
    try {
      await mkdir(dirname(this._scanCachePath), { recursive: true });
      await writeFile(tmp, body);
      await rename(tmp, this._scanCachePath);
    } catch {
      // ignore — the next scan simply re-reads and re-writes the cache.
    }
    /* v8 ignore stop */
  }

  /**
   * Whether a watcher event's path should be ignored.
   *
   * `fs.watch` in recursive mode reports a path RELATIVE TO THE ROOT
   * (`sub/dir/.fsagent-tmp-abc`), while the ignore patterns are basenames.
   * The matcher tested a basename only, so a nested match never fired:
   * every atomic write the agent itself makes during a restore came back as a
   * change event, each event triggered a scan, and the debounce that batches a
   * push was reset before it could fire.
   *
   * Measured on a large production folder: after a 3 642-file restore the watcher
   * reported the SAME newly added file nine times and the agent never emitted a
   * ref for it — `[fs] added: …/probe-….txt` nine times, no `sync:out`. The
   * file did not fail to arrive; it was never sent.
   *
   * Every segment is tested, because the pattern may match a directory as
   * easily as a file.
   * @param relativePath - Path as the watcher reports it.
   * @param isDirectory - Whether the path is a directory, when the caller
   *   knows. A directory-only pattern (`build/`) needs it; the watcher cannot
   *   say, and not knowing never widens what is ignored.
   * @returns True when the ignore list covers this path.
   */
  private _shouldIgnorePath(
    relativePath: string,
    isDirectory?: boolean,
  ): boolean {
    return this._ignoreMatcher.ignores(relativePath, isDirectory);
  }

  /**
   * Whether the sync never sees a path: the ignore list, as the scan applies
   * it.
   * @param relativePath - Relative to the root, either separator.
   * @param isDirectory - Whether the path is a directory, when known.
   * @returns `true` when no tree of this folder can hold the path.
   */
  ignores(relativePath: string, isDirectory?: boolean): boolean {
    return this._shouldIgnorePath(relativePath, isDirectory);
  }

  /**
   * Whether a scan leaves a path out: the path, or a directory above it — see
   * {@link IgnoreMatcher.excludes}.
   * @param relativePath - Relative to the root, either separator.
   * @param isDirectory - Whether the path is a directory.
   * @returns `true` when no scan of this folder holds the path.
   */
  excludes(relativePath: string, isDirectory: boolean): boolean {
    return this._ignoreMatcher.excludes(relativePath, isDirectory);
  }

  async watch(): Promise<void> {
    if (this._watcher) {
      throw new Error('Already watching. Call stopWatch() first.');
    }
    /* v8 ignore next -- @preserve */
    if (!this._tree) {
      await this.scan();
    }
    /* v8 ignore start -- @preserve native watcher wiring is not unit-testable */
    const onEvent = async (eventType: string, filename: string | null) => {
      if (!filename) return;
      if (this._shouldIgnorePath(filename)) {
        return;
      }
      await this._handleFileChange(eventType, filename);
    };
    // Native fs.watch on Windows surfaces EPERM/ENOBUFS via 'error' when its
    // internal change buffer overflows under a burst (renaming a whole folder,
    // antivirus rescan). The handle is dead at that point — close and reinstall
    // a fresh watcher; events lost in the gap are recovered by the safety scan.
    //
    // Windows-only: on Linux inotify this error path can fire spuriously under a
    // write burst and reinstall the watcher, opening a brief gap that drops a
    // genuine change. The periodic safety rescan below covers all platforms.
    const onError = (err: unknown): void => {
      console.warn(
        `[fs-scanner] watcher error: ${FsScanner._errMessage(err)} — reinstalling`,
      );
      try {
        this._watcher?.close();
      } catch {
        // already closed
      }
      this._watcher = null;
      setTimeout(() => {
        if (this._stopRequested) return;
        try {
          this._watcher = watch(this._rootPath, { recursive: true }, onEvent);
          if (FsScanner._isWindows) this._watcher.on('error', onError);
        } catch (e) {
          console.warn(
            `[fs-scanner] watcher reinstall failed: ${FsScanner._errMessage(e)}`,
          );
        }
      }, 500);
    };
    this._stopRequested = false;
    this._watcher = watch(this._rootPath, { recursive: true }, onEvent);
    this._watcher.on(
      'error',
      FsScanner._isWindows ? onError : FsScanner._onWatchError,
    );
    /* v8 ignore stop -- @preserve */

    // Periodic safety net: native fs.watch drops events under burst load
    // (especially Windows ReadDirectoryChangesW). A periodic full rescan +
    // notify catches drift the watcher missed.
    /* v8 ignore next -- @preserve stopWatch clears the timer with the watcher, so it is always null here */
    if (!this._safetyTimer) {
      this._safetyTimer = setInterval(() => {
        /* v8 ignore next -- @preserve timer firing is exercised via _runSafetyRescan */
        void this._runSafetyRescan();
      }, SAFETY_RESCAN_INTERVAL_MS);
      this._safetyTimer.unref?.();
    }
  }

  /**
   * One safety-rescan pass: rescans the tree and, if its content differs from
   * the previous scan (the native watcher dropped an event), emits a sync
   * notification so syncToDb reconciles the drift. Paused/stopped scanners and
   * scan failures are no-ops.
   */
  /**
   * Re-reads the folder once a file this scan would not read has settled.
   *
   * Through the coalescer, like the safety rescan, so a settle landing inside
   * a burst does not add a whole extra pass. Notifies unconditionally: the
   * caller already knows something was deferred, and the point is to get the
   * file out now rather than on the five-second rescan.
   * @param path - The path that was deferred, for the change event.
   */
  /**
   * Carries a file's PREVIOUS node into the scan being built, because the file
   * on disk right now is still being written.
   *
   * A path simply left out of a tree reads as a DELETION to every peer that
   * holds it, so a user saving over a document would have it deleted
   * everywhere. Reusing the last node says the truthful thing instead: as far
   * as the network is concerned this change has not happened yet.
   *
   * A file nobody has ever seen has no previous node and IS left out, which is
   * correct — it cannot be a deletion of something no peer holds.
   *
   * The node must go into `trees` as well as into the parent's children. It is
   * the kind of thing that looks redundant and is not: leaving it out gave the
   * root a child hash with no node behind it, and the whole folder came out
   * empty.
   * @param relativePath - The deferred path.
   * @param trees - The node map this scan is building.
   * @param childTrees - The parent's child nodes.
   * @param childRefs - The parent's child hashes.
   */
  private _reuse(
    relativePath: string,
    trees: Map<string, Tree>,
    childTrees: Tree[],
    childRefs: string[],
  ): void {
    this._unsettledDuringScan.push(relativePath);
    this._keepPrevious(relativePath, trees, childTrees, childRefs);
  }

  /**
   * Puts the node the last scan had for a path into this scan's tree, when
   * there was one.
   * @param relativePath - The path.
   * @param trees - The tree map being built.
   * @param childTrees - The parent's child nodes.
   * @param childRefs - The parent's child hashes.
   */
  private _keepPrevious(
    relativePath: string,
    trees: Map<string, Tree>,
    childTrees: Tree[],
    childRefs: string[],
  ): void {
    const previous = this.getTreeByPath(relativePath);
    if (!previous) return;
    const hash = previous._hash as string;
    trees.set(hash, previous);
    childTrees.push(previous);
    childRefs.push(hash);
    const known = this._blobCache.get(relativePath);
    /* v8 ignore else -- @preserve a node in the last tree was cached with it */
    if (known) this._nextBlobCache.set(relativePath, known);
  }

  private async _rescanAfterSettle(path: string): Promise<void> {
    /* v8 ignore next -- @preserve a scanner stopped between the timer and here */
    if (this._stopRequested) return;
    try {
      await this._scanAfterNow();
      /* v8 ignore next -- @preserve defensive: stop racing the scan */
      if (this._stopRequested) return;
      await this._notifyChange({ type: 'modified', path });
      /* v8 ignore start -- @preserve the folder went away under a settled file */
    } catch (err) {
      console.warn(
        `[fs-scanner] settle rescan failed: ${FsScanner._errMessage(err)}`,
      );
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Runs one safety rescan, unless one is still running.
   *
   * The timer fires every {@link SAFETY_RESCAN_INTERVAL_MS} whatever a scan
   * costs, and a scan that waits on a large file being copied takes far
   * longer. Every tick then joined the same scan and, when it ended, each
   * reported the same drift — seven times in one millisecond on the lab
   * during a 400 MB copy, and seven notifications for one change. The tick
   * that finds a rescan running is covered by it.
   */
  private async _runSafetyRescan(): Promise<void> {
    if (this._safetyRescanRunning) return;
    this._safetyRescanRunning = true;
    try {
      await this._safetyRescan();
    } finally {
      this._safetyRescanRunning = false;
    }
  }

  private async _safetyRescan(): Promise<void> {
    // Gated on the pause looking STUCK, not on the pause itself. A stuck pause
    // is what this exists to recover from — but scanning during a legitimate
    // restore pause mutates `_tree` underneath the restore, which broke delete
    // propagation intermittently until the threshold was applied here too.
    if (this._stopRequested) return;
    if (this._paused && !this._pauseLooksStuck({ type: 'safety-rescan', path: '.' })) {
      return;
    }
    /* v8 ignore next -- @preserve _tree is set before the timer ever fires */
    const prevKey = this._tree ? this._safetyContentKey(this._tree) : null;
    try {
      // Through the coalescer too: a rescan landing in the middle of a burst
      // would otherwise add a full extra pass to a folder already scanning.
      await this._scanAfterNow();
    } catch (err) {
      console.warn(
        `[fs-scanner] safety rescan failed: ${FsScanner._errMessage(err)}`,
      );
      return;
    }
    /* v8 ignore next -- @preserve defensive: stop racing the scan */
    if (this._stopRequested) return;
    /* v8 ignore next -- @preserve scan() always sets _tree on success */
    const nextKey = this._tree ? this._safetyContentKey(this._tree) : null;
    if (prevKey !== nextKey) {
      console.warn(
        `[fs-scanner] safety rescan detected drift on ${this._rootPath} — notifying`,
      );
      await this._notifyChange({ type: 'safety-rescan', path: '.' });
    }
  }

  /**
   * Path+blobId content fingerprint used by the safety rescan to detect drift
   * the native watcher missed (mtime-independent, same idea as the agent's
   * content key but local to the scanner).
   * @param tree - The tree to fingerprint
   * @returns A stable content key
   */
  private _safetyContentKey(tree: FsTree): string {
    const parts: string[] = [];
    for (const [, node] of tree.trees) {
      const meta = node.meta as FsNodeMeta | null;
      /* v8 ignore next -- @preserve scanned nodes always carry meta */
      if (!meta) continue;
      if (meta.type === 'file') {
        /* v8 ignore next -- @preserve scanned files always carry a blobId */
        parts.push(`${meta.relativePath}:${meta.blobId ?? ''}`);
      } else if (meta.type === 'directory' && meta.relativePath !== '.') {
        parts.push(`d:${meta.relativePath}`);
      }
    }
    parts.sort();
    return parts.join('\n');
  }

  /**
   * Extracts a readable message from a thrown value.
   * @param err - The caught value
   * @returns A message string
   */
  /**
   * What a watcher error does off Windows: nothing that could crash.
   *
   * An FSWatcher with no `'error'` listener throws what it emits, and Node's
   * recursive watcher on Linux emits ENOENT when a directory is deleted while
   * it walks it — the agent died of a user deleting a nested folder. There is
   * nothing to reinstall: the watcher stays, and the safety rescan picks up
   * whatever it missed. Anything other than a vanished directory is said.
   * @param err - The error the watcher emitted.
   */
  private static _onWatchError(err: unknown): void {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') return;
    console.warn(`[fs-scanner] watcher error: ${FsScanner._errMessage(err)}`);
  }

  private static _errMessage(err: unknown): string {
    /* v8 ignore next -- @preserve non-Error throws are defensive */
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * Whether a caught value is a "no longer there" filesystem error.
   *
   * A scan walks a directory that is still being written to. `readdir` returns
   * a name, and by the time the entry is `stat`ed, read, or descended into it
   * can be gone — a save-and-rename editor, a build tool, a peer applying a
   * deletion. That is ordinary, not exceptional.
   * @param err - The caught value.
   * @returns `true` for ENOENT / ENOTDIR.
   */
  /**
   * Whether an open failed because the file is held by another program, or
   * may not be read: Windows answers a copy in progress with EBUSY.
   * @param err - What the open threw.
   * @returns True for EBUSY, EPERM and EACCES.
   */
  private static _isLocked(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
  }

  /**
   * Opens a file to read it, and opens it again after each of
   * {@link LOCK_RECHECK_MS} while it is refused as held.
   *
   * A file refused because it is being deleted is gone at the next look, and
   * that open throws ENOENT: the scan then treats it as vanished, not as
   * locked. A file a program really holds is refused every time, and the last
   * refusal is thrown as before.
   * @param path - The file.
   * @returns The open handle.
   */
  private static async _openToRead(path: string): Promise<FileHandle> {
    for (const pause of LOCK_RECHECK_MS) {
      try {
        return await open(path, 'r');
      } catch (error) {
        if (!FsScanner._isLocked(error)) throw error;
        await new Promise((r) => setTimeout(r, pause));
      }
    }
    return open(path, 'r');
  }

  /**
   * Reports a file that could not be opened, once until it can be again.
   * @param relativePath - The file.
   * @param err - Why it could not be opened.
   */
  private _reportLocked(relativePath: string, err: unknown): void {
    if (this._locked.has(relativePath)) return;
    this._locked.add(relativePath);
    console.warn(
      `[fs-scanner] "${relativePath}" is locked (${FsScanner._errMessage(err)}) — ` +
        'keeping its last version, read again on the next scan',
    );
  }

  private static _isVanished(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }

  /** Whether the host is Windows — gates Windows-specific watcher hardening. */
  private static get _isWindows(): boolean {
    return process.platform === 'win32';
  }

  private async _handleFileChange(
    _eventType: string,
    filename: string,
  ): Promise<void> {
    // Skip processing if paused — but record that we missed a change
    if (this._paused) {
      this._missedChangesDuringPause = true;
      return;
    }

    const relativePath = filename.replace(/\\/g, '/');
    const fullPath = join(this._rootPath, filename);

    // Determine whether the file still exists. On Windows a just-written or
    // renamed file briefly reports ENOENT/EBUSY (antivirus, indexer,
    // save-and-rename editors), so a single stat() failure is not proof of
    // deletion — retry a few times. On Linux/macOS a single stat is accurate
    // (and the retry would needlessly delay delete handling).
    let exists = false;
    /* v8 ignore next -- @preserve Windows-only branch; CI runs on Linux */
    if (FsScanner._isWindows) {
      /* v8 ignore start -- @preserve Windows-only; CI runs on Linux */
      for (let i = 0; i < 4; i++) {
        try {
          await stat(fullPath);
          exists = true;
          break;
        } catch {
          if (i < 3) await new Promise((r) => setTimeout(r, 80 + i * 80));
        }
      }
      /* v8 ignore stop -- @preserve */
    } else {
      try {
        await stat(fullPath);
        exists = true;
      } catch {
        // File is gone.
      }
    }

    try {
      if (exists) {
        // File added or modified — rescan to update the tree, then notify.
        const existingTree = this._findTreeByPath(relativePath);
        await this._scanAfterNow();
        await this._notifyChange({
          type: existingTree ? 'modified' : 'added',
          path: relativePath,
        });
        return;
      }

      // Gone after retries. Only stop watching if the root itself disappeared;
      // otherwise emit a delete for this path.
      let rootExists = false;
      try {
        await stat(this._rootPath);
        rootExists = true;
      } catch {
        this.stopWatch();
      }
      if (rootExists) {
        await this._scanAfterNow();
        await this._notifyChange({ type: 'deleted', path: relativePath });
      }
    } catch {
      // Transient scan/notify failure (locked file, etc.) — skip this event;
      // the watcher stays alive and the next change triggers a fresh scan.
    }
  }

  /**
   * A scan that is guaranteed to have STARTED after this call, sharing one
   * pass with everyone else who asked while it was running.
   *
   * `scan()` is a whole-tree operation: it walks every directory, stats every
   * file and writes a blob for anything new. Calling it once per watcher event
   * therefore costs O(files²) on a burst — and fs.watch does not await its
   * callback, so those scans all run AT ONCE. Copying 1 200 tiny files into a
   * watched folder took 1 200 concurrent full scans: the CPU sat 82% idle
   * waiting on the filesystem, RSS climbed from 263 MB to 785 MB, and after two
   * minutes the peer had received nothing. On a 3 702-file folder
   * the same burst wedged the client outright.
   *
   * Started-after is the part that cannot be traded away. Joining a scan that
   * began BEFORE the event would let a push carry a tree that predates the file
   * that triggered it — which is precisely the partial trees a real fleet saw
   * advertised: 64 nodes, then 103, then 204, each a stale snapshot of a folder
   * that already held twelve hundred files. So a caller either starts a scan
   * now, or waits for the one that begins when the current pass ends. A burst
   * of any size collapses to at most two scans, and no change is missed.
   */
  private _scanAfterNow(): Promise<FsTree> {
    if (!this._activeScan) {
      const started = (async (): Promise<FsTree> => {
        try {
          return await this.scan();
        } finally {
          this._activeScan = null;
        }
      })();
      this._activeScan = started;
      return started;
    }
    if (this._pendingScan) return this._pendingScan;
    const queued = (async (): Promise<FsTree> => {
      // A failed pass is not this caller's problem: what it asked for is a scan
      // that starts afterwards, and that is what it still gets.
      try {
        await this._activeScan;
      } catch {
        /* the follow-up pass is the answer either way */
      }
      this._pendingScan = null;
      return this._scanAfterNow();
    })();
    this._pendingScan = queued;
    return queued;
  }

  private _findTreeByPath(relativePath: string): Tree | undefined {
    if (!this._tree) return undefined;

    for (const tree of this._tree.trees.values()) {
      const meta = tree.meta as FsNodeMeta | null;
      if (meta && meta.relativePath === relativePath) {
        return tree;
      }
    }
    return undefined;
  }

  /**
   * Whether this notification should escape the pause.
   *
   * Only the safety rescan may, and only once the pause has outlasted any
   * plausible restore. Letting it through a SHORT pause reintroduces exactly
   * the echo the pause prevents — a rescan firing mid-restore notifies, the
   * agent stores a tree built from half-restored files, and delete propagation
   * breaks (caught by the client-server suite, not by unit tests).
   * @param change - The pending notification.
   * @returns `true` when the pause has lasted long enough to look stuck.
   */
  private _pauseLooksStuck(change: FsChange): boolean {
    if (change.type !== 'safety-rescan') return false;
    if (this._pausedAt === null) return false;
    return Date.now() - this._pausedAt >= STUCK_PAUSE_MS;
  }

  private async _notifyChange(change: FsChange): Promise<void> {
    // Pausing suppresses notifications so an external restore does not loop
    // back as a local change — EXCEPT the periodic safety rescan.
    //
    // `pauseWatch()` is called on socket disconnect and `resumeWatch()` only on
    // reconnect. A disconnect whose reconnect never fires leaves the scanner
    // paused forever, and every subsequent write is dropped here: the node
    // syncs its initial state and then goes silent for good. That was live for
    // weeks. The rescan is the one notification that must survive a pause,
    // because it is what notices the writes the pause swallowed.
    if (this._paused && !this._pauseLooksStuck(change)) {
      // Dropping is right — this must not escape mid-restore. Forgetting it is
      // not. `_handleFileChange` records the miss before it bails, but a
      // change whose processing straddled the start of the pause arrives
      // HERE instead, and recording nothing left `resumeWatch()` — which
      // rescans only when something was missed — with nothing to rescan for.
      this._missedChangesDuringPause = true;
      return;
    }

    for (const callback of this._changeCallbacks) {
      await callback(change);
    }
  }

  /**
   * What the last completed scan saw on disk for one path.
   *
   * The agent asks this to decide whether a restore may skip writing a file:
   * a matching blobId means the bytes are already right, and the recorded
   * size and mtime are what a `stat` is checked against. Reading it from here
   * rather than from the tree is deliberate — mtime is no longer part of a
   * tree node, precisely so refs do not depend on it.
   * @param relativePath - Path relative to the scan root.
   * @returns What the scan recorded, or `undefined` if it saw no such file.
   */
  knownFile(
    relativePath: string,
  ): { mtime: number; size: number; blobId: string } | undefined {
    return this._blobCache.get(relativePath);
  }

  onChange(callback: FsChangeCallback): void {
    this._changeCallbacks.push(callback);
  }

  offChange(callback: FsChangeCallback): void {
    this._changeCallbacks = this._changeCallbacks.filter(
      (cb) => cb !== callback,
    );
  }

  stopWatch(): void {
    this._stopRequested = true;
    if (this._settleTimer) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    if (this._autoResumeTimer) {
      clearTimeout(this._autoResumeTimer);
      this._autoResumeTimer = null;
    }
    if (this._safetyTimer) {
      clearInterval(this._safetyTimer);
      this._safetyTimer = null;
    }
    /* v8 ignore next -- @preserve */
    if (this._watcher) {
      this._watcher.close();
      this._watcher = null;
    }
  }

  /**
   * Temporarily pause file change notifications, so an external restore does
   * not loop back as a local change.
   *
   * `autoResumeMs` bounds the pause. A pause taken on socket disconnect is
   * released by the matching reconnect — and when that reconnect never fires,
   * an unbounded pause silences the node permanently. A bounded one degrades
   * to a little duplicate work instead, which is the right way round: the
   * loop-suppression this exists for is an optimisation, staying alive is not.
   * @param autoResumeMs - Release the pause after this many milliseconds.
   *   Omit to pause until an explicit `resumeWatch()`.
   */
  pauseWatch(autoResumeMs?: number): void {
    // Both of these belong to the START of a pause, not to every call. The
    // missed-change flag is only ever set while already paused, so clearing it
    // on a re-pause cannot protect anything and can destroy: two inbound
    // applies that overlap pause twice with no resume between them, and the
    // second call would wipe the record the first one made.
    if (!this._paused) {
      this._pausedAt = Date.now();
      this._missedChangesDuringPause = false;
    }
    this._paused = true;
    if (this._autoResumeTimer) {
      clearTimeout(this._autoResumeTimer);
      this._autoResumeTimer = null;
    }
    if (autoResumeMs !== undefined) {
      this._autoResumeTimer = setTimeout(() => {
        this._autoResumeTimer = null;
        if (this._paused) {
          console.warn(
            `[fs-scanner] pause exceeded ${autoResumeMs}ms without a ` +
              `resume — releasing it so ${this._rootPath} keeps syncing`,
          );
          this.resumeWatch();
        }
      }, autoResumeMs);
      this._autoResumeTimer.unref?.();
    }
  }

  /**
   * Resume file change notifications.
   * If any filesystem events were missed during the pause, triggers
   * an asynchronous rescan so that syncToDb can detect and push the changes.
   */
  resumeWatch(): void {
    if (this._autoResumeTimer) {
      clearTimeout(this._autoResumeTimer);
      this._autoResumeTimer = null;
    }
    const missedChanges = this._missedChangesDuringPause;
    this._paused = false;
    this._pausedAt = null;
    this._missedChangesDuringPause = false;
    if (missedChanges) {
      void this._rescanAfterPause();
    }
  }

  /**
   * Re-scan the filesystem and fire onChange callbacks to catch modifications
   * that were missed while watching was paused.
   */
  private async _rescanAfterPause(): Promise<void> {
    try {
      await this.scan();
      /* v8 ignore if -- @preserve */
      if (this._paused) {
        return;
      }
      await this._notifyChange({ type: 'modified', path: '.' });
    } catch {
      /* v8 ignore start -- @preserve */
      // Ignore — the next filesystem event will trigger a fresh scan.
    }
    /* v8 ignore stop -- @preserve */
  }

  getTreeByHash(treeHash: TreeRef): Tree | undefined {
    return this._tree?.trees.get(treeHash);
  }

  getTreeByPath(relativePath: string): Tree | undefined {
    return this._findTreeByPath(relativePath);
  }

  getAllTrees(): Tree[] {
    if (!this._tree) {
      return [];
    }
    return Array.from(this._tree.trees.values());
  }

  getChildren(treeHash: TreeRef): Tree[] {
    const tree = this.getTreeByHash(treeHash);
    if (!tree || !tree.children) {
      return [];
    }

    return tree.children
      .map((childHash: TreeRef) => this.getTreeByHash(childHash))
      .filter((t: Tree | undefined): t is Tree => t !== undefined);
  }

  getRootTree(): Tree | undefined {
    /* v8 ignore next -- @preserve */
    if (!this._tree) return undefined;
    return this._tree.trees.get(this._tree.rootHash);
  }

  static example(): FsScanner {
    return new FsScanner(process.cwd(), {
      ignore: ['node_modules', '.git', 'dist', 'coverage'],
    });
  }
}
