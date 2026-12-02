// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

// .............................................................................
// What the invariant mesh tests share. They are split over two files
// (`fs-mesh-invariants*.spec.ts`) so that they run side by side.
// .............................................................................

import { join } from 'path';

/**
 * The folder a mesh of the invariant tests lives in.
 * @param name - The test's own name, unique among them.
 * @returns A path below the working directory.
 */
export const root = (name: string) => join(process.cwd(), `test-temp-inv-${name}`);

/**
 * Waits.
 * @param ms - How long.
 * @returns A promise resolved after `ms` milliseconds.
 */
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
