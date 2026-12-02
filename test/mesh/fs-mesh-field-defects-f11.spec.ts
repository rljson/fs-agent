// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// The field defects from the host application's weakness register, reduced:
// F11. The header of `fs-mesh-field-defects.spec.ts` says why they exist;
// they are split over three files so that they run side by side.
// .............................................................................

import { mkdir, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { type FsAppendOptions, type FsEditChain } from '../../src/fs-edit-chain.ts';
import { buildFsMesh, whyNot, type FsMesh, type FsMeshNode } from './fs-mesh.ts';

describe('field defects, reduced in process', () => {
  let mesh: FsMesh | undefined;

  const root = (name: string) => join(process.cwd(), `test-temp-field-${name}`);

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
  });

  // ...........................................................................
  // F11 — deletions made on alternating nodes, one of them with a fast clock.
  //
  // The field report: four project folders, each with `sub/deeper/`, removed
  // one after another from two machines in turn, one of which ran twenty
  // seconds ahead. Deletions went missing and folders came back — because the
  // order of edits was read from their `timeId`s, and the fast machine's
  // edits looked newer than everything around them.
  //
  // In 0.2.0 nothing is ordered by a clock: a deletion applies because the
  // entry stating it descends from what the receiver holds. So every one of
  // the 25 files goes, on both nodes, and nothing returns afterwards.
  // ...........................................................................
  it('F11: deletions from alternating nodes all arrive, whatever one clock says', async () => {
    const dirs = ['d1', 'd2', 'd3', 'd4'];
    const files = ['a.txt', 'b.txt', 'sub/c.txt', 'sub/d.txt', 'sub/deeper/e.txt', 'sub/deeper/f.txt'];
    const doomed = dirs.flatMap((d) => files.map((f) => `${d}/${f}`));
    doomed.push('d4/sub/deeper/g.txt');
    expect(doomed).toHaveLength(25);
    // Enough stays that no step looks like an emptied folder.
    const keep = Array.from({ length: 12 }, (_, i) => `keep-${String(i).padStart(2, '0')}.txt`);

    mesh = await buildFsMesh({
      root: root('alternating'),
      names: ['A', 'B'],
      recordHistory: true,
      seed: async (folders) => {
        for (const folder of Object.values(folders)) {
          for (const path of [...doomed, ...keep]) {
            await mkdir(dirname(join(folder, path)), { recursive: true });
            await writeFile(join(folder, path), path);
          }
        }
      },
    });
    expect((await mesh.converged({ timeoutMs: 60_000 })).converged).toBe(true);

    // B's clock runs 20 s fast: every edit it appends is stamped 20 s late.
    skewClock(mesh.node('B'), 20_000);

    for (const [i, dir] of dirs.entries()) {
      const node = mesh.node(i % 2 === 0 ? 'A' : 'B');
      await rm(join(node.folder, dir), { recursive: true, force: true, maxRetries: 10 });
      const left = (await node.files()).filter((p) => !p.startsWith(`${dir}/`));
      for (const name of ['A', 'B']) {
        expect(
          await mesh.node(name).settlesOn(left, 30_000),
          `${dir} did not leave ${name}`,
        ).toEqual(left);
      }
    }

    const result = await mesh.converged({ timeoutMs: 60_000, stableMs: 3_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    for (const name of ['A', 'B']) {
      expect(result.snapshot[name], `${name} kept a deleted file`).toEqual(keep);
    }

    // Nothing returns.
    const settled = Date.now();
    await sleep(F11_QUIET_MS);
    for (const name of ['A', 'B']) {
      const back = mesh
        .node(name)
        .timeline.samples.filter((s) => s.atMs >= settled)
        .flatMap((s) => Object.keys(s.files))
        .filter((p) => doomed.includes(p));
      expect([...new Set(back)], `came back on ${name}`).toEqual([]);
      expect(await mesh.node(name).files()).toEqual(keep);
    }
  }, 300_000);
});

/** How long F11 watches for a deleted file to come back. */
const F11_QUIET_MS = 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Makes a node's clock run fast: every edit it appends is stamped `ms` late.
 * Roots and merges keep their derived stamps — the agent sets those itself.
 * @param node - The node.
 * @param ms - How far ahead its clock runs.
 */
const skewClock = (node: FsMeshNode, ms: number): void => {
  const chain = (node.agent as unknown as { _chain: FsEditChain })._chain;
  const append = chain.append.bind(chain);
  chain.append = (opts: FsAppendOptions) =>
    append(
      opts.timeId !== undefined || opts.previous.length === 0
        ? opts
        : {
            ...opts,
            timeId: `${Date.now() + ms}:${Math.random().toString(36).slice(2)}`,
          },
    );
};
