// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// An operation reaches the fleet as one head, and a node above its limit sends
// nothing of it while it goes on receiving.
//
// What has to hold, on real sockets through a hub:
//
//  - a folder copied in file by file reaches every peer, and its node authored
//    one edit for it;
//  - a head that arrives during the copy is received after it, and the fleet
//    ends with both;
//  - a node whose local work is above its limit sends none of it — no peer
//    ever holds a file of it — and still takes the others' edits; rolled back,
//    it is in step with them again.
// .............................................................................

import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildFsMesh, whyNot, type FsMesh } from './fs-mesh.ts';

const root = (name: string) => join(process.cwd(), `test-temp-operation-${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `count` paths `copy/f<i>.txt`. */
const copied = (count: number) =>
  Array.from({ length: count }, (_, i) => `copy/f${i}.txt`);

describe('operations on the mesh', () => {
  let mesh: FsMesh | undefined;

  afterEach(async () => {
    await mesh?.stop();
    mesh = undefined;
    vi.restoreAllMocks();
  });

  // ...........................................................................
  it('a folder copied in file by file reaches every peer as one edit', async () => {
    mesh = await buildFsMesh({
      root: root('one-head'),
      names: ['A', 'B', 'C'],
      // Far above the 50 ms between writes: a full test run stalls a write
      // now and then, and a pause longer than the window is a second
      // operation by design.
      agent: { A: { operationQuietMs: 2_000 } },
      // As rare as a production hub's. A head that arrives after a write and
      // before the watcher reports it finds no operation open: the receive
      // authors what is there, the new folder, and the rest is a second edit.
      // Nothing is lost by it, but at the mesh's 150 ms it happened in 3 of
      // 12 runs.
      beaconMs: 30_000,
    });
    const [A, B, C] = ['A', 'B', 'C'].map((n) => (mesh as FsMesh).node(n));
    await A.write('base.txt', 'base');
    for (const node of [B, C]) await node.settlesOn(['base.txt']);
    const before = (await A.agent.history()).entries.length;

    for (const path of copied(20)) {
      await A.write(path, path);
      await sleep(50);
    }
    const all = ['base.txt', ...copied(20)].sort();
    for (const node of [B, C]) expect(await node.settlesOn(all)).toEqual(all);
    expect((await A.agent.history()).entries.length).toBe(before + 1);
  });

  // ...........................................................................
  it('a head that arrives during the copy is received after it', async () => {
    mesh = await buildFsMesh({
      root: root('held'),
      names: ['A', 'B'],
      agent: { A: { operationQuietMs: 600 } },
    });
    const [A, B] = ['A', 'B'].map((n) => (mesh as FsMesh).node(n));
    await A.write('base.txt', 'base');
    await B.settlesOn(['base.txt']);

    for (const [i, path] of copied(10).entries()) {
      await A.write(path, path);
      if (i === 3) await B.write('from-b.txt', 'b');
      await sleep(50);
    }
    const result = await mesh.converged({ timeoutMs: 30_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    expect(await A.read('from-b.txt')).toBe('b');
    expect(await B.read('copy/f9.txt')).toBe('copy/f9.txt');
  });

  // ...........................................................................
  it('a node above its limit sends nothing of it, receives, and rolls back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mesh = await buildFsMesh({
      root: root('limit'),
      names: ['A', 'B', 'C'],
      agent: { A: { growthLimit: 1_000 } },
    });
    const [A, B, C] = ['A', 'B', 'C'].map((n) => (mesh as FsMesh).node(n));
    await A.write('base.txt', 'base');
    for (const node of [B, C]) await node.settlesOn(['base.txt']);

    await A.write('big.bin', 'x'.repeat(5_000));
    const deadline = Date.now() + 10_000;
    while (A.agent.growthRefusal === undefined && Date.now() < deadline) {
      await sleep(50);
    }
    expect(A.agent.growthRefusal?.paths).toEqual(['big.bin']);

    await B.write('from-b.txt', 'b');
    await A.settlesOn(['base.txt', 'big.bin', 'from-b.txt']);
    await C.settlesOn(['base.txt', 'from-b.txt']);
    expect(await B.read('big.bin')).toBeUndefined();
    expect(await C.read('big.bin')).toBeUndefined();

    const back = await A.agent.rollBackToHead();
    expect(back.outcome).toBe('rolledBack');
    expect(Object.keys(back.kept)).toEqual(['big.bin']);
    const result = await mesh.converged({ timeoutMs: 30_000 });
    expect(result.converged, whyNot(result)).toBe(true);
    expect(await A.files()).toEqual(['base.txt', 'from-b.txt']);
  });
});
