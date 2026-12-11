// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// One operation, one edit.
//
// With `operationQuietMs` set, the local changes that follow each other closer
// than the window are one operation: a folder copied in file by file reaches
// the chain as one edit once the folder was quiet that long. While it is open
// the agent applies no head and receives the newest one after it; a file
// still being written keeps it open; past `operationMaxMs` it is sent all the
// same, with an `operation/cut` signal. The limit judges the whole operation
// while it grows.
// .............................................................................

import { readFileSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BsMem } from '@rljson/bs';
import { Connector, Db, stateBeaconEvent } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route } from '@rljson/rljson';

import {
  FsAgent,
  SYNC_ERROR_FILE,
  type FsAgentOptions,
} from '../src/fs-agent.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('FsAgent — one operation, one edit', () => {
  let nth = 0;
  let dir = '';
  const stops: Array<() => void> = [];

  beforeEach(async () => {
    nth++;
    dir = join(process.cwd(), `test-temp-operation-${nth}`);
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    await mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  /** Starts a live agent on `dir`; its stop is returned too. */
  const live = async (options: FsAgentOptions) => {
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg('fsTree'));
    const socket = new SocketMock();
    const connector = new Connector(db, Route.fromFlat('/fsTree'), socket);
    const agent = new FsAgent(dir, new BsMem(), {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 1 },
      ...options,
    });
    const stopTo = await agent.syncToDb(db, connector, 'fsTree');
    stops.push(stopTo);
    stops.push(await agent.syncFromDb(db, connector, 'fsTree'));
    stops.push(() => agent.dispose());
    const beacon = (head: string) =>
      socket.emit(stateBeaconEvent(connector.route.flat), { r: head });
    return { agent, stopTo, beacon };
  };

  /** Waits until `check` holds. */
  const until = async (what: string, check: () => boolean, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await sleep(10);
    }
  };

  /** Writes `count` files, `gapMs` apart. */
  const trickle = async (count: number, gapMs: number, prefix = 'f') => {
    for (let i = 0; i < count; i++) {
      await writeFile(join(dir, `${prefix}${i}.txt`), `${prefix}${i}`);
      await sleep(gapMs);
    }
  };

  /** How many entries the chain holds. */
  const entries = async (agent: FsAgent) => (await agent.history()).entries.length;

  // ...........................................................................
  it('sends changes that follow each other within the window as one edit', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    // The window is far above the gaps, so a stalled write under load is
    // still inside it.
    const { agent } = await live({ operationQuietMs: 1_000 });
    const own = agent.ownHead;

    await trickle(5, 100);
    expect(agent.operationOpen).toBe(true);
    expect(agent.ownHead, 'nothing sent while the operation is open').toBe(own);

    await until('the edit', () => agent.ownHead !== own);
    expect(agent.operationOpen).toBe(false);
    expect(await entries(agent)).toBe(2);
  });

  it('starts an origin with one edit for all it was given', async () => {
    const { agent } = await live({ operationQuietMs: 1_000 });
    expect(agent.ownHead).toBeUndefined();
    await trickle(3, 50);
    await until('the root', () => agent.ownHead !== undefined);
    expect(await entries(agent)).toBe(1);
  });

  it('gives a folder that never stops changing a pass every window', async () => {
    // The debounce (2 s) never ends while the writes come every 50 ms; the
    // pass that is overdue after the window (1 s) opens the operation all
    // the same.
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({
      operationQuietMs: 1_000,
      timeouts: { debounceMs: 2_000 },
    });
    const own = agent.ownHead;
    await trickle(30, 50);
    expect(agent.operationOpen).toBe(true);
    await until('the edit', () => agent.ownHead !== own);
    expect(await entries(agent)).toBe(2);
  });

  it('ends an operation at its longest time, and says so', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 300, operationMaxMs: 500 });
    await trickle(14, 100);
    await until('the cut', () =>
      agent.signals.some((s) => s.kind === 'operation/cut'),
    );
    await until('the last edit', () => !agent.operationOpen);
    const cut = agent.signals.find((s) => s.kind === 'operation/cut');
    expect(cut).toMatchObject({ action: 'review', paths: [] });
    expect(cut?.detail).toContain('still changing after 1 s');
    expect(await entries(agent)).toBeGreaterThanOrEqual(3);
  });

  it('stays open while a file is still being written', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 100 });
    const own = agent.ownHead;
    const deferred = vi
      .spyOn(agent.scanner, 'deferred', 'get')
      .mockReturnValue(['big.bin']);

    await writeFile(join(dir, 'b.txt'), 'b');
    await sleep(600);
    expect(agent.operationOpen).toBe(true);
    expect(agent.ownHead).toBe(own);

    deferred.mockRestore();
    await until('the edit', () => agent.ownHead !== own);
  });

  it('sends a file still being written at the longest time, and says so', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 100, operationMaxMs: 400 });
    const own = agent.ownHead;
    vi.spyOn(agent.scanner, 'deferred', 'get').mockReturnValue(['big.bin']);
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the edit', () => agent.ownHead !== own);
    expect(agent.signals.map((s) => s.kind)).toContain('operation/cut');
  });

  it('applies no head while the operation is open, and the newest after it', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent, beacon } = await live({ operationQuietMs: 500 });
    const own = agent.ownHead;

    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    beacon('a-head-from-elsewhere');
    await sleep(200);
    expect(agent.antiEntropyStatus, 'the head waited').toBeNull();

    await until('the edit', () => agent.ownHead !== own);
    await until('the head received', () => agent.antiEntropyStatus !== null);
    expect(agent.antiEntropyStatus?.hubRef).toBe('a-head-from-elsewhere');
  });

  it('sends nothing when the folder is back at its head', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 300 });
    const own = agent.ownHead;
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    await rm(join(dir, 'b.txt'));
    await until('the end', () => !agent.operationOpen);
    expect(agent.ownHead).toBe(own);
  });

  it('refuses an operation above the limit as soon as it passes it', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 10_000, growthLimit: 100 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    await writeFile(join(dir, 'big.bin'), 'x'.repeat(200));
    await until('the refusal', () => agent.growthRefusal !== undefined, 3_000);
    expect(agent.operationOpen).toBe(false);
  });

  it('waits on when the folder changed after the end was set', async () => {
    // The pass after the first write sets the end; a write before it moves it.
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({
      operationQuietMs: 500,
      timeouts: { debounceMs: 400 },
    });
    const own = agent.ownHead;
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    await writeFile(join(dir, 'c.txt'), 'c');
    await until('the edit', () => agent.ownHead !== own);
    expect(await entries(agent)).toBe(2);
  });

  it('records a failed end in the sync error log', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 100 });
    const author = (agent as unknown as { _author: (...a: unknown[]) => Promise<void> })._author.bind(agent);
    vi.spyOn(agent as unknown as { _author: () => Promise<void> }, '_author').mockImplementation(
      async (...args: unknown[]) => {
        if (args[1] === 'close') throw new Error('the end went wrong');
        return author(...args);
      },
    );
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the error', () => {
      try {
        return readFileSync(join(dir, SYNC_ERROR_FILE), 'utf8').includes('the end went wrong');
      } catch {
        return false;
      }
    });
  });

  it('puts a head back that a pass queued before it holds', async () => {
    // The pass is in the lock when the head arrives; it opens an operation,
    // and the receive behind it finds the heads held.
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent, beacon } = await live({ operationQuietMs: 300 });
    const own = agent.ownHead;
    const inner = agent as unknown as {
      _passAfterOwnWrites: () => Promise<unknown>;
      _passDue: boolean;
    };
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inside = false;
    const real = inner._passAfterOwnWrites.bind(agent);
    // Held is the pass that sees b.txt: a file met for the first time is
    // deferred by the settle rule, so the pass before it finds nothing.
    vi.spyOn(inner, '_passAfterOwnWrites').mockImplementation(async () => {
      const tree = (await real()) as { trees: Map<string, { meta?: { relativePath?: string } }> };
      const seesB = [...tree.trees.values()].some((n) => n.meta?.relativePath === 'b.txt');
      if (seesB && !inside) {
        inside = true;
        await gate;
      }
      return tree;
    });
    await writeFile(join(dir, 'b.txt'), 'b');
    // A pass holds the lock, and none is due that would hold the heads.
    await until('a pass in the lock', () => inside && !inner._passDue);
    beacon('a-head-from-elsewhere');
    await sleep(50);
    release();
    await until('the edit', () => agent.ownHead !== own);
    await until('the head received', () => agent.antiEntropyStatus !== null);
    expect(agent.antiEntropyStatus?.hubRef).toBe('a-head-from-elsewhere');
  });

  it('drops the operation when the sync stops', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent, stopTo } = await live({ operationQuietMs: 200 });
    const own = agent.ownHead;
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    stopTo();
    expect(agent.operationOpen).toBe(false);
    await sleep(400);
    expect(agent.ownHead).toBe(own);
  });

  it('drops the operation when the agent is disposed', async () => {
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent } = await live({ operationQuietMs: 200 });
    await writeFile(join(dir, 'b.txt'), 'b');
    await until('the operation', () => agent.operationOpen);
    agent.dispose();
    expect(agent.operationOpen).toBe(false);
  });
});
