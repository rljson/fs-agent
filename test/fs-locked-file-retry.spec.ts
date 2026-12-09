// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// A locked file must not cost a node the edit it was carrying.
//
// `PartialRestoreError` has always said what it means: the bytes are here and
// the file is merely busy, "not yet" rather than "never". The receive loop did
// not act on that difference. Every failed receive was logged and left for the
// hub to say its state again — right for a decision this node cannot make, and
// wrong for a lock, which ends by itself.
//
// WHAT THIS COST, MEASURED. Two nodes had both edited the same 60 MB file and
// met again. The receiving node's own scanner was reading that file to store
// its bytes, and on Windows an open handle refuses the rename an apply makes
// onto the same path. The half-second of rename retries did not outlast a scan
// of that size, so the apply was abandoned — and nothing tried it again. Both
// versions existed, the chain was complete, the link was healthy, and neither
// node ever saw the other's work. In the test suite it showed up only as
// `Timed out after 120000 ms`.
//
// The folder's own scanner is the likeliest holder of a file this folder is
// about to be given, so this is not an exotic case; it is the ordinary one,
// hidden behind a machine fast enough to finish the scan first.
// .............................................................................

import { BsMem } from '@rljson/bs';
import { Connector, Db, stateBeaconEvent } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route } from '@rljson/rljson';

import { existsSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FsAgent,
  LOCKED_RETRY_MS,
  PartialRestoreError,
} from '../src/fs-agent.ts';
import { announceAsPeer } from './chain-announce.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';

const TREE = 'fsTree';

describe('a head a locked file stopped', () => {
  let dir = '';
  let nth = 0;
  const stops: Array<() => void> = [];
  const agents: FsAgent[] = [];

  beforeEach(async () => {
    dir = join(process.cwd(), `test-temp-locked-retry-${++nth}`);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    await mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    for (const agent of agents.splice(0)) {
      agent.scanner.stopWatch();
      agent.dispose();
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /**
   * Waits until `check` holds.
   * @param what - What is waited for, for the failure message.
   * @param check - The condition.
   * @param timeoutMs - How long to allow.
   */
  const until = async (
    what: string,
    check: () => boolean,
    timeoutMs = 30_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await sleep(20);
    }
  };

  /**
   * An agent syncing the temp folder, plus a way to play the hub's beacon.
   * @returns The agent, its db, and a `beacon` that says a head.
   */
  const start = async () => {
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg(TREE));
    const socket = new SocketMock();
    const connector = new Connector(db, Route.fromFlat(`/${TREE}`), socket, {
      causalOrdering: true,
      includeClientIdentity: true,
    });
    const agent = new FsAgent(dir, new BsMem(), {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 1 },
    });
    agents.push(agent);
    stops.push(await agent.syncToDb(db, connector, TREE));
    stops.push(await agent.syncFromDb(db, connector, TREE));
    return {
      agent,
      db,
      beacon: (head: string) =>
        socket.emit(stateBeaconEvent(connector.route.flat), { r: head }),
    };
  };

  /**
   * A peer's edit that adds one file on top of this node's head.
   * @param agent - This node's agent, whose blob store the peer shares.
   * @param db - The db to announce into.
   * @param previous - The head the peer builds on.
   * @returns The announced head.
   */
  const peerAdds = async (
    agent: FsAgent,
    db: Db,
    previous: string,
  ): Promise<string> => {
    const peerDir = `${dir}-peer`;
    await mkdir(peerDir, { recursive: true });
    await writeFile(join(peerDir, 'a.txt'), 'a');
    await writeFile(join(peerDir, 'theirs.txt'), 'theirs');
    const peerAgent = new FsAgent(peerDir, agent.bs, ORIGIN_FIXTURE);
    const peer = await announceAsPeer(db, TREE, {
      tree: await peerAgent.extract(),
      changed: ['theirs.txt'],
      previous: [previous],
    });
    peerAgent.scanner.stopWatch();
    await rm(peerDir, { recursive: true, force: true, maxRetries: 10 });
    return peer.head;
  };

  // ...........................................................................
  it('arrives anyway, once the file is let go', async () => {
    // THE REGRESSION THIS GUARDS. Without the retry the first refusal is the
    // last word, and `theirs.txt` never lands however long anybody waits.
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent, db, beacon } = await start();
    const own = agent.ownHead as string;
    const head = await peerAdds(agent, db, own);

    // The file is held for the first apply and free for the next — what this
    // node's own scanner does to a file it is reading into blob storage.
    const real = agent.restore.bind(agent);
    let refusals = 0;
    const spy = vi.spyOn(agent, 'restore').mockImplementation(async (...args) => {
      if (refusals === 0) {
        refusals++;
        throw new PartialRestoreError(['theirs.txt']);
      }
      return real(...args);
    });

    beacon(head);
    await until('the refused apply', () => refusals === 1);
    expect(
      existsSync(join(dir, 'theirs.txt')),
      'the apply was refused, so nothing should be written yet',
    ).toBe(false);

    await until(
      'the peer\'s file after the lock cleared',
      () => existsSync(join(dir, 'theirs.txt')),
    );
    // Polled, not asserted: the file is written before the head is adopted,
    // so under load the two are visibly apart for a moment.
    await until('the head to be adopted', () => agent.ownHead === head);
    spy.mockRestore();
  }, 60_000);

  // ...........................................................................
  it('stops asking, and leaves the hub to bring it back', async () => {
    // A file somebody has open in an editor is held all afternoon, and a timer
    // that never ends would ask across every minute of it.
    const { agent } = await start();
    const inner = agent as unknown as {
      _retryWhenUnlocked(head: string): void;
      _lockedRetry?: { head: string; times: number };
    };

    for (let i = 0; i < LOCKED_RETRY_MS.length; i++) {
      inner._retryWhenUnlocked('aHead');
      expect(inner._lockedRetry?.times, `after ${i + 1} refusals`).toBe(i + 1);
    }
    // One more than the list has pauses for.
    inner._retryWhenUnlocked('aHead');
    expect(
      inner._lockedRetry,
      'it kept waiting past its last pause',
    ).toBeUndefined();
  });

  // ...........................................................................
  it('counts afresh for a different head', async () => {
    const { agent } = await start();
    const inner = agent as unknown as {
      _retryWhenUnlocked(head: string): void;
      _lockedRetry?: { head: string; times: number };
    };

    inner._retryWhenUnlocked('oneHead');
    inner._retryWhenUnlocked('oneHead');
    expect(inner._lockedRetry?.times).toBe(2);
    inner._retryWhenUnlocked('anotherHead');
    expect(inner._lockedRetry?.head).toBe('anotherHead');
    expect(inner._lockedRetry?.times).toBe(1);
  });

  // ...........................................................................
  it('does not wait for a lock that was not the reason', async () => {
    // Everything other than a locked file keeps the behaviour it had: logged,
    // and left for the hub's next word. A node that re-asked for a head whose
    // blob nobody holds would ask forever.
    await writeFile(join(dir, 'a.txt'), 'a');
    const { agent, db, beacon } = await start();
    const head = await peerAdds(agent, db, agent.ownHead as string);
    const inner = agent as unknown as { _lockedRetry?: unknown };

    const spy = vi
      .spyOn(agent, 'restore')
      .mockRejectedValue(new Error('something else entirely'));
    beacon(head);
    await sleep(500);

    expect(inner._lockedRetry, 'it waited for a lock nobody reported')
      .toBeUndefined();
    spy.mockRestore();
  }, 60_000);

  // ...........................................................................
  it('stops waiting when the sync stops', async () => {
    // The timers are unref'd, so this was never what kept a process alive — it
    // is a node asking a connector that is being torn down.
    const { agent } = await start();
    const inner = agent as unknown as {
      _retryWhenUnlocked(head: string): void;
      _lockedRetry?: unknown;
    };

    inner._retryWhenUnlocked('aHead');
    expect(inner._lockedRetry).toBeDefined();
    for (const stop of stops.splice(0)) stop();
    expect(inner._lockedRetry, 'a stopped sync kept waiting').toBeUndefined();
  });

  // ...........................................................................
  it('stops waiting when the agent is disposed', async () => {
    const { agent } = await start();
    const inner = agent as unknown as {
      _retryWhenUnlocked(head: string): void;
      _lockedRetry?: unknown;
    };

    inner._retryWhenUnlocked('aHead');
    agent.dispose();
    expect(inner._lockedRetry).toBeUndefined();
    // A second dispose is a no-op rather than a throw.
    agent.dispose();
    expect(inner._lockedRetry).toBeUndefined();
  });
});
