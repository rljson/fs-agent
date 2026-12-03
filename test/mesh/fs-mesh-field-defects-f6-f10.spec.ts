// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// The field defects from the host application's weakness register, reduced:
// F6 to F10. The header of `fs-mesh-field-defects.spec.ts` says why they exist;
// they are split over three files so that they run side by side.
// .............................................................................

import { execFile } from 'child_process';
import { chmod, mkdir, readFile, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';

import { ALL_GONE_MIN_FILES } from '../../src/fs-edit-chain.ts';
import { SIGNAL_LOG_FILE } from '../../src/fs-signals.ts';
import { buildFsMesh, whyNot, type FsMesh } from './fs-mesh.ts';

const icacls = (...args: string[]) => promisify(execFile)('icacls', args);

// Everyone, by SID: the account names are localized ("Jeder").
const EVERYONE = '*S-1-1-0';

/**
 * Makes [dir] a folder nobody can create anything in, not even its owner.
 * Windows ignores the mode bits of a folder, so there a deny entry takes away
 * the right to add files and subfolders instead of r-xr-xr-x.
 */
const lockFolder = async (dir: string): Promise<void> => {
  if (process.platform !== 'win32') return chmod(dir, 0o555);
  await icacls(dir, '/deny', `${EVERYONE}:(OI)(CI)(WD,AD)`);
};

/** Undoes [lockFolder]. */
const unlockFolder = async (dir: string): Promise<void> => {
  if (process.platform !== 'win32') return chmod(dir, 0o755);
  await icacls(dir, '/remove:d', EVERYONE);
};

describe('field defects, reduced in process', () => {
  let mesh: FsMesh | undefined;

  const root = (name: string) => join(process.cwd(), `test-temp-field-${name}`);

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
  });

  // ...........................................................................
  // §5 — "A file written during a scan can be lost", 2 of 6 runs.
  //
  //   file "churn-survivor.txt" not found on node-C
  //     [node-A=ok, node-D=ok, node-B=ok, node-C=missing]
  //
  // *"The scenario's other assertions pass — the watcher survives the churn, a
  // later write reaches every peer, no churned file is left behind. Only the
  // file written DURING the churn goes missing, on one node."*
  //
  // The register asks for exactly this test, in this repo: *"This is most
  // likely a scanner-level race — a file created after the scan snapshot but
  // before the announce is in neither the tree nor a subsequent change event,
  // because the scan's own writes coalesce the watcher's debounce. That is
  // testable in @rljson/fs-agent's unit suite without four machines."*
  //
  // So the survivor is written INTO the churn rather than after it, and the
  // churn is wide enough that a scan of it cannot complete between two events.
  // ...........................................................................
  it('F6: a file written in the middle of heavy churn reaches every node', async () => {
    const names = ['A', 'B', 'C'];
    // A folder with something in it, as the field's was. With one seed file
    // the churn's deletions left two files of a dozen or more — which is what
    // an emptied folder looks like, and the guards at both ends rightly kept
    // the churn files and authored them again. Whether a node had seen nine
    // churn files or ten before the deletions was timing: green on Linux,
    // red on Windows. This test is about churn, not about an emptied folder.
    const seeds = [
      'seed.txt',
      ...Array.from({ length: ALL_GONE_MIN_FILES }, (_, i) => `seed-${i}.txt`),
    ];
    mesh = await buildFsMesh({
      root: root('churn'),
      names,
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          for (const seed of seeds) {
            await writeFile(join(folder, seed), 'seed');
          }
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    const a = mesh.node('A');
    const CHURN = 60;

    // Churn and survivor interleaved, not sequenced: the survivor lands while
    // scans are in flight, which is the whole point. Writing it first or last
    // tests nothing — the scenario's own "a later write reaches every peer"
    // assertion already passed on a real fleet.
    const churning = (async () => {
      for (let i = 0; i < CHURN; i++) {
        await a.write(`churn-${i}.tmp`, `tmp-${i}`);
        if (i === CHURN / 2) await a.write('churn-survivor.txt', 'survivor');
      }
      for (let i = 0; i < CHURN; i++) {
        await a.del(`churn-${i}.tmp`);
      }
    })();
    await churning;

    const result = await mesh.converged({
      timeoutMs: 120_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);

    // The register's own three assertions, in its order.
    for (const name of names) {
      const node = mesh.node(name);
      expect(
        await node.read('churn-survivor.txt'),
        `the survivor is missing on ${name}`,
      ).toBe('survivor');
      // No churned file left behind.
      const left = (await node.files()).filter((f) => f.endsWith('.tmp'));
      expect(left, `churn residue on ${name}`).toEqual([]);
    }

    // The watcher survived the churn: a write AFTER it still propagates.
    await a.write('after-churn.txt', 'after');
    const expected = ['after-churn.txt', 'churn-survivor.txt', ...seeds].sort();
    for (const name of names) {
      expect(await mesh.node(name).settlesOn(expected, 30_000)).toEqual(
        expected,
      );
    }
  }, 240_000);

  // ...........................................................................
  // §7 — "A burst of deletions does not complete", 1 of 6 runs, and the run
  // that failed never finished at all: `burst-delete 600s: timed out after
  // 600000ms`. It had passed in 106 s before that.
  //
  // *"100 deletions issued back to back from one node, a quarter of a 400-file
  // folder — deliberately under the mass-delete guard's threshold, so a red is
  // about ordering rather than the guard refusing a catastrophe."*
  //
  // The sizes here are the scenario's, not reduced: 100 of 400 is 25%, under
  // `MASS_DELETE_MAX_RATIO`, and the point of the test evaporates if the guard
  // is what stops it. The register also asks for the sending-side count —
  // *"if 100 unlinks produce fewer than 100 removals across the announced
  // trees, the loss is on the sending side"* — which is what the deleting
  // node's own folder answers first.
  // ...........................................................................
  it('F7: a burst of 100 deletions out of 400 files completes everywhere', async () => {
    const TOTAL = 400;
    const BURST = 100;
    mesh = await buildFsMesh({
      root: root('burstdel'),
      names: ['A', 'B'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await mkdir(folder, { recursive: true });
          for (let i = 0; i < TOTAL; i++) {
            await writeFile(join(folder, `f-${i}.txt`), String(i));
          }
        }
      },
    });
    const seeded = await mesh.converged({ timeoutMs: 120_000 });
    expect(seeded.converged, 'the 400-file seed never settled').toBe(true);

    // Back to back, no awaiting the sync between them.
    const a = mesh.node('A');
    for (let i = 0; i < BURST; i++) {
      await a.del(`f-${i}.txt`);
    }

    // The sending side first: the deleting node must actually be down 100.
    expect(
      (await a.files()).length,
      'the deleting node did not lose 100 files itself',
    ).toBe(TOTAL - BURST);

    const result = await mesh.converged({
      timeoutMs: 180_000,
      stableMs: 5_000,
    });
    expect(result.converged, 'the burst never settled').toBe(true);
    for (const name of ['A', 'B']) {
      expect(result.snapshot[name].length, `node ${name}`).toBe(TOTAL - BURST);
    }
  }, 300_000);

  // ...........................................................................
  // §6 — "A locked file blocks propagation to peers", 1 of 6 runs.
  //
  //   file "held-open.dbf" not found on node-B
  //     [node-B=missing, node-D=ok, node-A=missing, node-C=missing]
  //
  // *"The scenario exists to prove a file held open by another process does not
  // block the rest of sync. It reached one node of four."*
  //
  // The register's first question is whether the existing pattern already
  // covers it: *"PartialRestoreError is raised after the writes and the prune,
  // so the rest of the tree should already apply — the same shape as the fix
  // for unfetchable blobs."* That is the claim under test, and the failure mode
  // is silence, so it is worth asserting rather than assuming.
  //
  // A Windows mandatory lock has no equivalent here, so the unwritable half is
  // reproduced the portable way: a read-only DIRECTORY, which no write can
  // create a file in. The agent's own behaviour is what is being measured —
  // whether one path it cannot write stops the paths it can.
  // ...........................................................................
  it('F8: one unwritable path does not block the rest of the tree', async () => {
    mesh = await buildFsMesh({
      root: root('locked'),
      names: ['A', 'B'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'seed.txt'), 'seed');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    const locked = join(mesh.node('B').folder, 'held');
    await mkdir(locked, { recursive: true });
    try {
      // B cannot create anything inside, not even as the owner.
      await lockFolder(locked);

      // A writes into that directory AND outside it, in one go. The question
      // is whether the second survives the first.
      await mesh.node('A').write('held/held-open.dbf', 'dbf');
      await mesh.node('A').write('free.txt', 'free');

      // The rest of the tree must arrive regardless. Polled, so a slow
      // restore is not mistaken for a blocked one.
      const reachable = ['free.txt', 'seed.txt'];
      expect(
        await mesh.node('B').settlesOn(reachable, 30_000),
        'one unwritable path stopped a writable one',
      ).toEqual(reachable);
      expect(await mesh.node('B').read('free.txt')).toBe('free');

      // And the node that CAN hold it keeps it — the lock must not propagate
      // backwards as a deletion.
      expect(
        await mesh.node('A').read('held/held-open.dbf'),
        'the writer lost the file the peer could not store',
      ).toBe('dbf');
    } finally {
      await unlockFolder(locked);
    }

    // Once the obstruction lifts, the file it blocked arrives. A node that
    // gave up on a path for good would be the same defect one restore later.
    const healed = ['free.txt', 'held/held-open.dbf', 'seed.txt'];
    expect(await mesh.node('B').settlesOn(healed, 60_000)).toEqual(healed);
  }, 180_000);
  // ...........................................................................
  // §13 — "A multi-megabyte file reaches nobody", observed 2026-09-15 and
  // never investigated:
  //
  //   FAIL large-file-roundtrip  123389ms
  //        "big-blob.bin" never reached node-B, node-D, node-A, node-C
  //        after 120 attempts
  //
  // Not one of the four nodes, after two minutes of polling. *"The contrast
  // that makes this interesting: `large-file-near-cap` PASSED in the same run,
  // in 17.9 s. So a file close to the transport limit crossed fine while this
  // one reached nobody at all"* — the scenario's 8 MB was always INSIDE the
  // 50 MB cap, so size alone never explained it.
  //
  // And §2, "an oversized file leaves residue that is never cleaned up", which
  // the register records as having failed in ALL SIX suite runs on 2026-09-02:
  // `only node-C=3 of 2 after 240 attempts` — one node keeps the file after
  // deletion, so the folder never returns to its expected state.
  //
  // Both carry the same instruction — *"RE-MEASURE BEFORE INVESTIGATING"*,
  // because the whole blob path changed in 0.4.1: fetch is ranged, restore
  // streams to disk, `setBlob` hashes while writing. A removed cause is not a
  // measured pass, so this measures it, and the two halves belong in one test
  // because the second only means anything if the first worked.
  //
  // 8 MB is the scenario's own size, kept rather than reduced.
  // ...........................................................................
  it('F9: a multi-megabyte file crosses, and deleting it leaves no residue', async () => {
    const MB = 8;
    mesh = await buildFsMesh({
      root: root('bigblob'),
      names: ['A', 'B', 'C'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'seed.txt'), 'seed');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    // Incompressible, so nothing in the path can make this cheap by accident.
    const big = Buffer.alloc(MB * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761) & 0xff;
    await writeFile(join(mesh.node('A').folder, 'big-blob.bin'), big);

    const withBig = ['big-blob.bin', 'seed.txt'];
    for (const name of ['A', 'B', 'C']) {
      expect(
        await mesh.node(name).settlesOn(withBig, 120_000),
        `big-blob.bin never reached ${name}`,
      ).toEqual(withBig);
    }
    // The BYTES, not just the name — a truncated or empty file would satisfy
    // a file listing and is exactly what a broken ranged fetch produces.
    for (const name of ['B', 'C']) {
      const landed = await stat(join(mesh.node(name).folder, 'big-blob.bin'));
      expect(landed.size, `${name} holds the wrong number of bytes`).toBe(
        big.length,
      );
    }

    // §2: now delete it, and every node must come back to its expected state.
    await mesh.node('A').del('big-blob.bin');
    const result = await mesh.converged({
      timeoutMs: 120_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);
    for (const name of ['A', 'B', 'C']) {
      expect(result.snapshot[name], `residue on ${name}`).toEqual(['seed.txt']);
    }
  }, 300_000);
  // ...........................................................................
  // F10 — the same-file conflict, end to end, which NOTHING covered.
  //
  // `fs-conflict-resolver.spec.ts` has 26 tests on the merge: the winner
  // order, the copy naming, every row of the merge table, a fork collapsing.
  // All of them use in-memory fakes. Not one of them proved that two real
  // machines editing one real file end up with BOTH versions on real disk —
  // and that is the claim the whole design rests on, because the alternative
  // is one person's work being silently thrown away.
  //
  // Running it is how two defects were found that every unit test had agreed
  // with. The copy came out named
  //
  //   shared (conflicted copy db.insertTrees 1970-01-01 000000).txt
  //
  // `db.insertTrees` being the DB's name for its own operation rather than a
  // machine, and the epoch being `clientTimestamp` never set. Those are the
  // two PRIMARY keys the winner is chosen by, so with both dead the decision
  // fell through to whichever content hash sorted higher — converging, but
  // unrelated to who edited last. The unit tests passed throughout; one of
  // them even had the resulting double space baked into a string literal.
  //
  // So this asserts all four things that have to hold at once: both versions
  // survive, every node agrees which is which, the name is true, and somebody
  // was TOLD.
  // ...........................................................................
  it('F10: two nodes editing one file keep both versions, and say so', async () => {
    mesh = await buildFsMesh({
      root: root('samefile'),
      names: ['A', 'B'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'shared.txt'), 'base');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    await Promise.all([
      mesh.node('A').write('shared.txt', 'FROM-A'),
      mesh.node('B').write('shared.txt', 'FROM-B'),
    ]);

    const result = await mesh.converged({
      timeoutMs: 90_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);

    // WHETHER there is a conflict at all is not something this test may
    // assume, and assuming it made the test flaky — 1 run in 8.
    //
    // Two writes issued at the same instant do not always FORK: one can land
    // and propagate before the other is even scanned, and then the second is
    // an ordinary sequential overwrite of a state its author had already
    // seen. Nothing is lost in that case because nothing was concurrent, and
    // there is correctly no conflict copy. Demanding one asserts a race.
    //
    // So the branch is on what actually happened, and both branches carry a
    // real obligation.
    const files = result.snapshot['A'];
    expect(result.snapshot['B'], 'the two folders disagree').toEqual(files);
    const reported = mesh.conflicts.filter((c) => c.paths.includes('shared.txt'));

    if (reported.length === 0) {
      // No fork: one version won sequentially. It must still be a version
      // somebody wrote, and the folders must hold nothing else.
      expect(files).toEqual(['shared.txt']);
      const live = await mesh.node('A').read('shared.txt');
      expect(['FROM-A', 'FROM-B']).toContain(live);
      expect(await mesh.node('B').read('shared.txt')).toBe(live);
      return;
    }

    // 1. A fork happened, so both nodes hold the live file and the copy.
    expect(files.length, whyNot(result)).toBe(2);
    const copyName = files.find((f) => f !== 'shared.txt');
    expect(copyName, 'a conflict was reported but no copy was made')
      .toBeDefined();

    // 2. Both VERSIONS survive — the whole point. Read as a set, because
    //    which one keeps the original path is the resolver's business.
    const held = new Set<string | undefined>();
    for (const name of ['A', 'B']) {
      held.add(await mesh.node(name).read('shared.txt'));
      held.add(await mesh.node(name).read(copyName!));
    }
    expect(held, `versions on disk: ${[...held].join(', ')}`).toEqual(
      new Set(['FROM-A', 'FROM-B']),
    );

    // 3. And both nodes agree which is live, or the folders have not really
    //    converged whatever their file lists say.
    expect(await mesh.node('A').read('shared.txt')).toBe(
      await mesh.node('B').read('shared.txt'),
    );

    // 4. The name is true: it says where the losing version reached the
    //    fleet — the hub's stamp — and nothing a clock decided.
    expect(copyName).not.toContain('db.insertTrees');
    expect(copyName).not.toContain('copy  ');
    expect(copyName).toMatch(/^shared \(conflicted copy \S+-\d+( \S+)?\)\.txt$/);

    // 5. Somebody was told — as a signal for a UI that is running, and in the
    //    persisted signal log for one that starts later.
    expect(reported[0].copyPath).toBe(copyName);
    expect(reported[0].action).toBe('review');

    // Whichever node resolved it persisted it.
    const persisted: boolean[] = [];
    for (const name of ['A', 'B']) {
      const raw = await readFile(
        join(mesh.node(name).folder, SIGNAL_LOG_FILE),
        'utf-8',
      ).catch(() => '{"signals":[]}');
      const log = JSON.parse(raw) as { signals: { paths: string[] }[] };
      persisted.push(log.signals.some((s) => s.paths.includes('shared.txt')));
    }
    expect(
      persisted.includes(true),
      'nothing was written where a UI could find it after a restart',
    ).toBe(true);
  }, 180_000);
});
