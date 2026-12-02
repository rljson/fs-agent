// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// What the scenario-matrix mesh tests share. They are split over two files
// (`fs-mesh-matrix*.spec.ts`) so that they run side by side.
// .............................................................................

/**
 * Waits.
 * @param ms - How long.
 * @returns A promise resolved after `ms` milliseconds.
 */
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
