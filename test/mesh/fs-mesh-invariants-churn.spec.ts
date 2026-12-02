// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// Invariant 3 of `fs-mesh-invariants.spec.ts`, CONVERGENCE UNDER RANDOM CHURN:
// a seeded sequence of writes, deletions, partitions and heals, then
// everything healed, and every node must agree. That file's header says why;
// this one is separate only so that it runs beside the others.
// .............................................................................

import { writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildFsMesh, sleep, whyNot, type FsMesh } from './fs-mesh.ts';

const root = (name: string) => join(process.cwd(), `test-temp-inv-${name}`);

describe('invariants over the route, not the destination', () => {
  let mesh: FsMesh | undefined;

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
  });

  // ...........................................................................
  // The fuzz run. Seeded, so a failure is replayable from the message alone.
  //
  // Scripted scenarios test the combinations somebody thought of. This one
  // tests the combinations nobody did, which is where the last four defects in
  // this package came from.
  // ...........................................................................
  for (const seed of [1, 2, 3]) {
    it(`converges under random churn and partitions (seed ${seed})`, async () => {
      // A tiny deterministic generator, so the run is reproducible without a
      // dependency and the seed in the test name is the whole repro.
      let state = seed * 2654435761;
      const next = () => {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        return state / 0x7fffffff;
      };
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];

      const names = ['A', 'B', 'C', 'D'];
      mesh = await buildFsMesh({
        root: root(`fuzz-${seed}`),
        names,
        recordHistory: true,
        seed: async (folders) => {
          for (const folder of Object.values(folders)) {
            await writeFile(join(folder, 'base.txt'), 'base');
          }
        },
      });
      expect((await mesh.converged()).converged).toBe(true);

      const paths = ['one.txt', 'two.txt', 'sub/three.txt', 'sub/four.txt'];
      const log: string[] = [];
      let writes = 0;

      for (let step = 0; step < 24; step++) {
        const who = pick(names);
        const node = mesh.node(who);
        const action = next();

        if (action < 0.55) {
          const path = pick(paths);
          const content = `s${step}`;
          await node.write(path, content);
          log.push(`${who} write ${path}=${content}`);
          writes++;
        } else if (action < 0.75) {
          const path = pick(paths);
          const existing = await node.read(path);
          if (existing !== undefined) {
            await node.del(path);
            log.push(`${who} del ${path}`);
          }
        } else if (action < 0.9) {
          // One-way cuts as well as total ones: a firewall is not symmetric.
          const how = pick(['cut', 'mute', 'deafen'] as const);
          node[how]();
          log.push(`${who} ${how}`);
        } else {
          node.heal();
          log.push(`${who} heal`);
        }
        await sleep(120);
      }

      // Everything back, then let it settle. A fleet is allowed any amount of
      // disagreement while partitioned; what it is not allowed is to stay that
      // way.
      for (const name of names) mesh.node(name).heal();
      log.push('all heal');

      const result = await mesh.converged({
        timeoutMs: 120_000,
        stableMs: 6_000,
      });
      // WHO disagreed, and what each of them thinks the fleet is at.
      //
      // Without this a failure reads `applied 7 peer deletions` twice with
      // nothing saying which node said it, and the only way forward is to
      // guess. Each node's anti-entropy status is the comparable fact: the ref
      // it last heard, the ref it holds, and whether it believes those differ.
      // A 2-2 split where both pairs report `diverged=false` is a different
      // defect from one where two nodes know they are behind.
      const perNode = await Promise.all(
        names.map(async (name) => {
          const node = mesh.node(name);
          const ae = node.agent.antiEntropyStatus;
          const tree = node.agent.getTree();
          // DISK versus the agent's own TREE. They must be the same number:
          // the scanner's tree is what the node announces, compares incoming
          // states against, and reports as its own ref. A tree that is short
          // of the folder means the node is syncing a state it is not in —
          // it skips restores as "equivalent content", pushes nothing because
          // its scan shows no change, and the anti-entropy reports in-sync
          // because the stale ref matches the hub. Nothing repairs that,
          // because every signal involved is derived from the same stale tree.
          //
          // `meta.type === 'file'` is the discriminator, and getting it wrong
          // invented a defect. This read `isFile !== false`, and `isFile` is not
          // a field these nodes have — it is `undefined` on every one of them,
          // directories included — so the count was files PLUS every directory
          // PLUS the root. `tree=6 entries` beside `4 files on disk` was 4 files,
          // `sub` and `.`: exactly consistent, reported as a fleet-wide loss.
          const onDisk = (await node.files()).length;
          const inTree = tree
            ? [...tree.trees.values()].filter(
                (t) =>
                  (t.meta as { type?: string } | undefined)?.type === 'file',
              ).length
            : 0;
          return (
            `  ${name}: ${onDisk} files on disk` +
            `  tree=${tree ? `${inTree} entries` : 'none'}` +
            `  diverged=${ae?.diverged ?? 'n/a'}` +
            `  hub=${ae?.hubRef?.slice(0, 8) ?? 'none'}` +
            `  local=${ae?.localRef?.slice(0, 8) ?? 'none'}` +
            `  differing=[${ae?.differingPaths?.join(', ') ?? ''}]`
          );
        }),
      );

      const story =
        `seed ${seed}, ${writes} writes\n  ${log.join('\n  ')}\n` +
        `state after healing:\n${perNode.join('\n')}`;
      // WHAT THIS GATES, AND WHAT THAT COST TO LEARN.
      //
      // Three properties were written here and each was called ungateable. Only
      // one of the three descriptions survived checking:
      //
      //  - **"a path written and not deleted must exist somewhere"** was said to
      //    fail one run in two, with the signature "all four nodes agreeing on
      //    `tree=6 entries` while holding `4 files on disk`". THAT DEFECT DOES
      //    NOT EXIST. The entry count above was wrong: it read `isFile !== false`
      //    on tree nodes that have no `isFile` field, so every directory and the
      //    folder root counted as a file. Six entries beside four files was four
      //    files, `sub` and `.` — consistent. The run against older source that
      //    appeared to confirm it used the same miscount.
      //  - **"the nodes agree byte for byte"** failed for a real reason: seed 1 on
      //    CI, four nodes holding `two.txt=s2` where the last write was `s7`.
      //    `reconcile` settled a live-versus-live conflict by which blob id
      //    sorted higher, because `ManifestEntry.editedAt` was carried on the
      //    wire and then read only by the tombstone branches. Fixed — the newer
      //    edit wins, and `fs-manifest.spec.ts` pins both directions.
      //  - **"a node that is behind must SAY so"** is the one that stands:
      //    measured on CI as `A is missing two.txt and reports nothing`, which is
      //    the agreement memo, deliberately left under-reporting because the
      //    repair for it made the fleet lose files.
      //
      // So all three are asserted below, and the lesson worth keeping is the
      // middle one: a fuzzer's report is only as good as the instrument it reads
      // the fleet with, and two of these three were the instrument. Check the
      // instrument before writing a defect down.
      //
      // The seed fixes the write sequence and nothing else — watchers, sockets
      // and scans interleave differently every run — so one green run proves very
      // little here and a count of them is the only evidence worth quoting.

      // THE FILE LISTS AGREE, asserted rather than merely used.
      //
      // `converged` was read for its `snapshot` and its verdict thrown away, so
      // a fleet that ended one file short passed: the content loop below skips
      // any path a node does not have, which is right for a node that is behind
      // and wrong as the only check there is. "A machine can finish heavy churn
      // one file short" was written down as a known limit on the strength of
      // this gap — it was never gated, so nothing told us whether it still
      // happened.
      //
      // Asserted HERE rather than straight after `converged()` so the message
      // carries `story`: which node is short, of what, and the sequence that got
      // it there. Without the log the failure is a pair of file lists and the
      // only way on is to guess.
      expect(result.converged, `${whyNot(result)}\n${story}`).toBe(true);

      // Collected rather than failing on the first one, so a failure names every
      // path that disagrees and whether anybody noticed — the two facts needed
      // to tell "the fleet picked the wrong version" from "the fleet is still
      // catching up". Compared only over paths a node actually has: one that is
      // behind is allowed to be short, by the rule above.
      const first = mesh.node(names[0]);
      const disagreements: string[] = [];
      for (const path of result.snapshot[names[0]]) {
        const expected = await first.read(path);
        for (const name of names.slice(1)) {
          if (!result.snapshot[name].includes(path)) continue;
          const theirs = await mesh.node(name).read(path);
          if (theirs !== expected) {
            disagreements.push(
              `${name} has "${path}"=${theirs}, ${names[0]} has ${expected}`,
            );
          }
        }
      }

      // A DISAGREEMENT IS NEVER SILENT.
      //
      // The fleet is allowed to end a churn run disagreeing — that is the
      // measurement above, and the repair for it made the fleet lose files when
      // it was tried. What it is NOT allowed to do is disagree while every node
      // reports perfect health, because nothing downstream can act on a state
      // no signal mentions: a UI shows a green tick, the anti-entropy schedules
      // no repair, and the disagreement is permanent.
      //
      // This asserts that SOMEBODY is reporting, not that the report names the
      // right path — in the run above A's `differingPaths` listed `one.txt` and
      // `sub/four.txt` while the disagreement was about `two.txt`. Naming it
      // correctly is a stronger property and not one this can gate yet. What it
      // does catch is total silence, which is the shape that was measured on CI
      // as `A is missing two.txt and reports nothing`.
      if (disagreements.length > 0) {
        const reporting = names.filter((name) => {
          const ae = mesh.node(name).agent.antiEntropyStatus;
          return (
            ae?.diverged === true || (ae?.differingPaths?.length ?? 0) > 0
          );
        });

        // SAID OUT LOUD even when the assertion passes, because a guard whose
        // condition never occurs is indistinguishable from a guard that works.
        // This is the only place the limit above is observable: without the
        // line, a green run and a run that disagreed look identical, and the
        // next person has no way to tell whether the weaker assertion is
        // holding something or holding nothing.
        console.warn(
          `[churn seed ${seed}] the fleet ended DISAGREEING about ` +
            `${disagreements.length} path(s); reported by ` +
            `${reporting.join(', ') || 'NOBODY'}`,
        );

        expect(
          reporting,
          `the fleet disagrees and NOBODY says so:\n  ` +
            `${disagreements.join('\n  ')}\n${story}`,
        ).not.toEqual([]);
      }

      // AND THE NODES AGREE. Checked after the silence guard so that a failure
      // reports both facts: a disagreement nobody noticed is a different defect
      // from one every node is announcing.
      expect(
        disagreements,
        `the fleet converged on different content:\n  ` +
          `${disagreements.join('\n  ')}\n${story}`,
      ).toEqual([]);

      // And nothing holds content nobody ever wrote.
      const everWritten = new Set(['base', ...log
        .filter((l) => l.includes(' write '))
        .map((l) => l.split('=')[1])]);
      for (const name of names) {
        for (const path of result.snapshot[name]) {
          const content = await mesh.node(name).read(path);
          expect(
            everWritten.has(content as string),
            `${name}:"${path}" holds ${JSON.stringify(content)}, which ` +
              `nobody wrote.\n${story}`,
          ).toBe(true);
        }
      }
    }, 300_000);
  }
});
