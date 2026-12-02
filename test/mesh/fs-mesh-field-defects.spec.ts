// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// The field defects from the host application's weakness register, reduced.
//
// WHY THIS FILE EXISTS SEPARATELY
// `fs-mesh.spec.ts` holds the scenarios the edit-chain plan named, and that
// plan was written from two incidents on one day. The host application's
// register is the longer list — sixteen entries, several REPRODUCED more than
// once, with machine names and frequencies against them — and four of its
// filesystem entries were not covered by anything here.
//
// Each test below names its register entry, its measured frequency, and the
// reduction the register itself asked for. Where the register supplies a
// reproduction script it is followed rather than reinterpreted: these are
// observations from four machines, and the whole value of them is that somebody
// wrote down exactly what they saw.
//
// F6–F10 are in `fs-mesh-field-defects-f6-f10.spec.ts`, F11 in
// `fs-mesh-field-defects-f11.spec.ts`.
// .............................................................................

import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildFsMesh, whyNot, type FsMesh } from './fs-mesh.ts';

describe('field defects, reduced in process', () => {
  let mesh: FsMesh | undefined;

  const root = (name: string) => join(process.cwd(), `test-temp-field-${name}`);

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
  });

  // ...........................................................................
  // §1 — "Deletions do not reliably propagate", REPRODUCED AGAIN 2026-09-23.
  //
  // Four machines, build 69f9774 (fs-agent 0.0.78), the first unattended run of
  // the day: a file inside a directory that was created and then deleted
  // survived on EVERY other machine for the whole 140-second budget. The
  // deleting node was the fourth, so the deletion was applied locally and
  // reached nobody.
  //
  // The register is emphatic that this is not the same finding as the
  // file-level one it had just closed: *"that one ran `folder-delta` and
  // the large-folder shape, which delete files IN PLACE. This deletes a
  // DIRECTORY with a file inside it. A rename or a directory removal is 'delete
  // everything and re-add' to this system, and nothing in the 20-of-20 run
  // covered that case. The old measurement is not wrong; it measured something
  // narrower than the entry claimed."*
  //
  // Nothing in this repo covered it either. Every deletion test here, mine
  // included, removes a single file in place.
  //
  // The reduction is the register's own: *"create `dir/inner/a.txt`, sync,
  // remove the directory, assert the peer's tree loses it."* It asks for two
  // nodes; this uses FOUR, and deletes on the LAST of them, because that is
  // the detail a real fleet log turns on — *"the deleting node was the fourth,
  // so the deletion was applied locally and reached nobody"*.
  //
  // The difference is not cosmetic and was measured: at two nodes this went
  // 8 of 8 GREEN against the broken code and red only once in a longer run, so
  // the two-node form proves nothing either way. At four, with the deletion on
  // the node the others do not pull from first, it is red every time.
  // ...........................................................................
  it('F1: removing a DIRECTORY propagates, not just removing a file', async () => {
    mesh = await buildFsMesh({
      root: root('dirdel'),
      names: ['A', 'B', 'C', 'D'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'keeper.txt'), 'keeper');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    // A nested directory with a file in it, the exact shape a real fleet saw.
    await mesh.node('A').write('doomed-dir/inner/a.txt', 'inner');
    const withDir = ['doomed-dir/inner/a.txt', 'keeper.txt'];
    for (const name of ['A', 'B', 'C', 'D']) {
      expect(await mesh.node(name).settlesOn(withDir, 30_000)).toEqual(withDir);
    }

    // Remove the DIRECTORY, not the file — on the node that did not create it.
    await rm(join(mesh.node('D').folder, 'doomed-dir'), {
      recursive: true,
      force: true,
    });

    const result = await mesh.converged({
      timeoutMs: 90_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);
    for (const name of ['A', 'B', 'C', 'D']) {
      expect(result.snapshot[name], `node ${name}`).toEqual(['keeper.txt']);
    }
  }, 180_000);

  // ...........................................................................
  // §3 — "Concurrent writes do not converge", 4 of 6 runs on a real fleet, and
  // pinned down 2026-09-15 to something that reproduces in ELEVEN SECONDS.
  //
  // *"Both writes propagate fine, and then one file is DELETED from the node
  // that wrote it. Two clients write DIFFERENT files against the same parent
  // state at the same instant. Each push therefore describes a folder the
  // other's file is not in, and whichever lands second prunes it."*
  //
  // Severity, in the register's words: *"Silent data loss in an ordinary
  // office: two people save different files at the same moment on different
  // machines, one file disappears, and the node that lost it is the one that
  // created it."*
  //
  // And why nothing caught it: *"The fs-agent's own 'concurrent writes' test is
  // deliberately SEQUENTIAL; its comment reads 'Sequential to avoid sync
  // contention with 3 clients'. Simultaneity, which is the entire risk, was
  // never exercised."* Still true of this repo until now — and it is the
  // `simultaneous-adds-both-survive` scenario the plan listed and never wrote.
  //
  // No partition here, deliberately. This is the ordinary case.
  // ...........................................................................
  it('F2: two nodes writing DIFFERENT files at the same instant keep both', async () => {
    mesh = await buildFsMesh({
      root: root('simadd'),
      names: ['A', 'B'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'seed.txt'), 'seed');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    // The same instant, which is the entire risk.
    await Promise.all([
      mesh.node('A').write('sim-a.txt', 'from-A'),
      mesh.node('B').write('sim-b.txt', 'from-B'),
    ]);

    const result = await mesh.converged({
      timeoutMs: 60_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);
    const expected = ['seed.txt', 'sim-a.txt', 'sim-b.txt'];
    // The register's assertion order matters: the one that fails is the writer
    // losing its OWN file, which is the third line of its script.
    expect(result.snapshot['B']).toEqual(expected);
    expect(result.snapshot['A']).toEqual(expected);
  }, 120_000);

  // ...........................................................................
  // §3 again, at three nodes — the "stable 2/2 split" form.
  //
  // *"The second form is a stable 2/2 split that persists past the budget"* —
  // `holding node-D=3652 node-A=3650 node-B=3652 node-C=3650`. Two
  // sub-networks that never merged, or one DAG branch conflict resolution left
  // unresolved. With three writers the split cannot be even, which is a
  // sharper assertion than four.
  // ...........................................................................
  it('F3: three nodes writing at once do not split into camps', async () => {
    mesh = await buildFsMesh({
      root: root('split'),
      names: ['A', 'B', 'C'],
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await writeFile(join(folder, 'seed.txt'), 'seed');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    await Promise.all([
      mesh.node('A').write('three-a.txt', 'a'),
      mesh.node('B').write('three-b.txt', 'b'),
      mesh.node('C').write('three-c.txt', 'c'),
    ]);

    const result = await mesh.converged({
      timeoutMs: 60_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);
    const expected = ['seed.txt', 'three-a.txt', 'three-b.txt', 'three-c.txt'];
    for (const node of ['A', 'B', 'C']) {
      expect(result.snapshot[node], `node ${node}`).toEqual(expected);
    }
  }, 120_000);

  // ...........................................................................
  // §16 — "The mass-delete guard can deadlock a branch, and it does not heal",
  // EVERY TIME the sandbox held a large leftover set.
  //
  // Four nodes, four different trees, each refusing the others' as a mass
  // delete — and the refusal is SYMMETRIC, so nothing propagates while it
  // lasts and every scenario fails for a reason unrelated to what it tests. It
  // did not resolve on its own; it was cleared by hand.
  //
  // *"Why this matters beyond a real fleet. The provoking condition was leftover
  // fixture files, but nothing about the deadlock is specific to a test: two
  // branches that diverge far enough, with one side sparse, is the same shape.
  // A production branch in this state would sync nothing and report no error
  // anybody is looking at."*
  //
  // The register's own reduction: *"two nodes, one with a large tree and one
  // with a small one, both refusing."* Additive reconciliation should make the
  // shape impossible rather than survivable — a sparse node has no TOMBSTONES
  // for what it lacks, so the full node is never asked to drop anything, and
  // the sparse one fetches. That is a claim worth a test, because the failure
  // mode is silence.
  // ...........................................................................
  it('F4: a sparse branch and a full one converge, without a standoff', async () => {
    mesh = await buildFsMesh({
      root: root('standoff'),
      names: ['FULL', 'SPARSE'],
      seed: async (folders) => {
        // Far enough apart that the old guard refused in both directions:
        // 150 files against 2, well over MASS_DELETE_MIN_FILES and the 0.3
        // ratio.
        for (let i = 0; i < 150; i++) {
          await writeFile(join(folders['FULL'], `bulk-${i}.txt`), String(i));
        }
        await mkdir(folders['SPARSE'], { recursive: true });
        await writeFile(join(folders['SPARSE'], 'lonely.txt'), 'lonely');
      },
    });

    const result = await mesh.converged({
      timeoutMs: 90_000,
      stableMs: 5_000,
    });
    expect(result.converged, 'the two branches never agreed').toBe(true);

    // Converged UPWARD: nothing was refused and nothing was destroyed. The
    // union is the only answer additive reconciliation can give.
    expect(result.snapshot['FULL'].length).toBe(151);
    expect(result.snapshot['SPARSE'].length).toBe(151);
    expect(result.snapshot['FULL']).toContain('lonely.txt');
    expect(result.snapshot['SPARSE']).toContain('bulk-0.txt');
  }, 180_000);
  // ...........................................................................
  // §4 — "Conflict resolution can leave three versions of one file", 2 of 6
  // runs, observed with a real fleet's clocks synced to 0 s spread:
  //
  //   nodes diverged on conflict/shared.txt after 60s: 3 distinct versions
  //     [node-D=263d5dab…, node-A=4ca963ab…, node-B=263d5dab…,
  //      node-C=bd4d35fe…]
  //
  // Four nodes, THREE hashes, stable. The register is careful about what that
  // does and does not implicate: *"the resolver never runs; it runs on every
  // node but with different inputs; or it runs with the same inputs and picks
  // differently. Only the third is a resolver bug — the first two are delivery
  // bugs."* This test cannot tell those apart, and does not try. It asserts
  // the only thing a user cares about: ONE version in the end.
  //
  // Three hashes at four nodes is the sharp detail. Two would be a race still
  // in flight; three means at least one node resolved differently from the
  // others, or never resolved at all — so `converged()` is not enough here and
  // the contents are compared directly.
  // ...........................................................................
  it('F5: four nodes editing ONE file at once end on one version', async () => {
    const names = ['A', 'B', 'C', 'D'];
    mesh = await buildFsMesh({
      root: root('threeversions'),
      names,
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          await mkdir(join(folder, 'conflict'), { recursive: true });
          await writeFile(join(folder, 'conflict/shared.txt'), 'base');
        }
      },
    });
    expect((await mesh.converged()).converged).toBe(true);

    // The field shape exactly: every node edits the same path at once, each
    // with content only it has.
    await Promise.all(
      names.map((name) =>
        mesh!.node(name).write('conflict/shared.txt', `from-${name}`),
      ),
    );

    const result = await mesh.converged({
      timeoutMs: 90_000,
      stableMs: 5_000,
    });
    expect(result.converged, whyNot(result)).toBe(true);

    // Stable file LISTS are not agreement — a real fleet's four nodes all
    // listed the same one file and held three different versions of it.
    const contents = await Promise.all(
      names.map((name) => mesh!.node(name).read('conflict/shared.txt')),
    );
    const distinct = [...new Set(contents)];
    expect(
      distinct.length,
      `versions held: ${JSON.stringify(
        Object.fromEntries(names.map((n, i) => [n, contents[i]])),
      )}`,
    ).toBe(1);
    // And the surviving version is one somebody actually wrote, not a merge
    // artefact or the base nobody kept.
    expect(names.map((n) => `from-${n}`)).toContain(distinct[0]);
  }, 180_000);
});
