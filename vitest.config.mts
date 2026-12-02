// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

/// <reference types="vitest" />

import { defineConfig } from 'vite';

// GitHub Actions sets `CI`, Azure Pipelines `TF_BUILD`.
const ci = !!(process.env.CI || process.env.TF_BUILD);

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  return {
    test: {
      globals: true,
      environment: 'node',
      setupFiles: ['./test/setup/test-setup.ts'],
      // `*.test.ts` too: gg generates `test/fs_agent_version.test.ts` beside
      // the version file it writes, and a test that never runs leaves that
      // file uncovered.
      include: ['**/test/**/*.spec.ts', '**/test/**/*.test.ts'],

      // Test files run in parallel locally and one after another in CI. The
      // integration tests drive real timers, sockets and servers; on a hosted
      // runner's two cores they starve each other and fail at random
      // (fs-agent PR #91). A developer machine has the cores to spare.
      fileParallelism: !ci,

      testTimeout: 30000, // 30 seconds for slow tests
      hookTimeout: 30000, // 30 seconds for setup/teardown hooks

      reporters: ['default'],
      coverage: {
        enabled: true,
        provider: 'v8', // "istanbul" or "v8"
        reporter: ['text', 'json', 'html'],
        include: ['src/**/*.ts'],
        exclude: [
          'src/index.ts',
          'src/example.ts',
          'src/live-client-server.ts',
          'src/client-server/**/*.ts', // Exclude demo/example files from coverage
        ],
        all: true,
        thresholds: {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        checkCoverage: true,
      },
    },
    define: {
      'import.meta.vitest': mode !== 'production',
    },
  };
});
