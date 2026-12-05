// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// F5 / C7 — measure the steps, not just the total.
//
// *"Im Schnitt 3 Sekunden, im schlechtesten Fall 84. Alle Zeitbudgets der
// Testsuite hängen an dieser Zahl."* And why nobody could say more than that:
// *"Bisher wird nur die Gesamtzeit gemessen. Die einzelnen Schritte mitmessen —
// Scan, Prüfsumme, Ablage, Meldung, Abholen, Schreiben —, sonst rät man."*
//
// A total says a sync was slow. It does not say whether the folder was being
// hashed, a blob was crossing the network, or a disk was writing — and those
// have different causes and different people to talk to. The 84-second outlier
// is unexplainable without this split, and every budget in a real fleet suite is
// derived from it.
//
// These tests do not assert durations: a number measured on one laptop means
// nothing on another, and a test that pins one is flaky by construction. They
// assert that each stage IS measured and attributed to the right side, which is
// what makes a real fleet's numbers readable.
// .............................................................................

import { BsMem } from '@rljson/bs';
import { Connector, Db } from '@rljson/db';
import { IoMem, SocketMock } from '@rljson/io';
import { createTreesTableCfg, Route } from '@rljson/rljson';

import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ALWAYS_LOG_ABOVE_MS,
  FsAgent,
  TIMINGS_LOG_INTERVAL_MS,
  timingsLogIntervalMs,
  type StageReport,
} from '../src/fs-agent.ts';
import { ORIGIN_FIXTURE } from './origin-fixture.ts';
import { FsDbAdapter } from '../src/fs-db-adapter.ts';

const TREE = 'fsTree';

describe('F5 — per-stage timings', () => {
  let dir = '';
  let nth = 0;
  const stops: Array<() => void> = [];
  const agents: FsAgent[] = [];

  beforeEach(async () => {
    dir = join(process.cwd(), `test-temp-timings-${++nth}`);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    await mkdir(dir, { recursive: true });
  });

  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    for (const agent of agents.splice(0)) agent.scanner.stopWatch();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // ...........................................................................
  it('reports nothing before anything has run', async () => {
    // A stage absent means it has not happened, which is information. A stage
    // reported as 0 would read as "instant".
    const agent = new FsAgent(dir, new BsMem(), ORIGIN_FIXTURE);
    agents.push(agent);
    expect(agent.stageTimings).toEqual({});
  });

  // ...........................................................................
  it('attributes the send side: scan and announce', async () => {
    await writeFile(join(dir, 'a.txt'), 'a'.repeat(5_000));
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg(TREE));
    const connector = new Connector(
      db,
      Route.fromFlat(`/${TREE}`),
      new SocketMock(),
      { causalOrdering: true, includeClientIdentity: true },
    );
    const agent = new FsAgent(dir, new BsMem(), {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 20 },
    });
    agents.push(agent);
    stops.push(await agent.syncToDb(db, connector, TREE));
    await sleep(900);
    await writeFile(join(dir, 'b.txt'), 'b'.repeat(5_000));
    await sleep(900);

    const t = agent.stageTimings;
    expect(Object.keys(t).sort(), JSON.stringify(t)).toContain('push.scan');
    expect(Object.keys(t), JSON.stringify(t)).toContain('push.announce');
    // Measured, not merely present: a stage that never records is a stage
    // reported as instant forever.
    for (const stage of ['push.scan', 'push.announce']) {
      expect(t[stage], `${stage} is not a number`).toBeTypeOf('number');
      expect(t[stage]).toBeGreaterThanOrEqual(0);
    }
  }, 60_000);

  // ...........................................................................
  it('attributes the receive side: fetch, write and re-derive', async () => {
    // The three steps an apply is made of, and the ones the register names as
    // "Abholen" and "Schreiben". Separating them is what tells a reader
    // whether the 84 seconds were the network or the disk.
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg(TREE));
    const bs = new BsMem();

    const source = join(dir, 'source');
    await mkdir(source, { recursive: true });
    for (let i = 0; i < 20; i++) {
      await writeFile(join(source, `f-${i}.txt`), `c-${i}`.repeat(500));
    }
    const sender = new FsAgent(source, bs, ORIGIN_FIXTURE);
    agents.push(sender);
    const ref = await new FsDbAdapter(db, TREE).storeFsTree(
      await sender.extract(),
      { skipNotification: true },
    );

    const target = join(dir, 'target');
    await mkdir(target, { recursive: true });
    const receiver = new FsAgent(target, bs, ORIGIN_FIXTURE);
    agents.push(receiver);
    const connector = new Connector(
      db,
      Route.fromFlat(`/${TREE}`),
      new SocketMock(),
      { causalOrdering: true, includeClientIdentity: true },
    );
    stops.push(
      await receiver.syncFromDb(db, connector, TREE, { cleanTarget: true }),
    );
    (connector as unknown as { socket: { emit: (e: string, p: unknown) => void } })
      .socket?.emit?.(connector.events.ref, { o: 'peer', r: ref });
    // Driven directly as well, so the test does not depend on a transport
    // detail to prove that the stages are attributed.
    await receiver.loadFromDb(db, TREE, ref, target, { cleanTarget: true });

    const t = receiver.stageTimings;
    for (const stage of ['apply.fetch', 'apply.write']) {
      expect(t[stage], `${stage} was never measured: ${JSON.stringify(t)}`)
        .toBeTypeOf('number');
    }
    // The send and receive sides are kept apart, or a reader cannot tell
    // which machine was slow.
    expect(Object.keys(t).some((k) => k.startsWith('apply.'))).toBe(true);
  }, 60_000);

  // ...........................................................................
  it('splits the scan into checksumming and storing', async () => {
    // The two halves a slow scan is made of, and they have different causes:
    // blob storage behind a disk or a network on one side, the sheer number
    // of entries on the other. A total over both names neither.
    await mkdir(join(dir, 'sub'), { recursive: true });
    for (let i = 0; i < 10; i++) {
      await writeFile(join(dir, 'sub', `f-${i}.txt`), `${i}`.repeat(20_000));
    }
    const agent = new FsAgent(dir, new BsMem(), ORIGIN_FIXTURE);
    agents.push(agent);
    await agent.extract();

    const t = agent.stageTimings;
    for (const stage of ['push.scan', 'push.hash', 'push.store']) {
      expect(t[stage], `${stage} was never measured: ${JSON.stringify(t)}`)
        .toBeTypeOf('number');
    }
    // Both lie INSIDE the scan. A part that came out larger than the whole
    // would mean they are being measured in different places.
    expect(t['push.hash']).toBeLessThanOrEqual(t['push.scan'] + 1);
    expect(t['push.store']).toBeLessThanOrEqual(t['push.scan'] + 1);
  }, 60_000);

  // ...........................................................................
  it('drops a stage the newest cycle never ran', async () => {
    // A scan that reads no file stores nothing. Carrying the previous scan's
    // figure forward would leave a number standing that this cycle never
    // spent — and every budget derived from it would be derived from a run
    // that already finished.
    await writeFile(join(dir, 'a.txt'), 'a'.repeat(20_000));
    const agent = new FsAgent(dir, new BsMem(), ORIGIN_FIXTURE);
    agents.push(agent);
    await agent.extract();
    expect(agent.stageTimings['push.store']).toBeTypeOf('number');

    await rm(join(dir, 'a.txt'));
    await agent.extract();

    const t = agent.stageTimings;
    expect(t['push.store'], JSON.stringify(t)).toBeUndefined();
    // The scan itself still ran, and still hashed the folder it found.
    expect(t['push.scan']).toBeTypeOf('number');
    expect(t['push.hash']).toBeTypeOf('number');
  }, 60_000);

  // ...........................................................................
  it('reports the LAST cycle, not a running total', async () => {
    // A total never resets and answers a different question. What a budget
    // needs is "what did the slow one cost", and that means the figure has to
    // be replaced each cycle rather than accumulated.
    await writeFile(join(dir, 'big.txt'), 'x'.repeat(2_000_000));
    const agent = new FsAgent(dir, new BsMem(), ORIGIN_FIXTURE);
    agents.push(agent);
    await agent.extract();
    const afterBig = agent.stageTimings['push.scan'];

    await rm(join(dir, 'big.txt'));
    await writeFile(join(dir, 'tiny.txt'), 'x');
    await agent.extract();
    const afterTiny = agent.stageTimings['push.scan'];

    expect(afterBig).toBeTypeOf('number');
    expect(afterTiny).toBeTypeOf('number');
    // Not the sum of the two — which is what an accumulating counter would
    // give, and would make every later cycle look worse than it was.
    expect(afterTiny).toBeLessThanOrEqual(afterBig + 1);
  }, 60_000);

  // ...........................................................................
  it('hands every finished apply to the host that asked for it', async () => {
    // The figures are only worth measuring if something can read them. A host
    // — an E2E suite, a running fleet — gets them without this package
    // deciding where they belong.
    const reports: StageReport[] = [];
    const bs = new BsMem();

    const source = join(dir, 'source');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'f.txt'), 'f'.repeat(5_000));
    const sender = new FsAgent(source, bs, ORIGIN_FIXTURE);
    agents.push(sender);
    const tree = await sender.extract();

    const target = join(dir, 'target');
    await mkdir(target, { recursive: true });
    const receiver = new FsAgent(target, bs, {
      ...ORIGIN_FIXTURE,
      onTimings: (report) => reports.push(report),
    });
    agents.push(receiver);
    await receiver.restore(tree, target, { cleanTarget: true });

    expect(reports.length, JSON.stringify(reports)).toBe(1);
    const [report] = reports;
    expect(report.side).toBe('apply');
    expect(report.totalMs).toBeTypeOf('number');
    // Whole milliseconds: these numbers are read by people and compared with
    // budgets, and a fraction of a millisecond is noise in both.
    expect(Number.isInteger(report.totalMs)).toBe(true);
    expect(Object.keys(report.stages)).toContain('apply.write');
    for (const ms of Object.values(report.stages)) {
      expect(Number.isInteger(ms)).toBe(true);
    }
  }, 60_000);

  // ...........................................................................
  it('does not let a host that throws take the sync down', async () => {
    // The figures are a diagnostic; the folder is the work. A reporting
    // callback that fails must not cost the restore it was reporting on.
    await writeFile(join(dir, 'f.txt'), 'f');
    const bs = new BsMem();
    const sender = new FsAgent(dir, bs, ORIGIN_FIXTURE);
    agents.push(sender);
    const tree = await sender.extract();

    const target = join(dir, 'target');
    await mkdir(target, { recursive: true });
    const receiver = new FsAgent(target, bs, {
      ...ORIGIN_FIXTURE,
      onTimings: () => {
        throw new Error('the host cannot cope with numbers');
      },
    });
    agents.push(receiver);

    await expect(
      receiver.restore(tree, target, { cleanTarget: true }),
    ).resolves.toBeUndefined();
  }, 60_000);

  // ...........................................................................
  it('keeps the built-in line off unless it is asked for', async () => {
    // A package that writes to someone's console uninvited is a package that
    // gets its output filtered out, and with it everything worth reading.
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await writeFile(join(dir, 'f.txt'), 'f');
      const bs = new BsMem();
      const sender = new FsAgent(dir, bs, ORIGIN_FIXTURE);
      agents.push(sender);
      const tree = await sender.extract();

      const target = join(dir, 'target');
      await mkdir(target, { recursive: true });
      const quiet = new FsAgent(target, bs, ORIGIN_FIXTURE);
      agents.push(quiet);
      await quiet.restore(tree, target, { cleanTarget: true });
      expect(info).not.toHaveBeenCalled();

      const loud = new FsAgent(target, bs, {
        ...ORIGIN_FIXTURE,
        logTimings: true,
        logName: 'LOUD',
      });
      agents.push(loud);
      await loud.restore(tree, target, { cleanTarget: true });
      expect(info).toHaveBeenCalledTimes(1);
      const [line] = info.mock.calls[0] as [string];
      expect(line).toContain('[FsAgent LOUD]');
      expect(line).toContain('apply');
      expect(line).toContain('apply.write=');
    } finally {
      info.mockRestore();
    }
  }, 60_000);

  // ...........................................................................
  it('rate-limits the line, and never drops a slow cycle', async () => {
    // "Full-Log darf nicht das gesamte System ausknocken." A busy folder
    // finishes a cycle every few milliseconds, and a line each costs more
    // than the sync it describes — but the slow cycle is the whole reason
    // anyone turned the log on, so it is never the one held back.
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await writeFile(join(dir, 'f.txt'), 'f');
      const bs = new BsMem();
      const sender = new FsAgent(dir, bs, ORIGIN_FIXTURE);
      agents.push(sender);
      const tree = await sender.extract();

      const target = join(dir, 'target');
      await mkdir(target, { recursive: true });
      const agent = new FsAgent(target, bs, {
        ...ORIGIN_FIXTURE,
        logTimings: true,
      });
      agents.push(agent);

      // Four applies back to back, well inside one interval.
      for (let i = 0; i < 4; i++) {
        await agent.restore(tree, target, { cleanTarget: true });
      }
      expect(TIMINGS_LOG_INTERVAL_MS).toBeGreaterThan(0);
      expect(info).toHaveBeenCalledTimes(1);

      // A cycle over the threshold goes out whatever the limit says.
      const slow = agent as unknown as {
        _reportTimings: (
          side: 'apply',
          startedAt: number,
          stages: readonly string[],
        ) => void;
      };
      slow._reportTimings(
        'apply',
        performance.now() - (ALWAYS_LOG_ABOVE_MS + 500),
        ['apply.write'],
      );
      expect(info).toHaveBeenCalledTimes(2);

      // And a cycle that measured no stage at all says so cleanly. A
      // reannounce does no scanning, so there is nothing to break down, and
      // a line ending in a dangling "— " is the kind of detail that makes
      // somebody distrust the numbers beside it.
      info.mockClear();
      (
        slow as unknown as {
          _reportTimings: (
            side: 'push',
            startedAt: number,
            stages: readonly string[],
          ) => void;
        }
      )._reportTimings(
        'push',
        performance.now() - (ALWAYS_LOG_ABOVE_MS + 500),
        [],
      );
      const line = String(info.mock.calls[0]?.[0]);
      expect(line).toContain('push');
      expect(line, 'a breakdown dash with nothing after it').not.toContain('—');
    } finally {
      info.mockRestore();
    }
  }, 60_000);

  // ...........................................................................
  // What the review of #115 found: the figures were right for a one-shot
  // `extract`, and wrong for every push a RUNNING agent makes — which is all
  // of them in the lab the measurement exists for.

  /**
   * Starts a live sync over an in-memory db, as a running node has one.
   * @param agent - The agent to start.
   * @returns Its stop function, already registered for teardown.
   */
  const startSync = async (agent: FsAgent): Promise<() => void> => {
    const io = new IoMem();
    await io.init();
    const db = new Db(io);
    await db.core.createTableWithInsertHistory(createTreesTableCfg(TREE));
    const connector = new Connector(db, Route.fromFlat(`/${TREE}`), new SocketMock(), {
      causalOrdering: true,
      includeClientIdentity: true,
    });
    const stop = await agent.syncToDb(db, connector, TREE);
    stops.push(stop);
    return stop;
  };

  it('measures a live push per cycle, not since the start-up scan', async () => {
    // THE DEFECT THIS REPLACES. `_pushStartedAt` and the scan figures were set
    // by `extract()`, which a running agent never calls — it authors through
    // `_author`. So every live push reported the time since start-up, with
    // start-up's scan figures: two small edits 400 ms apart were reported as
    // 4 626 ms and 5 040 ms. Past three seconds of uptime that also made every
    // push count as "slow", which walked it straight past the log's rate
    // limit — the one thing the register asked for ("Full-Log darf nicht das
    // gesamte System ausknocken").
    await writeFile(join(dir, 'a.txt'), 'a'.repeat(5_000));
    const reports: StageReport[] = [];
    const agent = new FsAgent(dir, new BsMem(), {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 20 },
      onTimings: (r) => reports.push(r),
    });
    agents.push(agent);
    await startSync(agent);
    await sleep(900);
    const startup = { ...agent.stageTimings };
    reports.length = 0;

    // Idle well past the "slow" threshold, so uptime and cycle time cannot be
    // confused, then one small edit.
    await sleep(ALWAYS_LOG_ABOVE_MS + 500);
    await writeFile(join(dir, 'b.txt'), 'b'.repeat(5_000));
    await sleep(900);

    const pushes = reports.filter((r) => r.side === 'push');
    expect(pushes.length, JSON.stringify(reports)).toBeGreaterThanOrEqual(1);
    for (const p of pushes) {
      expect(
        p.totalMs,
        `a push of one small file reported ${p.totalMs}ms — the age of the ` +
          `start-up scan, not this cycle`,
      ).toBeLessThan(ALWAYS_LOG_ABOVE_MS);
    }
    // And the scan figures are this cycle's, not the start-up scan's.
    expect(agent.stageTimings['push.scan']).not.toBe(startup['push.scan']);
  }, 60_000);

  // ...........................................................................
  it('does not report a re-announce as a push cycle', async () => {
    // The stamp backoff re-sends a head authored minutes ago. Reporting that
    // as a push would put the wait for the hub into the send side's figures,
    // and the send side is what a budget is set from.
    await writeFile(join(dir, 'a.txt'), 'a');
    const reports: StageReport[] = [];
    const agent = new FsAgent(dir, new BsMem(), {
      ...ORIGIN_FIXTURE,
      timeouts: { debounceMs: 20 },
      onTimings: (r) => reports.push(r),
    });
    agents.push(agent);
    await startSync(agent);
    await sleep(900);
    expect(reports.filter((r) => r.side === 'push').length).toBeGreaterThanOrEqual(1);
    reports.length = 0;

    // The same head on the wire again, with no scan behind it.
    (agent as unknown as { _announceOwn(): void })._announceOwn();
    expect(reports.filter((r) => r.side === 'push')).toEqual([]);
  }, 60_000);

  // ...........................................................................
  it('survives a host whose reporting is async and rejects', async () => {
    // `(report) => void` accepts an `async` function, and a host that posts
    // its figures to an endpoint will write one. A rejection from it is an
    // unhandled rejection, and Node ends the process on those by default: the
    // folder sync would be killed by its own diagnostics.
    const escaped: unknown[] = [];
    const onUnhandled = (reason: unknown) => escaped.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const bs = new BsMem();
      await writeFile(join(dir, 'f.txt'), 'f');
      const sender = new FsAgent(dir, bs, ORIGIN_FIXTURE);
      agents.push(sender);
      const tree = await sender.extract();

      const target = join(dir, 'target');
      await mkdir(target, { recursive: true });
      const receiver = new FsAgent(target, bs, {
        ...ORIGIN_FIXTURE,
        onTimings: async () => {
          throw new Error('timings endpoint unreachable');
        },
      });
      agents.push(receiver);
      await receiver.restore(tree, target, { cleanTarget: true });
      await sleep(50);

      expect(escaped, 'an async host took the process with it').toEqual([]);
      // And the apply still happened: the diagnostic failed, the work did not.
      expect(await readFile(join(target, 'f.txt'), 'utf-8')).toBe('f');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 60_000);

  // ...........................................................................
  it('reports one apply for a restore nested inside another', async () => {
    // What a merge does: it writes the paths it took from the other node
    // through `restore`, then writes its conflicted copies itself. Those used
    // to be fetched AFTER the inner restore had reported and reset
    // `apply.fetch`, so their wait on the network landed in no report at all
    // and turned up later hanging off the next `stageTimings` snapshot.
    const bs = new BsMem();
    await writeFile(join(dir, 'f.txt'), 'f');
    const sender = new FsAgent(dir, bs, ORIGIN_FIXTURE);
    agents.push(sender);
    const tree = await sender.extract();

    const target = join(dir, 'target');
    await mkdir(target, { recursive: true });
    const reports: StageReport[] = [];
    const receiver = new FsAgent(target, bs, {
      ...ORIGIN_FIXTURE,
      onTimings: (r) => reports.push(r),
    });
    agents.push(receiver);

    const inner = receiver as unknown as {
      _applyWindow<T>(work: () => Promise<T>): Promise<T>;
      _accumulate(stage: string, startedAt: number): void;
    };
    await inner._applyWindow(async () => {
      await receiver.restore(tree, target, { cleanTarget: true });
      // The conflicted-copy half, which happens after the inner restore.
      inner._accumulate('apply.fetch', performance.now() - 250);
    });

    const applies = reports.filter((r) => r.side === 'apply');
    expect(applies.length, JSON.stringify(applies)).toBe(1);
    // The work done after the inner restore is IN the one report, not left
    // for whatever cycle comes next.
    expect(applies[0].stages['apply.fetch']).toBeGreaterThanOrEqual(250);
  }, 60_000);

  // ...........................................................................
  describe('the log interval, as an environment sets it', () => {
    // `RLJSON_FS_TIMINGS_MS=` is how a shell script unsets a value, and
    // `Number('')` is 0 — which here means "no rate limit at all". Trying to
    // turn the override off would have turned the full log on.
    it('reads a blank variable as unset, not as zero', () => {
      expect(timingsLogIntervalMs('')).toBe(1_000);
      expect(timingsLogIntervalMs('   ')).toBe(1_000);
      expect(timingsLogIntervalMs(undefined)).toBe(1_000);
    });

    it('takes a number, including a deliberate zero', () => {
      expect(timingsLogIntervalMs('250')).toBe(250);
      expect(timingsLogIntervalMs('0')).toBe(0);
    });

    it('falls back for anything that is not one', () => {
      expect(timingsLogIntervalMs('soon')).toBe(1_000);
      expect(timingsLogIntervalMs('-1')).toBe(1_000);
    });
  });
});
