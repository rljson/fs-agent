// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { describe, expect, it } from 'vitest';

import { DIR_MARKER } from '../src/fs-merge.ts';
import {
  growthOf,
  planAuthoring,
  type AuthoringQuestion,
} from '../src/fs-send.ts';

const FLOORS = { minFiles: 100, maxRatio: 0.3, allGoneMinFiles: 10 };

/** `count` files `f0.txt…`, each with its own content. */
const files = (count: number, prefix = 'f'): Map<string, string> =>
  new Map(
    Array.from({ length: count }, (_, i) => [`${prefix}${i}.txt`, `blob-${prefix}${i}`]),
  );

const ask = (
  head: Map<string, string>,
  folder: Map<string, string>,
  watched: string[] = [],
  heldBack?: Iterable<string>,
): ReturnType<typeof planAuthoring> =>
  planAuthoring({
    head,
    folder,
    watched: new Set(watched),
    ...FLOORS,
    ...(heldBack === undefined ? {} : { heldBack: new Set(heldBack) }),
  } satisfies AuthoringQuestion);

describe('planAuthoring — the sender answers for its edits', () => {
  it('authors nothing when the folder is what the head says', () => {
    expect(ask(files(3), files(3))).toEqual({ kind: 'unchanged' });
  });

  it('authors additions, modifications and removals, sorted, folders included', () => {
    const head = new Map([
      ['b.txt', 'b0'],
      ['a.txt', 'a0'],
      ['gone', DIR_MARKER],
      ['gone/x.txt', 'x0'],
    ]);
    const folder = new Map([
      ['b.txt', 'b1'],
      ['a.txt', 'a0'],
      ['new', DIR_MARKER],
      ['c.txt', 'c0'],
    ]);
    expect(ask(head, folder)).toEqual({
      kind: 'author',
      changed: ['b.txt', 'c.txt', 'new'],
      removed: ['gone', 'gone/x.txt'],
    });
  });

  it('authors a few files deleted while the agent was down', () => {
    const head = files(200);
    const folder = files(200);
    folder.delete('f0.txt');
    folder.delete('f1.txt');
    expect(ask(head, folder)).toMatchObject({
      kind: 'author',
      removed: ['f0.txt', 'f1.txt'],
    });
  });

  it('refuses a large disappearance nobody watched — a failed mount', () => {
    const head = files(200);
    const folder = files(50);
    const plan = ask(head, folder);
    expect(plan.kind).toBe('refused');
    expect(plan).toMatchObject({ held: 200 });
    expect((plan as { disappeared: string[] }).disappeared).toHaveLength(150);
  });

  it('authors the same disappearance when the watcher saw it happen', () => {
    const head = files(200);
    const folder = files(50);
    const watched = [...head.keys()].filter((p) => !folder.has(p));
    expect(ask(head, folder, watched).kind).toBe('author');
  });

  it('counts a deleted folder the watcher saw as watching everything in it', () => {
    const head = new Map([...files(150, 'project/'), ['keep.txt', 'k']]);
    const folder = new Map([['keep.txt', 'k']]);
    expect(ask(head, folder, ['project']).kind).toBe('author');
    expect(ask(head, folder, ['elsewhere']).kind).toBe('refused');
  });

  it('authors a folder renamed while the agent was down — nothing disappeared', () => {
    const head = files(200, 'old/');
    const folder = new Map(
      [...head].map(([path, blob]) => [path.replace('old/', 'new/'), blob]),
    );
    expect(ask(head, folder).kind).toBe('author');
  });

  it('refuses a folder of 40 left empty, though 40 is under the size floor', () => {
    expect(ask(files(40), new Map())).toMatchObject({ kind: 'refused', held: 40 });
  });

  it('authors one file of eleven gone, and ten of twenty: a folder that shrinks', () => {
    // Every cleanup on the lab that took a folder to ten or fewer was refused.
    expect(ask(files(11), files(10)).kind).toBe('author');
    expect(ask(files(20), files(10)).kind).toBe('author');
  });

  it('refuses more than ten files gone at once with ten or fewer left', () => {
    expect(ask(files(21), files(10)).kind).toBe('refused');
    expect(ask(files(14), new Map()).kind).toBe('refused');
  });

  it('authors emptying a small folder, and a watched emptying of a large one', () => {
    expect(ask(files(8), new Map()).kind).toBe('author');
    const head = files(40);
    expect(ask(head, new Map(), [...head.keys()]).kind).toBe('author');
  });
});

describe('planAuthoring — a refusal holds its files until they are back', () => {
  // 300 files gone while the agent was down, then a backup copied back one
  // file at a time. The refusal is right at 300 and still right at 120 — but
  // at 100 the floors no longer apply, and the files still to come would be
  // authored as deleted on every node, while they are being copied.
  const head = files(300);
  const refusal = ask(head, new Map()) as { kind: 'refused'; disappeared: string[] };

  it('holds what a refusal held back, however few of its files are left', () => {
    expect(refusal.kind).toBe('refused');
    const folder = files(280);
    // Without the hold: twenty files under every floor, authored as deleted.
    expect(ask(head, folder)).toMatchObject({ kind: 'author' });
    expect(ask(head, folder, [], refusal.disappeared)).toMatchObject({
      kind: 'refused',
      disappeared: Array.from({ length: 20 }, (_, i) => `f${280 + i}.txt`).sort(),
    });
  });

  it('lets a file go once it is back, and a person may then delete it', () => {
    expect(ask(head, files(300), [], refusal.disappeared).kind).toBe('unchanged');
    const folder = files(300);
    folder.delete('f7.txt');
    expect(ask(head, folder, ['f7.txt'], refusal.disappeared)).toMatchObject({
      kind: 'author',
      removed: ['f7.txt'],
    });
  });

  it('lets a file go that the head no longer has', () => {
    // The network deleted the last ten while this node waited.
    const smaller = files(290);
    expect(ask(smaller, files(290), [], refusal.disappeared).kind).toBe('unchanged');
    expect(ask(smaller, files(285), [], refusal.disappeared).kind).toBe('refused');
  });

  it('holds nothing it was not given — the floors decide, as before', () => {
    const folder = files(298);
    expect(ask(head, folder, [], [])).toMatchObject({ kind: 'author' });
    expect(ask(head, folder, [], ['not-a-file-here.txt'])).toMatchObject({
      kind: 'author',
    });
  });
});

describe('growthOf — the new content an edit adds', () => {
  /** Each path of `content` sized as `bytes` says, 1 byte otherwise. */
  const sized = (
    content: Map<string, string>,
    bytes: Record<string, number> = {},
  ): Map<string, number> =>
    new Map([...content.keys()].map((path) => [path, bytes[path] ?? 1]));

  it('counts the files whose content the head holds nowhere, largest first', () => {
    const head = new Map([['a.txt', 'a0']]);
    const folder = new Map([
      ['a.txt', 'a1'],
      ['b.txt', 'b0'],
      ['dir', DIR_MARKER],
    ]);
    expect(
      growthOf(folder, head, sized(folder, { 'a.txt': 30, 'b.txt': 50 })),
    ).toEqual({ bytes: 80, paths: ['b.txt', 'a.txt'] });
  });

  it('counts nothing for a move, a rename or a copy of content the head has', () => {
    const head = new Map([['old/a.txt', 'a0']]);
    const folder = new Map([
      ['new/a.txt', 'a0'],
      ['new/copy of a.txt', 'a0'],
    ]);
    expect(growthOf(folder, head, sized(folder, { 'new/a.txt': 99 }))).toEqual({
      bytes: 0,
      paths: [],
    });
  });

  it('counts one content once, and names every path that holds it', () => {
    const folder = new Map([
      ['x.txt', 'same'],
      ['y.txt', 'same'],
    ]);
    expect(growthOf(folder, new Map(), sized(folder, { 'x.txt': 7, 'y.txt': 7 }))).toEqual({
      bytes: 7,
      paths: ['x.txt', 'y.txt'],
    });
  });

  it('orders paths of one size by name, whichever way they come', () => {
    const folder = new Map([
      ['d.txt', 'd0'],
      ['b.txt', 'b0'],
      ['big.bin', 'g0'],
      ['c.txt', 'c0'],
      ['a.txt', 'a0'],
    ]);
    expect(growthOf(folder, new Map(), sized(folder, { 'big.bin': 9 })).paths).toEqual([
      'big.bin',
      'a.txt',
      'b.txt',
      'c.txt',
      'd.txt',
    ]);
  });

  it('counts a file of unknown size as nothing', () => {
    expect(growthOf(new Map([['a.txt', 'a0']]), new Map(), new Map())).toEqual({
      bytes: 0,
      paths: ['a.txt'],
    });
  });
});

describe('planAuthoring — an edit adds at most the limit', () => {
  const askSized = (
    head: Map<string, string>,
    folder: Map<string, string>,
    growthLimit: number,
    extra: Partial<AuthoringQuestion> = {},
  ) =>
    planAuthoring({
      head,
      folder,
      watched: new Set(),
      ...FLOORS,
      sizes: new Map([...folder.keys()].map((path) => [path, 10])),
      growthLimit,
      ...extra,
    });

  it('refuses an edit that adds more than the limit', () => {
    expect(askSized(files(2), files(5), 29)).toEqual({
      kind: 'tooLarge',
      growth: { bytes: 30, paths: ['f2.txt', 'f3.txt', 'f4.txt'] },
      limit: 29,
    });
  });

  it('authors an edit that adds exactly the limit', () => {
    expect(askSized(files(2), files(5), 30)).toMatchObject({ kind: 'author' });
  });

  it('judges a disappearance first', () => {
    const folder = files(10, 'n');
    expect(askSized(files(300), folder, 0).kind).toBe('refused');
  });

  it('judges nothing without a limit, whatever the sizes', () => {
    expect(
      planAuthoring({
        head: files(1),
        folder: files(3),
        watched: new Set(),
        ...FLOORS,
        sizes: new Map([['f2.txt', 1e12]]),
      }),
    ).toMatchObject({ kind: 'author' });
  });

  it('judges the sizes it is given, and none when it is given none', () => {
    expect(askSized(files(1), files(3), 0, { sizes: undefined })).toMatchObject({
      kind: 'author',
    });
  });
});
