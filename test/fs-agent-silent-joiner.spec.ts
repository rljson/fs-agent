// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BsMem } from '@rljson/bs';
import { Connector, Db } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route } from '@rljson/rljson';

import { FsAgent } from '../src/fs-agent.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';

// A machine joining an idle network made EMPTINESS the current state.
//
// The network takes the newest claim as the truth, so an agent that announced
// its empty folder became that truth, and the bootstrap then handed emptiness
// back to everyone. The mass-delete guard stops that costing data, but it
// cannot make the joiner's folder fill: with its own empty tree as the latest
// ref there is nothing for the bootstrap to deliver.
//
// Measured on a large production folder: 0 of 3 642 files after 60 s, twice.
describe('FsAgent — an agent with nothing to say does not speak', () => {
  const dir = join(process.cwd(), 'test-temp-silent-joiner');

  /**
   * Everything a test started, torn down whether or not it got that far.
   *
   * Each test used to stop its own watcher on its last line, which is the one
   * line a failing assertion never reaches — so a single failure left a live
   * watcher holding the folder, `afterEach` blocked for its full 30 seconds
   * trying to remove it, and every later test in the file failed in the hook
   * rather than on its own merits. One assertion cost four.
   */
  const agents: FsAgent[] = [];
  const stops: Array<() => void> = [];

  beforeEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    await mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    for (const agent of agents.splice(0)) agent.scanner.stopWatch();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  /**
   * Waits for something to become true, rather than for a fixed time.
   *
   * A sleep long enough for a loaded Windows machine is wasted on every run
   * that did not need it, and a sleep short enough to be quick fails on the
   * one run that did — which is how these tests failed: the work was done at
   * 500ms and the assertion had stopped looking at 400.
   * @param check - What has to hold.
   * @param timeoutMs - How long to keep looking.
   */
  const until = async (
    check: () => boolean,
    timeoutMs = 10_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!check() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  const setup = async () => {
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg('fsTree'));
    const socket = new SocketMock();
    const connector = new Connector(db, Route.fromFlat('/fsTree+'), socket);
    const sent: string[] = [];
    const realSend = connector.send.bind(connector);
    connector.send = (ref: string) => {
      sent.push(ref);
      return realSend(ref);
    };
    return { db, connector, sent };
  };

  const agentFor = (bs: BsMem) => {
    const agent = new FsAgent(dir, bs, {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 1 },
    });
    agents.push(agent);
    return agent;
  };

  it('says nothing when the folder is empty and nothing is remembered', async () => {
    const { db, connector, sent } = await setup();
    const agent = agentFor(new BsMem());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    stops.push(await agent.syncToDb(db, connector, 'fsTree'));
    // An absence cannot be polled for: the only way to show that nothing is
    // said is to give it time and look.
    await new Promise((r) => setTimeout(r, 200));

    expect(sent).toEqual([]);

    warnSpy.mockRestore();
  });

  // The folder the USER emptied is a different thing entirely: this agent was
  // tracking it, so its emptiness is a fact about a folder rather than a claim
  // about a treeKey, and it still has to go out.
  it('still announces an emptying it was tracking', async () => {
    const { db, connector, sent } = await setup();
    const bs = new BsMem();
    await writeFile(join(dir, 'a.txt'), 'a');

    const agent = agentFor(bs);
    stops.push(await agent.syncToDb(db, connector, 'fsTree'));
    await until(() => sent.length >= 1);
    expect(sent.length).toBe(1);

    sent.length = 0;
    await rm(join(dir, 'a.txt'));
    // Polled: on Windows the scanner stats a vanished path four times (up to
    // ~480 ms) before it believes a deletion, so a fixed 400 ms ended before
    // the push on every Windows run.
    await until(() => sent.length > 0);

    expect(sent.length).toBeGreaterThan(0);
  });

  it('speaks as soon as it has something of its own', async () => {
    const { db, connector, sent } = await setup();
    const agent = agentFor(new BsMem());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    stops.push(await agent.syncToDb(db, connector, 'fsTree'));
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toEqual([]);

    await writeFile(join(dir, 'mine.txt'), 'mine');
    await until(() => sent.length > 0);

    expect(sent.length).toBeGreaterThan(0);

    warnSpy.mockRestore();
  });

  // Deliberately conservative. A user who creates a folder and puts a directory
  // in it has made a statement about what should be there, and the silence is
  // only right for an agent that has established nothing at all. The other way
  // round, a folder holding only directories would never advertise until
  // something else happened to change.
  it('speaks for a folder holding only a directory', async () => {
    const { db, connector, sent } = await setup();
    await mkdir(join(dir, 'empty-dir'), { recursive: true });

    const agent = agentFor(new BsMem());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    stops.push(await agent.syncToDb(db, connector, 'fsTree'));
    await until(() => sent.length >= 1);

    expect(sent.length).toBe(1);
    expect(
      warnSpy.mock.calls.some((c) => String(c[0]).includes('joining quietly')),
    ).toBe(false);

    warnSpy.mockRestore();
  });

});
