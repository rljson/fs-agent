// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { DIR_MARKER } from './fs-merge.ts';

// .............................................................................
/** What {@link planAuthoring} is asked. */
export interface AuthoringQuestion {
  /** The folder as it was just scanned, `path → blobId`. */
  folder: ReadonlyMap<string, string>;
  /** The folder as this node's own head describes it. */
  head: ReadonlyMap<string, string>;
  /**
   * Paths the watcher saw deleted since the head was authored. A deleted
   * directory covers everything below it.
   */
  watched: ReadonlySet<string>;
  /** Below this many disappeared files, nothing is refused for its size. */
  minFiles: number;
  /** Above `minFiles`, the largest share of the folder that may disappear. */
  maxRatio: number;
  /** More files than this may not disappear at once and leave this many or fewer. */
  allGoneMinFiles: number;
  /**
   * Paths an earlier refusal held back. While any of them is still gone, the
   * disappearance is still refused, however few of its files are left.
   */
  heldBack?: ReadonlySet<string>;
  /** The size in bytes of each file of `folder`, by path. */
  sizes?: ReadonlyMap<string, number>;
  /**
   * The most new content an edit may add, in bytes — see {@link growthOf}.
   * Without it, an edit may add any amount.
   */
  growthLimit?: number;
}

/** Nothing held back. */
const NOTHING_HELD: ReadonlySet<string> = new Set();

/** No sizes known. */
const NO_SIZES: ReadonlyMap<string, number> = new Map();

/** What {@link planAuthoring} decided. */
export type AuthoringPlan =
  | { kind: 'unchanged' }
  | { kind: 'author'; changed: string[]; removed: string[] }
  | { kind: 'refused'; disappeared: string[]; held: number }
  | { kind: 'tooLarge'; growth: Growth; limit: number };

// .............................................................................
/** The new content an edit adds — see {@link growthOf}. */
export interface Growth {
  /** Its bytes, each content counted once. */
  bytes: number;
  /** The paths that hold it, largest first. */
  paths: string[];
}

/**
 * The new content `folder` holds beyond `head`: the files whose content the
 * head holds nowhere, each content counted once.
 *
 * A file moved, renamed or copied inside the folder adds nothing, because its
 * content is in the head already and no peer has to fetch it. A file whose
 * size is unknown counts nothing.
 * @param folder - The folder, `path → blobId`.
 * @param head - The head, `path → blobId`.
 * @param sizes - The size of each file of `folder`, by path.
 * @returns The bytes and the paths that hold them, largest first.
 */
export const growthOf = (
  folder: ReadonlyMap<string, string>,
  head: ReadonlyMap<string, string>,
  sizes: ReadonlyMap<string, number>,
): Growth => {
  const known = new Set(head.values());
  const counted = new Set<string>();
  const paths: Array<[string, number]> = [];
  let bytes = 0;
  for (const [path, blob] of folder) {
    if (blob === DIR_MARKER || known.has(blob)) continue;
    const size = sizes.get(path) ?? 0;
    paths.push([path, size]);
    if (counted.has(blob)) continue;
    counted.add(blob);
    bytes += size;
  }
  paths.sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));
  return { bytes, paths: paths.map(([path]) => path) };
};

// .............................................................................
/**
 * Whether this node may author an edit for what its folder looks like now.
 *
 * **The sender answers for the honesty of its edits.** A failed mount, an
 * emptied disk or a drive that did not come back looks to the scanner like a
 * person deleting most of the folder. Once authored, every peer would apply
 * it. So a disappearance is refused HERE, at the source, when all of these
 * hold:
 *
 * - the files are gone: their content is nowhere else in the folder, so a
 *   folder renamed while the agent was down is an ordinary edit;
 * - the watcher did not see them go, so a person deleting files while the
 *   agent runs is an ordinary edit;
 * - it is large: more than `minFiles` and more than `maxRatio` of the folder,
 *   or more than `allGoneMinFiles` gone at once with that many or fewer left —
 *   or it is still part of a disappearance an earlier refusal held back.
 *
 * A few files deleted while the agent was down stay below the floors and are
 * authored like any other edit.
 *
 * **A refusal holds its files until they are back.** A refused folder that
 * fills up again one file at a time — a backup copied in, a drive coming back
 * — shrinks below the floors part-way, and without the hold the files still
 * to come would be authored as deleted, on every node, while they are being
 * copied. A held file is let go when it is back, when the head no longer has
 * it, or when the watcher sees it deleted after it came back.
 *
 * **An edit adds at most `growthLimit`.** Content the head holds nowhere is
 * what every peer has to fetch, so an edit that adds more than the limit is
 * not authored at all. The refusal holds by itself: every pass asks again,
 * and the edit goes out once the folder no longer adds more than the limit.
 * A disappearance is judged first.
 * @param q - The folder, the head, the floors and the limit.
 * @returns `unchanged`, `author` with the delta against the head, `refused`
 *   with the files that disappeared, or `tooLarge` with the new content.
 */
export const planAuthoring = (q: AuthoringQuestion): AuthoringPlan => {
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [path, value] of q.folder) {
    if (q.head.get(path) !== value) changed.push(path);
  }
  for (const path of q.head.keys()) {
    if (!q.folder.has(path)) removed.push(path);
  }
  if (changed.length === 0 && removed.length === 0) return { kind: 'unchanged' };

  const isFile = (value: string | undefined) =>
    value !== undefined && value !== DIR_MARKER;
  const held = [...q.head.values()].filter(isFile).length;
  const remaining = [...q.folder.values()].filter(isFile).length;
  const stillHere = new Set([...q.folder.values()].filter(isFile));
  const watched = (path: string): boolean => {
    for (let at = path; ; ) {
      if (q.watched.has(at)) return true;
      const slash = at.lastIndexOf('/');
      if (slash < 0) return false;
      at = at.slice(0, slash);
    }
  };

  const disappeared = removed.filter(
    (path) =>
      isFile(q.head.get(path)) &&
      !stillHere.has(q.head.get(path) as string) &&
      !watched(path),
  );
  const mass =
    disappeared.length > q.minFiles && disappeared.length / held > q.maxRatio;
  // A folder emptied: more than the floor gone at once, the floor or fewer
  // left. One file of eleven deleted is no collapse.
  const allGone =
    disappeared.length > q.allGoneMinFiles && remaining <= q.allGoneMinFiles;
  const heldBack = q.heldBack ?? NOTHING_HELD;
  const stillHeld = disappeared.some((path) => heldBack.has(path));

  if (mass || allGone || stillHeld) return { kind: 'refused', disappeared, held };
  if (q.growthLimit !== undefined) {
    const growth = growthOf(q.folder, q.head, q.sizes ?? NO_SIZES);
    if (growth.bytes > q.growthLimit) {
      return { kind: 'tooLarge', growth, limit: q.growthLimit };
    }
  }
  return { kind: 'author', changed: changed.sort(), removed: removed.sort() };
};
