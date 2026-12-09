// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// One record of what the parts of a cycle cost, shared by the two things that
// keep one: the scanner measures the send side's parts from inside the walk,
// the agent measures the receive side's from inside the restore. The rule for
// adding to such a record is the same on both sides, and it had been written
// out twice.
// .............................................................................

/**
 * Adds what one part of a stage just cost, rather than replacing it.
 *
 * For the parts that happen once per file instead of once per cycle: a
 * restore fetches as many blobs as it writes files, and only their sum says
 * whether the wait was the network.
 *
 * Fractional on purpose. One tree node hashes in well under a millisecond,
 * and a counter that rounded each node to an integer would stay at zero over
 * a hundred thousand of them. Rounding happens once, where a figure is
 * reported.
 * @param into - The record to add to.
 * @param stage - The stage's name, as `stageTimings` reports it.
 * @param startedAt - Its `performance.now()` reading from before the work.
 */
export function accumulateStage(
  into: Record<string, number>,
  stage: string,
  startedAt: number,
): void {
  into[stage] = (into[stage] ?? 0) + (performance.now() - startedAt);
}
