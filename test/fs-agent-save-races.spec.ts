// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// A person saves a file at the two moments the agent used to misread.
//
// 1. Right after the agent wrote that file. It read size and timestamp back
//    under the final name, so a save that landed between the rename and that
//    read was recorded as the agent's own write. It was never sent, and the
//    next head replaced it with no copy anywhere.
// 2. While the folder waits for the network's head. The save became part of
//    the folder's first state, so the folder shared no history with one that
//    started from the same files, and the save was a conflict with the version
//    it had replaced.
// .............................................................................

import { BsMem } from '@rljson/bs';
import { Connector, Db } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route, type RefStamp } from '@rljson/rljson';

import { readdirSync, readFileSync } from 'fs';
import { mkdir, rm, writeFile } from 'fs/promises';
import { basename, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FsAgent } from '../src/fs-agent.ts';
import { FsEditChain } from '../src/fs-edit-chain.ts';
import { announceAsPeer } from './chain-announce.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';

const TREE = 'fsTree';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs once, right after the agent renamed a file into place. */
let afterRename: ((target: string) => Promise<void>) | undefined;

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      await actual.rename(from, to);
      await afterRename?.(to);
    },
  };
});

const stamp = (n: number): RefStamp => ({
  domain: 'office',
  epoch: 1,
  hub: 'hub-a',
  n,
});

const until = async (
  check: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> => {
  for (let i = 0; i < 1500 && !(await check()); i++) await sleep(10);
  expect(await check(), `timed out waiting: ${what}`).toBe(true);
};

describe('FsAgent — a file saved at an awkward moment', () => {
  let nth = 0;
  let dir = '';
  let peerDir = '';
  let stops: Array<() => void> = [];
  let agents: FsAgent[] = [];

  beforeEach(async () => {
    nth++;
    dir = join(process.cwd(), `test-temp-save-races-${nth}`);
    peerDir = `${dir}-peer`;
    for (const d of [dir, peerDir]) {
      await rm(d, { recursive: true, force: true, maxRetries: 10 });
      await mkdir(d, { recursive: true });
    }
    stops = [];
    agents = [];
  });

  afterEach(async () => {
    afterRename = undefined;
    for (const stop of stops) stop();
    for (const agent of agents) agent.scanner.stopWatch();
    for (const d of [dir, peerDir]) {
      await rm(d, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  /**
   * An agent syncing `dir`, and a peer to hear from.
   * @param joinWaitMs - How long the folder waits for the network's head.
   * @returns The agent, its chain and the means to talk to it.
   */
  const start = async (joinWaitMs: number) => {
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg(TREE));
    const socket = new SocketMock();
    const connector = new Connector(db, Route.fromFlat(`/${TREE}`), socket);
    const bs = new BsMem();
    const agent = new FsAgent(dir, bs, {
      joinWaitMs,
      timeouts: { debounceMs: 1 },
    });
    agents.push(agent);
    stops.push(await agent.syncToDb(db, connector, TREE));
    stops.push(await agent.syncFromDb(db, connector, TREE));
    const chain = new FsEditChain(db, TREE);
    return {
      agent,
      /** The entry the agent's head names. */
      ownEntry: () => chain.entry(agent.ownHead as string),
      /**
       * Whether the agent's head — what every peer gets — holds this content.
       * @param path - The file.
       * @param content - What it should hold.
       * @returns Whether it does.
       */
      headHolds: async (path: string, content: string) =>
        (
          agent as unknown as { _ownContent: ReadonlyMap<string, string> }
        )._ownContent.get(path) === (await bs.setBlob(content)).blobId,
      /** The hub telling this node the stamp of its own head. */
      stampOwn: (by: RefStamp) =>
        socket.emit(connector.events.stamp, { r: agent.ownHead, stamp: by }),
      /** A peer's edit: what `peerDir` holds now, on top of `previous`. */
      peerSays: async (
        changed: string[],
        previous: string,
        by?: RefStamp,
      ) => {
        const peer = await announceAsPeer(db, TREE, {
          tree: await new FsAgent(peerDir, bs, ORIGIN_FIXTURE).extract(),
          changed,
          previous: [previous],
        });
        socket.emit(connector.events.ref, {
          o: 'remote-peer',
          r: peer.announcement,
          ...(by ? { stamp: by } : {}),
        });
        return peer.head;
      },
    };
  };

  /**
   * Saves `content` right after the agent wrote a file.
   * @param name - Which file.
   * @param content - What the person saves.
   * @returns Whether the save happened.
   */
  const saveRightAfterWrite = (name: RegExp, content: string) => {
    const saved = { done: false };
    afterRename = async (target) => {
      if (!name.test(basename(target))) return;
      afterRename = undefined;
      // A later timestamp, as every real save has.
      await sleep(20);
      await writeFile(target, content);
      saved.done = true;
    };
    return saved;
  };

  // ...........................................................................
  describe('right after the agent wrote that file', () => {
    it('is an edit on top of the head just applied', async () => {
      await writeFile(join(dir, 'doc.txt'), 'v1');
      const { agent, headHolds, ownEntry, peerSays } = await start(0);

      // The same size as what the agent wrote: size alone tells nothing.
      const saved = saveRightAfterWrite(/^doc\.txt$/, 'v3');
      await writeFile(join(peerDir, 'doc.txt'), 'v2');
      const applied = await peerSays(['doc.txt'], agent.ownHead as string);
      await until(
        async () => (await ownEntry())?.previous[0] === applied,
        'the save was authored on top of the applied head',
      );

      expect(saved.done).toBe(true);
      expect((await ownEntry())?.changed).toEqual(['doc.txt']);
      expect(await headHolds('doc.txt', 'v3')).toBe(true);
      expect(readFileSync(join(dir, 'doc.txt'), 'utf-8')).toBe('v3');
    });

    it('is part of the merge that wrote it', async () => {
      await writeFile(join(dir, 'doc.txt'), 'v1');
      const { agent, headHolds, peerSays } = await start(0);
      const root = agent.ownHead as string;
      await writeFile(join(dir, 'mine.txt'), 'mine');
      await until(() => agent.ownHead !== root, 'the own edit was authored');

      const saved = saveRightAfterWrite(/^doc\.txt$/, 'v3');
      await writeFile(join(peerDir, 'doc.txt'), 'v2');
      await peerSays(['doc.txt'], root);
      await until(() => headHolds('doc.txt', 'v3'), 'the head holds the save');

      expect(saved.done).toBe(true);
      expect(await headHolds('mine.txt', 'mine')).toBe(true);
      expect(readFileSync(join(dir, 'doc.txt'), 'utf-8')).toBe('v3');
    });

    it('is not lost when that file is a conflicted copy', async () => {
      await writeFile(join(dir, 'doc.txt'), 'v1');
      const { agent, headHolds, peerSays, stampOwn } = await start(0);
      const root = agent.ownHead as string;
      await writeFile(join(dir, 'doc.txt'), 'mine');
      await until(() => agent.ownHead !== root, 'the own edit was authored');
      stampOwn(stamp(2));

      // Another size: the size was read back with the timestamp.
      const saved = saveRightAfterWrite(/conflicted copy/, 'theirs, and more');
      await writeFile(join(peerDir, 'doc.txt'), 'theirs');
      await peerSays(['doc.txt'], root, stamp(1));
      await until(() => saved.done, 'the copy was written and saved over');
      const copy = readdirSync(dir).find((n) =>
        n.includes('conflicted copy'),
      ) as string;
      await until(
        () => headHolds(copy, 'theirs, and more'),
        'the head holds the save',
      );

      expect(await headHolds('doc.txt', 'mine')).toBe(true);
      expect(readFileSync(join(dir, copy), 'utf-8')).toBe('theirs, and more');
    });
  });

  // ...........................................................................
  describe('while the folder waits for the head of the network', () => {
    /**
     * The root a folder has that starts from what `dir` holds now.
     * @returns The head.
     */
    const rootOfStart = async (): Promise<string> => {
      const { agent } = await start(0);
      for (const stop of stops.splice(0)) stop();
      agent.scanner.stopWatch();
      return agent.ownHead as string;
    };

    it('is an edit of the state the folder started with', async () => {
      await writeFile(join(dir, 'doc.txt'), 'v1');
      await writeFile(join(dir, 'gone.txt'), 'gone');
      const root = await rootOfStart();

      const { agent, ownEntry } = await start(500);
      await writeFile(join(dir, 'doc.txt'), 'v2');
      await rm(join(dir, 'gone.txt'));
      expect(agent.ownHead).toBeUndefined();
      await until(
        async () => agent.ownHead !== undefined && agent.ownHead !== root,
        'the edit was authored',
      );

      const entry = await ownEntry();
      expect(entry?.previous).toEqual([root]);
      expect(entry?.changed).toEqual(['doc.txt']);
      expect(entry?.removed).toEqual(['gone.txt']);
    });

    it('is a deletion somebody chose, however many files it took', async () => {
      const names = Array.from({ length: 40 }, (_, i) => `f${i}.txt`);
      const gone = names.slice(0, 30);
      for (const name of names) await writeFile(join(dir, name), name);
      const root = await rootOfStart();

      const { agent, ownEntry } = await start(3_000);
      for (const name of gone) await rm(join(dir, name));
      // Seen by the watcher before the wait ends. A deletion nobody saw would
      // be held back: this many files gone at once looks like a lost folder.
      const { _watched: seen } = agent as unknown as { _watched: Set<string> };
      await until(() => gone.every((name) => seen.has(name)), 'all were seen');
      expect(agent.ownHead).toBeUndefined();
      await until(
        async () => agent.ownHead !== undefined && agent.ownHead !== root,
        'the deletion was authored',
      );

      const entry = await ownEntry();
      expect(entry?.previous).toEqual([root]);
      expect(entry?.removed).toEqual([...gone].sort());
    });

    it('changes nothing for a folder nobody touched', async () => {
      await writeFile(join(dir, 'doc.txt'), 'v1');
      const root = await rootOfStart();

      const { agent, ownEntry } = await start(100);
      await until(() => agent.ownHead !== undefined, 'the folder has a head');
      await sleep(100);

      expect(agent.ownHead).toBe(root);
      expect((await ownEntry())?.previous).toEqual([]);
    });
  });
});
