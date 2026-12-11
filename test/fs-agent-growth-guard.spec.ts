// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// An edit adds at most the limit, and going back to the head loses nothing.
//
// New content — what the head holds nowhere — is what every peer has to
// fetch. A node whose local work adds more than its limit sends none of it:
// nothing is stored, appended or announced, a `growth/refused` signal says so
// once, and `growthRefusal` names it until the folder adds no more than the
// limit. A person then rolls the work back, takes it out of the sync or
// raises the limit. The rollback moves every new or changed path aside and
// writes the head's versions back; it never deletes a file.
// .............................................................................

import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BsMem } from '@rljson/bs';
import { Connector, Db } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route } from '@rljson/rljson';

import {
  FsAgent,
  GrowthRefusedError,
  RECOVERED_DIR,
  type FsAgentOptions,
} from '../src/fs-agent.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('FsAgent — the limit on what an edit adds', () => {
  let nth = 0;
  let dir = '';
  const stops: Array<() => void> = [];
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    nth++;
    dir = join(process.cwd(), `test-temp-growth-${nth}`);
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    await mkdir(dir, { recursive: true });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    errSpy.mockRestore();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  /** Writes a file of `bytes` bytes, its content its own. */
  const put = async (path: string, bytes: number) => {
    const full = join(dir, ...path.split('/'));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, `${path}:`.padEnd(bytes, 'x'));
  };

  /** Starts a live agent on `dir`, the origin of its history. */
  const live = async (options: FsAgentOptions = {}) => {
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
    stops.push(await agent.syncToDb(db, connector, 'fsTree'));
    stops.push(await agent.syncFromDb(db, connector, 'fsTree'));
    stops.push(() => agent.dispose());
    return agent;
  };

  /** Waits until `check` holds. */
  const until = async (what: string, check: () => boolean, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await sleep(10);
    }
  };

  /** The files of the folder, the agent's own bookkeeping left out. */
  const files = async (at = dir, prefix = ''): Promise<string[]> => {
    const found: string[] = [];
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.name.startsWith('.fsagent') || entry.name.startsWith('.sync')) {
        continue;
      }
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        found.push(...(await files(join(at, entry.name), `${path}/`)));
      } else {
        found.push(path);
      }
    }
    return found.sort();
  };

  const kinds = (agent: FsAgent) => agent.signals.map((s) => s.kind);

  // ...........................................................................
  describe('growthLimit', () => {
    it('sends no edit that adds more than the limit, and says so once', async () => {
      await put('a.txt', 10);
      const agent = await live({ growthLimit: 100 });
      const own = agent.ownHead;
      expect(own).toBeDefined();

      await put('big.bin', 200);
      await until('the refusal', () => agent.growthRefusal !== undefined);
      expect(agent.growthRefusal).toMatchObject({
        bytes: 200,
        limit: 100,
        paths: ['big.bin'],
      });
      expect(agent.ownHead, 'nothing was appended or announced').toBe(own);

      await put('more.bin', 50);
      await until('the larger refusal', () => agent.growthRefusal?.bytes === 250);
      expect(agent.growthRefusal?.paths).toEqual(['big.bin', 'more.bin']);
      expect(kinds(agent).filter((k) => k === 'growth/refused')).toHaveLength(1);
      const [signal] = agent.signalsNeedingAction;
      expect(signal).toMatchObject({
        kind: 'growth/refused',
        action: 'required',
        decidedBy: 'guard',
        paths: ['big.bin'],
      });
      expect(signal.detail).toContain('0.0 MB of new content in 1 file(s)');
      expect(
        errSpy.mock.calls.some((c) => String(c[0]).includes('GROWTH REFUSED')),
      ).toBe(true);
    });

    it('sends again once the folder adds no more than the limit', async () => {
      await put('a.txt', 10);
      const agent = await live({ growthLimit: 100 });
      const own = agent.ownHead;
      await put('big.bin', 200);
      await until('the refusal', () => agent.growthRefusal !== undefined);

      await rm(join(dir, 'big.bin'));
      await put('small.txt', 20);
      await until('the edit', () => agent.ownHead !== own);
      expect(agent.growthRefusal).toBeUndefined();
    });

    it('judges the first state of a folder like any edit', async () => {
      await put('a.txt', 60);
      await put('b.txt', 60);
      const agent = await live({ growthLimit: 100 });
      expect(agent.ownHead).toBeUndefined();
      expect(agent.growthRefusal).toMatchObject({ bytes: 120, limit: 100 });

      await rm(join(dir, 'b.txt'));
      await until('the root', () => agent.ownHead !== undefined);
      expect(agent.growthRefusal).toBeUndefined();
    });

    it('counts a move inside the folder as nothing', async () => {
      // Counted, the move and the new file would be 49 bytes, above 45.
      await put('a.txt', 40);
      const agent = await live({ growthLimit: 45 });
      const own = agent.ownHead;
      await mkdir(join(dir, 'sub'));
      await rename(join(dir, 'a.txt'), join(dir, 'sub', 'a.txt'));
      await put('copy.txt', 1);
      await until('the move', () => agent.ownHead !== own);
      expect(agent.growthRefusal).toBeUndefined();
    });
  });

  // ...........................................................................
  describe('restoreRevision(head)', () => {
    it('refuses while local work is refused for its size, and changes nothing', async () => {
      await put('a.txt', 10);
      const agent = await live({ growthLimit: 100 });
      const own = agent.ownHead as string;
      await put('big.bin', 200);
      await until('the refusal', () => agent.growthRefusal !== undefined);

      await expect(agent.restoreRevision(own)).rejects.toBeInstanceOf(
        GrowthRefusedError,
      );
      await expect(agent.restoreRevision(own)).rejects.toThrow(
        'adds 200 bytes of new content, more than the limit of 100',
      );
      expect(await files()).toEqual(['a.txt', 'big.bin']);
    });
  });

  // ...........................................................................
  describe('rollBackToHead()', () => {
    /** The one folder a rollback kept its files in. */
    const place = async () => {
      const [only, ...more] = await readdir(join(dir, RECOVERED_DIR));
      expect(more).toEqual([]);
      return `${RECOVERED_DIR}/${only}`;
    };

    it('puts the folder back to its head and keeps every change aside', async () => {
      await put('a.txt', 10);
      await put('b.txt', 10);
      await put('keep/k.txt', 10);
      const agent = await live({ growthLimit: 100 });
      const own = agent.ownHead;

      // All of it in one pass: the watcher would send the small changes
      // before the large one arrives.
      agent.scanner.stopWatch();
      await writeFile(join(dir, 'a.txt'), 'changed here');
      await writeFile(join(dir, 'keep', 'k.txt'), 'mine too');
      await rm(join(dir, 'b.txt'));
      await put('new/deep/x.bin', 200);
      await put('c.txt', 5);
      await agent.scanner.scan();
      (agent as unknown as { _authorSoon: () => void })._authorSoon();
      await until('the refusal', () => agent.growthRefusal !== undefined);

      const result = await agent.rollBackToHead();
      const kept = await place();
      expect(result).toEqual({
        outcome: 'rolledBack',
        kept: {
          'a.txt': `${kept}/a.txt`,
          'c.txt': `${kept}/c.txt`,
          'keep/k.txt': `${kept}/keep/k.txt`,
          new: `${kept}/new`,
        },
        left: [],
      });
      expect(await files()).toEqual(['a.txt', 'b.txt', 'keep/k.txt']);
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('a.txt:'.padEnd(10, 'x'));
      expect(await readFile(join(dir, ...kept.split('/'), 'a.txt'), 'utf8')).toBe(
        'changed here',
      );
      expect(existsSync(join(dir, ...kept.split('/'), 'new', 'deep', 'x.bin'))).toBe(
        true,
      );
      expect(agent.growthRefusal).toBeUndefined();
      expect(agent.ownHead, 'nothing was authored').toBe(own);
      const signal = agent.signals.find((s) => s.kind === 'growth/rolledBack');
      expect(signal).toMatchObject({
        action: 'review',
        paths: ['a.txt', 'c.txt', 'keep/k.txt', 'new'],
      });
      expect(signal?.detail).toContain('4 new or changed path(s) were moved');
      expect(signal?.detail).toContain('3 written back from the head.');
    });

    it('moves a directory that replaced a file, and writes the file back', async () => {
      await put('p', 10);
      const agent = await live();
      agent.scanner.stopWatch();
      await rm(join(dir, 'p'));
      await put('p/q.txt', 5);
      const result = await agent.rollBackToHead();
      const kept = await place();
      expect(result.kept).toEqual({ p: `${kept}/p` });
      expect(await files()).toEqual(['p']);
    });

    it('changes nothing, and says nothing, when the folder is its head', async () => {
      await put('a.txt', 10);
      const agent = await live();
      expect(await agent.rollBackToHead()).toEqual({
        outcome: 'rolledBack',
        kept: {},
        left: [],
      });
      expect(kinds(agent)).not.toContain('growth/rolledBack');
      expect(existsSync(join(dir, RECOVERED_DIR))).toBe(false);
    });

    it('keeps a second rollback in the same second apart from the first', async () => {
      await put('a.txt', 10);
      const agent = await live();
      agent.scanner.stopWatch();
      const iso = vi
        .spyOn(Date.prototype, 'toISOString')
        .mockReturnValue('2026-12-08T11:55:14.000Z');
      try {
        await put('one.txt', 5);
        await agent.rollBackToHead();
        await put('two.txt', 5);
        await agent.rollBackToHead();
      } finally {
        iso.mockRestore();
      }
      expect((await readdir(join(dir, RECOVERED_DIR))).sort()).toEqual([
        'rollback 2026-12-08 11-55-14',
        'rollback 2026-12-08 11-55-14 (2)',
      ]);
    });

    it('leaves a path it cannot move where it is, overwrites nothing, and asks', async () => {
      await put('a.txt', 10);
      const agent = await live();
      agent.scanner.stopWatch();
      await writeFile(join(dir, 'a.txt'), 'mine');
      await put('c.txt', 5);
      vi.spyOn(
        agent as unknown as { _setAside: () => Promise<void> },
        '_setAside',
      ).mockResolvedValue(undefined);

      const result = await agent.rollBackToHead();
      expect(result).toEqual({
        outcome: 'rolledBack',
        kept: {},
        left: ['a.txt', 'c.txt'],
      });
      expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('mine');
      const signal = agent.signals.find((s) => s.kind === 'growth/rolledBack');
      expect(signal?.action).toBe('required');
      expect(signal?.detail).toContain('2 could not be moved');
    });

    it('waits while a file is still being written', async () => {
      await put('a.txt', 10);
      const agent = await live();
      vi.spyOn(agent.scanner, 'deferred', 'get').mockReturnValue(['a.txt']);
      vi.spyOn(agent.scanner, 'settleMs', 'get').mockReturnValue(0);
      expect(await agent.rollBackToHead()).toEqual({
        outcome: 'busy',
        kept: {},
        left: [],
      });
    });

    it('changes nothing when the head cannot be read', async () => {
      await put('a.txt', 10);
      const agent = await live();
      await put('c.txt', 5);
      vi.spyOn(
        agent as unknown as { _treeOf: () => Promise<undefined> },
        '_treeOf',
      ).mockResolvedValue(undefined);
      expect(await agent.rollBackToHead()).toEqual({
        outcome: 'unknown',
        kept: {},
        left: [],
      });
      expect(await files()).toEqual(['a.txt', 'c.txt']);
    });

    it('refuses before the folder syncs', async () => {
      const agent = new FsAgent(dir);
      await expect(agent.rollBackToHead()).rejects.toThrow(
        'rollBackToHead: no head to go back to',
      );
    });
  });
});
