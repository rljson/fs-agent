// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// THE SCENARIO MATRIX, at the tier that proves it: the J rows. The header of
// `fs-mesh-matrix.spec.ts` says what the matrix is and what runs it; this
// half is a file of its own so that it runs beside the other.
//
// The rows covered, by their matrix ids:
//
//   J4+J5 a joiner with new work and a file the fleet deleted
//   J6    a joiner with its own version of a file the fleet changed
//   J9    a chain that disagrees with its folder  (was: no test at any tier)
//
// And one that is no row of the matrix, because folder and history agree in
// it: a joiner that hears the head again while it still joins.
// .............................................................................

import { existsSync } from 'fs';
import { readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RECOVERED_DIR } from '../../src/fs-agent.ts';
import {
  buildFsMesh,
  MESH_BEACON_MS,
  sleep,
  whyNot,
  type FsMesh,
} from './fs-mesh.ts';

describe('the scenario matrix, at the mesh tier', () => {
  let mesh: FsMesh | undefined;
  const base = join(process.cwd(), 'test-temp-mesh-matrix-join');
  const root = (name: string) => join(base, name);

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true, maxRetries: 10 });
  });

  // ...........................................................................
  // J9 — a chain that disagrees with its OWN folder.
  //
  // No test at any tier, and it is what every crash produces: the agent is
  // not running, the folder changes, and on restart its own history describes
  // a state the folder is no longer in.
  //
  // The rule: the chain wins on everything it STATES, and what it does not
  // state is a new local event. So a file added while down must propagate —
  // nobody ever said anything about it — and that is the half that would be
  // lost by a naive "the chain wins" reading.
  // ...........................................................................
  it('J9: work done while the agent was down is not lost', async () => {
    mesh = await buildFsMesh({ root: root('j9'), names: ['A', 'B'] });

    await mesh.node('A').write('shared.txt', 'shared');
    expect((await mesh.converged({ timeoutMs: 30_000 })).converged).toBe(true);

    // A stops. Its chain stays behind, describing a folder with one file.
    mesh.node('A').down();
    await sleep(300);

    // The user keeps working in the folder with the client closed.
    await mesh.node('A').write('made-while-down.txt', 'typed into a dead node');

    // And the folder comes back.
    await mesh.node('A').up();

    const result = await mesh.converged({ timeoutMs: 90_000, stableMs: 4_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    expect(
      await mesh.node('B').read('made-while-down.txt'),
      'a file written while the agent was down never reached the network',
    ).toBe('typed into a dead node');
    expect(
      await mesh.node('A').read('shared.txt'),
      'the restart lost what the chain already knew',
    ).toBe('shared');
  }, 180_000);

  // ...........................................................................
  // J4 + J5 — joining with files of your own, some of them stale.
  //
  // The case the chain exists for. A node arrives holding files and no
  // history: one the fleet has never heard of, and one the fleet DELETED last
  // week. The filesystem cannot tell those apart; the chain can.
  //
  // It used to author a lineage root from whatever it held and announce it as
  // the network's newest claim, which is how a restored backup drags a fleet
  // back. Now the chain applies first and the folder is judged against it.
  // ...........................................................................
  it('J4+J5: a joiner keeps its new work and does not resurrect a deletion', async () => {
    mesh = await buildFsMesh({
      root: root('j45'),
      names: ['A', 'B'],
      // The default now, stated here because this scenario is what it is for:
      // C arrives with files at a network that already has a history. A and B
      // start empty, so neither of them defers at all.
      joinWaitMs: 4_000,
    });

    // The fleet's history: a file created, and then deliberately deleted.
    await mesh.node('A').write('live.txt', 'live');
    await mesh.node('A').write('deleted-by-the-fleet.txt', 'old content');
    expect((await mesh.converged({ timeoutMs: 30_000 })).converged).toBe(true);
    await mesh.node('A').del('deleted-by-the-fleet.txt');
    expect(await mesh.node('B').settlesOn(['live.txt'])).toEqual(['live.txt']);

    // C arrives with a folder of its own: the deleted file still in it, as a
    // backup restore would leave it, plus genuinely new work.
    const joiner = await mesh.join('C', async (folder) => {
      await writeFile(
        join(folder, 'deleted-by-the-fleet.txt'),
        'old content',
      );
      await writeFile(join(folder, 'brand-new.txt'), 'nobody has seen this');
    });

    const result = await mesh.converged({ timeoutMs: 90_000, stableMs: 4_000 });
    expect(result.converged, whyNot(result)).toBe(true);

    // The new work reached the fleet — nobody ever said anything about it.
    expect(
      await mesh.node('A').read('brand-new.txt'),
      'the joiner lost its own new work',
    ).toBe('nobody has seen this');

    // The deletion was NOT undone anywhere.
    for (const name of ['A', 'B', 'C']) {
      expect(
        (await mesh.node(name).files()).includes('deleted-by-the-fleet.txt'),
        `${name} has the deleted file back — the joiner dragged the fleet back`,
      ).toBe(false);
    }

    // And the joiner's copy was not destroyed either.
    //
    // It is OUTSIDE the synced tree, in an ignored directory, which is the
    // only way to keep a file without announcing it: a tree ref carries
    // content, so a file left in the folder travels whatever the chain entry
    // says about it. Read from disk rather than through `files()` for exactly
    // that reason — `files()` is the synced view, and this is deliberately not
    // in it.
    const kept = join(
      joiner.folder,
      RECOVERED_DIR,
      'deleted-by-the-fleet (recovered).txt',
    );
    expect(
      existsSync(kept),
      'the stale copy was destroyed instead of being set aside',
    ).toBe(true);
    expect(await readFile(kept, 'utf8')).toBe('old content');

    // And nobody else heard about it, under any name.
    for (const name of ['A', 'B']) {
      expect(
        (await mesh.node(name).files()).some((f) => f.includes('recovered')),
        `${name} was told about a file that was deliberately kept quiet`,
      ).toBe(false);
    }

    // The fleet's own state arrived too.
    expect(await joiner.read('live.txt')).toBe('live');
  }, 180_000);

  // ...........................................................................
  // J6 — joining with a file the fleet CHANGED while you were away.
  //
  // The third thing a joiner's folder can hold, and the only one J4+J5 does
  // not cover. A path the fleet has never heard of is new work and is
  // announced; a path the fleet DELETED is stale and is set aside into
  // `.fsagent-recovered/`. This is the one in between: a path both sides
  // still hold, with DIFFERENT content.
  //
  // It cannot be judged by absence, because nothing is absent. The folder's
  // copy might be the newer edit or it might be a stale backup, and the chain
  // cannot order it either — the joiner has no history, which is why it is
  // joining. So neither version may be thrown away: the fleet's state is
  // applied and the joiner's copy is kept beside it as a conflict copy, which
  // is the same answer a live edit/edit conflict gets.
  //
  // Overwriting it instead is silent data loss of exactly the shape this
  // package exists to prevent — somebody's unsaved afternoon, replaced on the
  // authority of a history that never saw it.
  // ...........................................................................
  it('J6: a joiner keeps its own version of a file the fleet also changed', async () => {
    mesh = await buildFsMesh({
      root: root('j6'),
      names: ['A', 'B'],
      joinWaitMs: 4_000,
    });

    // The fleet's history for `shared.txt`: created, then changed.
    await mesh.node('A').write('shared.txt', 'the fleet wrote this first');
    expect((await mesh.converged({ timeoutMs: 30_000 })).converged).toBe(true);
    await mesh.node('A').write('shared.txt', 'and then the fleet changed it');
    // Wait on CONTENT, not on the file list: the list never changed, so
    // `settlesOn` would return immediately and the joiner would arrive
    // mid-flight. `converged()` compares bytes.
    expect(
      (await mesh.converged({ timeoutMs: 30_000 })).converged,
      'the fleet did not settle before the joiner arrived',
    ).toBe(true);
    expect(await mesh.node('B').read('shared.txt')).toBe(
      'and then the fleet changed it',
    );

    // C arrives holding its OWN version of the same path.
    const joiner = await mesh.join('C', async (folder) => {
      await writeFile(join(folder, 'shared.txt'), 'but I edited it too');
    });

    const result = await mesh.converged({ timeoutMs: 90_000, stableMs: 4_000 });
    expect(result.converged, whyNot(result)).toBe(true);

    // The fleet's version is what the path holds, everywhere.
    for (const name of ['A', 'B', 'C']) {
      expect(
        await mesh.node(name).read('shared.txt'),
        `${name} does not hold the fleet's version`,
      ).toBe('and then the fleet changed it');
    }

    // And the joiner's own version was NOT destroyed — it is beside it, under
    // a conflict-copy name, with its bytes intact.
    //
    // Through `files()`, because a conflict copy is an ORDINARY file: unlike
    // the recovered copy in J4+J5 it is inside the synced tree and the whole
    // fleet is told about it. That is the difference between "kept quiet for
    // the user" and "kept, and everybody knows".
    const files = await joiner.files();
    const copy = files.find(
      (f) => f.startsWith('shared (conflicted copy') && f.endsWith('.txt'),
    );
    expect(
      copy,
      `the joiner's own edit was overwritten rather than kept: ${files.join(', ')}`,
    ).toBeDefined();
    expect(await joiner.read(copy as string)).toBe('but I edited it too');
  }, 180_000);

  // ...........................................................................
  // A joiner that hears the head again while it still joins.
  //
  // A join takes as long as the folder is large, and the hub says its head on
  // every beacon. Each head heard meanwhile used to start a join of its own,
  // queued behind the first — and a join judges the folder as one that was
  // away. So what somebody saved right after the first join was, to the
  // second, a version this node had made while away: the head's version came
  // back, and the save became a conflicted copy on every node.
  //
  // A node joins once. What it hears meanwhile is received afterwards, like
  // every later head.
  // ...........................................................................
  it('a joiner joins once: a file saved right after its join stays', async () => {
    mesh = await buildFsMesh({ root: root('once'), names: ['A', 'B'] });
    const [A, B] = [mesh.node('A'), mesh.node('B')];

    // A slow machine: a join of A outlasts four beacons.
    const inner = A.agent as unknown as { _join(head?: string): Promise<void> };
    const join0 = inner._join.bind(inner);
    const joins = vi.spyOn(inner, '_join').mockImplementation(async (head) => {
      await sleep(4 * MESH_BEACON_MS);
      return join0(head);
    });

    await B.write('doc.txt', 'from B');
    expect(await A.settlesOn(['doc.txt'])).toEqual(['doc.txt']);
    // Somebody saves the file the moment it is there.
    await A.write('doc.txt', 'saved on A');

    const result = await mesh.converged({ timeoutMs: 60_000, stableMs: 4_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    for (const node of [A, B]) {
      expect(
        await node.read('doc.txt'),
        `${node.name} holds the version from before the save`,
      ).toBe('saved on A');
      expect(
        await node.files(),
        `${node.name} holds a copy of a file that was never in conflict`,
      ).toEqual(['doc.txt']);
    }
    expect(joins).toHaveBeenCalledTimes(1);
  }, 120_000);

  // ...........................................................................
  // J9, the destructive half: a DELETION performed while the agent was down.
  //
  // Harder than the addition, and the one the chain is for. The folder lost a
  // file the history still names, and the only honest reading is that somebody
  // deleted it — so it must propagate, not be restored from the chain.
  // ...........................................................................
  it('J9: a deletion made while the agent was down propagates', async () => {
    mesh = await buildFsMesh({ root: root('j9b'), names: ['A', 'B'] });

    await mesh.node('A').write('doomed.txt', 'doomed');
    await mesh.node('A').write('keeper.txt', 'keeper');
    expect((await mesh.converged({ timeoutMs: 30_000 })).converged).toBe(true);

    mesh.node('A').down();
    await sleep(300);
    await rm(join(mesh.node('A').folder, 'doomed.txt'));
    await mesh.node('A').up();

    const result = await mesh.converged({ timeoutMs: 90_000, stableMs: 4_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    expect(
      (await mesh.node('B').files()).includes('doomed.txt'),
      'the deletion made while down did not reach the peer',
    ).toBe(false);
    expect(await mesh.node('B').read('keeper.txt')).toBe('keeper');
  }, 180_000);
});
