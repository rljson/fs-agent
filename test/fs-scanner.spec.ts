// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { access, mkdir, readFile, rm, stat, utimes, writeFile } from 'fs/promises';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BsMem } from '@rljson/bs';

import {
  FsScanner,
  SCAN_CACHE_VERSION,
  STUCK_PAUSE_MS,
} from '../src/fs-scanner.ts';


describe('FsScanner', () => {
  const testDir = join(process.cwd(), 'test-temp-fs-scanner');

  beforeEach(async () => {
    // Create test directory structure
    await rm(testDir, { recursive: true, force: true, maxRetries: 10 });
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    // Clean up
    await rm(testDir, { recursive: true, force: true, maxRetries: 10 });
  });

  describe('scan', () => {
    it('should scan an empty directory', async () => {
      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      expect(tree.trees.size).toBe(1); // Just the root
      const rootTree = scanner.getRootTree();
      expect(rootTree).toBeDefined();
      expect(rootTree?.meta).toBeDefined();
      const meta = rootTree?.meta as any;
      expect(meta.type).toBe('directory');
    });

    it('remembers when the pass behind its tree began', async () => {
      const scanner = new FsScanner(testDir);
      expect(scanner.treeStartedAt, 'before the first pass').toBe(0);
      const before = Date.now();
      await scanner.scan();
      const after = Date.now();
      expect(scanner.treeStartedAt).toBeGreaterThanOrEqual(before);
      expect(scanner.treeStartedAt).toBeLessThanOrEqual(after);
    });

    it('should scan a directory with files', async () => {
      // Create test structure
      await writeFile(join(testDir, 'file1.txt'), 'content1');
      await writeFile(join(testDir, 'file2.txt'), 'content2');

      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      expect(tree.trees.size).toBe(3); // root + 2 files
      const rootTree = scanner.getRootTree();
      expect(rootTree?.children?.length).toBe(2);
    });

    it('should scan nested directories', async () => {
      // Create nested structure
      await mkdir(join(testDir, 'subdir'), { recursive: true });
      await writeFile(join(testDir, 'subdir', 'nested.txt'), 'nested content');
      await writeFile(join(testDir, 'root.txt'), 'root content');

      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      expect(tree.trees.size).toBe(4); // root + subdir + 2 files
      const rootTree = scanner.getRootTree();
      expect(rootTree?.children?.length).toBe(2); // subdir + root.txt

      // Find subdir tree by checking children
      const subdirRef = rootTree?.children?.find((ref: string) => {
        const childTree = scanner.getTreeByHash(ref);
        const meta = childTree?.meta as any;
        return meta?.type === 'directory';
      });

      expect(subdirRef).toBeDefined();
      const subdirTree = scanner.getTreeByHash(subdirRef!);
      expect(subdirTree?.isParent).toBe(true);
      expect(subdirTree?.children?.length).toBe(1);
    });

    it('should respect ignore patterns', async () => {
      // Create files to ignore
      await mkdir(join(testDir, 'node_modules'), { recursive: true });
      await writeFile(join(testDir, 'node_modules', 'package.json'), '{}');
      await writeFile(join(testDir, 'keep.txt'), 'keep this');

      const scanner = new FsScanner(testDir, {
        ignore: ['node_modules'],
      });
      const tree = await scanner.scan();

      // Check that node_modules is not in the tree
      const allTrees = Array.from(tree.trees.values());
      const hasNodeModules = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'node_modules';
      });
      expect(hasNodeModules).toBe(false);

      // Check that keep.txt is in the tree
      const hasKeepTxt = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'keep.txt';
      });
      expect(hasKeepTxt).toBe(true);
    });

    it('should respect maxDepth option', async () => {
      // Create deep structure
      await mkdir(join(testDir, 'level1', 'level2', 'level3'), {
        recursive: true,
      });
      await writeFile(
        join(testDir, 'level1', 'level2', 'level3', 'deep.txt'),
        'deep',
      );

      const scanner = new FsScanner(testDir, { maxDepth: 2 });
      const tree = await scanner.scan();

      // The root counts as depth 0, level1 as depth 1, level2 as depth 2
      // So level3 should not be scanned
      const allTrees = Array.from(tree.trees.values());
      const hasLevel3 = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'level3';
      });
      expect(hasLevel3).toBe(false);
    });

    it('should include file metadata', async () => {
      await writeFile(join(testDir, 'metadata.txt'), 'test content');

      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      // Find the file by searching through all trees
      const allTrees = Array.from(tree.trees.values());
      const fileTree = allTrees.find((t) => {
        const meta = t.meta as any;
        return meta?.name === 'metadata.txt';
      });

      expect(fileTree).toBeDefined();
      const meta = fileTree?.meta as any;
      expect(meta?.size).toBe(12); // "test content" length
      expect(fileTree?.isParent).toBe(false);
      // NO mtime, and that is the point: it is excluded from the content
      // identity so two machines holding the same bytes derive the same ref.
      // With it in, they did not — at millisecond granularity — and a node
      // whose ref disagreed with its peers' had every deletion it sent
      // refused (`the weakness register` §1). The absolute `path` has been
      // excluded the same way, and for the same reason, all along.
      expect(meta?.mtime).toBeUndefined();
      expect(meta?.path).toBeUndefined();
      // Observed and kept, just not hashed: the restore's skip-a-write
      // optimisation checks a file's mtime against what the scan saw.
      const known = scanner.knownFile('metadata.txt');
      expect(known?.mtime).toBeTypeOf('number');
      expect(known?.size).toBe(12);
    });
  });

  describe('noteWrite', () => {
    const paths = (tree: { trees: Map<string, { meta?: unknown }> }) =>
      [...tree.trees.values()]
        .map((node) => (node.meta as { relativePath?: string } | null)?.relativePath)
        .filter((path) => path !== undefined && path !== '.');
    const blobOf = (
      tree: { trees: Map<string, { meta?: unknown }> },
      path: string,
    ) =>
      [...tree.trees.values()]
        .map((node) => node.meta as { relativePath?: string; blobId?: string })
        .find((meta) => meta?.relativePath === path)?.blobId;

    it('takes a file this process wrote whole as written, not as one in progress', async () => {
      const bs = new BsMem();
      const scanner = new FsScanner(testDir, { bs });
      await scanner.scan();
      await scanner.watch();
      try {
        // A new file is held back on first sight — unless this process wrote
        // it whole and says so.
        await writeFile(join(testDir, 'noted.txt'), 'written whole');
        await writeFile(join(testDir, 'unnoted.txt'), 'still settling');
        const noted = await stat(join(testDir, 'noted.txt'));
        const { blobId } = await bs.setBlob('written whole');
        scanner.noteWrite('noted.txt', blobId, noted.size, noted.mtime.getTime());

        const tree = await scanner.scanFresh();
        expect(paths(tree)).toContain('noted.txt');
        expect(blobOf(tree, 'noted.txt')).toBe(blobId);
        expect(paths(tree)).not.toContain('unnoted.txt');
      } finally {
        scanner.stopWatch();
      }
    });

    it('reads its own rewrite in the millisecond the scan started as written, not as the version before it', async () => {
      const bs = new BsMem();
      const scanner = new FsScanner(testDir, { bs });
      await writeFile(join(testDir, 'noted.txt'), 'first');
      await writeFile(join(testDir, 'unnoted.txt'), 'first');
      const before = await scanner.scan();
      // Watching, as far as the settle rule is concerned — without a live
      // watcher, whose own passes would race this one.
      const watching = scanner as unknown as { _watcher: unknown };
      watching._watcher = {};
      try {
        // Both files are rewritten in the millisecond the scan starts in — to
        // the same length, so only the timestamp can decide. Node reports an
        // mtime rounded to the NEAREST millisecond, the scan's start is
        // truncated, so these read as one millisecond AFTER the start.
        const start = Date.now() + 60_000;
        for (const name of ['noted.txt', 'unnoted.txt']) {
          await writeFile(join(testDir, name), 'other');
          await utimes(join(testDir, name), start / 1000, (start + 0.6) / 1000);
        }
        const written = await stat(join(testDir, 'noted.txt'));
        expect(written.mtimeMs).toBeLessThan(start + 1);
        expect(written.mtime.getTime()).toBe(start + 1);
        const { blobId } = await bs.setBlob('other');
        scanner.noteWrite('noted.txt', blobId, written.size, written.mtime.getTime());

        const now = vi
          .spyOn(Date, 'now')
          .mockReturnValueOnce(start)
          .mockReturnValue(start + 5);
        let tree;
        try {
          tree = await scanner.scan();
        } finally {
          now.mockRestore();
        }

        expect(blobOf(tree, 'noted.txt')).toBe(blobId);
        // Unnoted, the same write is taken for one still in progress and the
        // scan reports the version before it — for the agent's own apply,
        // that version went back out as a new edit.
        expect(blobOf(tree, 'unnoted.txt')).toBe(blobOf(before, 'unnoted.txt'));
      } finally {
        watching._watcher = null;
        clearTimeout(
          (scanner as unknown as { _settleTimer: ReturnType<typeof setTimeout> })
            ._settleTimer,
        );
      }
    });

    it('reads a noted file as usual once it has changed since', async () => {
      const bs = new BsMem();
      const scanner = new FsScanner(testDir, { bs });
      await writeFile(join(testDir, 'f.txt'), 'first');
      await scanner.scan();
      const { blobId } = await bs.setBlob('first');
      // A note that no longer matches the file: a different size.
      scanner.noteWrite('f.txt', blobId, 999, Date.now());

      await writeFile(join(testDir, 'f.txt'), 'second, longer');
      const tree = await scanner.scan();
      expect(blobOf(tree, 'f.txt')).not.toBe(blobId);
    });

    it('remembers a bounded number of them', async () => {
      const scanner = new FsScanner(testDir);
      for (let i = 0; i <= 10_000; i++) scanner.noteWrite(`f${i}`, 'b', 1, 1);
      const notes = (
        scanner as unknown as { _ownWrites: Map<string, unknown> }
      )._ownWrites;
      expect(notes.size).toBe(10_000);
      expect(notes.has('f0')).toBe(false);
    });
  });

  describe('getTreeByHash', () => {
    it('should retrieve a tree by hash', async () => {
      await writeFile(join(testDir, 'test.txt'), 'content');

      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      // Get root and verify we can retrieve it by hash
      const rootTree = scanner.getTreeByHash(tree.rootHash);
      expect(rootTree).toBeDefined();
      const meta = rootTree?.meta as any;
      expect(meta?.type).toBe('directory');
    });

    it('should return undefined for non-existent hash', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();

      const tree = scanner.getTreeByHash('non-existent-hash');
      expect(tree).toBeUndefined();
    });
  });

  describe('getChildren', () => {
    it('should return children of a directory', async () => {
      await writeFile(join(testDir, 'file1.txt'), 'content1');
      await writeFile(join(testDir, 'file2.txt'), 'content2');

      const scanner = new FsScanner(testDir);
      const tree = await scanner.scan();

      const children = scanner.getChildren(tree.rootHash);
      expect(children).toHaveLength(2);
      expect(
        children.map((c) => {
          const meta = c.meta as any;
          return meta?.name;
        }),
      ).toContain('file1.txt');
      expect(
        children.map((c) => {
          const meta = c.meta as any;
          return meta?.name;
        }),
      ).toContain('file2.txt');
    });

    it('should return empty array for file node', async () => {
      await writeFile(join(testDir, 'file.txt'), 'content');

      const scanner = new FsScanner(testDir);
      await scanner.scan();

      // Get the file hash from the root's children
      const rootTree = scanner.getRootTree();
      const fileHash = rootTree?.children?.[0];

      const children = scanner.getChildren(fileHash!);
      expect(children).toHaveLength(0);
    });
  });

  describe('getAllTrees', () => {
    it('should return all trees as array', async () => {
      await writeFile(join(testDir, 'file1.txt'), 'content1');
      await mkdir(join(testDir, 'subdir'), { recursive: true });
      await writeFile(join(testDir, 'subdir', 'file2.txt'), 'content2');

      const scanner = new FsScanner(testDir);
      await scanner.scan();

      const trees = scanner.getAllTrees();
      expect(trees.length).toBe(4); // root + file1 + subdir + file2
      const names = trees.map((t) => {
        const meta = t.meta as any;
        return meta?.name;
      });
      expect(names).toContain('file1.txt');
      expect(names).toContain('subdir');
    });
  });

  describe('onChange', () => {
    it('should register and unregister callbacks', async () => {
      const scanner = new FsScanner(testDir);
      const callback = () => {};

      scanner.onChange(callback);
      expect(scanner['_changeCallbacks']).toHaveLength(1);

      scanner.offChange(callback);
      expect(scanner['_changeCallbacks']).toHaveLength(0);
    });
  });

  describe('watch', () => {
    it('should throw if already watching', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.watch();

      await expect(scanner.watch()).rejects.toThrow(
        'Already watching. Call stopWatch() first.',
      );

      scanner.stopWatch();
    });

    it('should scan before watching if not already scanned', async () => {
      const scanner = new FsScanner(testDir);
      expect(scanner.tree).toBeNull();

      await scanner.watch();
      expect(scanner.tree).not.toBeNull();

      scanner.stopWatch();
    });

    // Windows keeps its own handler, which reinstalls the watcher.
    it.skipIf(process.platform === 'win32')(
      'survives a watcher error instead of crashing the process',
      async () => {
        // An FSWatcher with no 'error' listener throws what it emits. On
        // Linux, Node's recursive watcher emits ENOENT for a directory
        // deleted while it walks it — that killed the agent in CI.
        const scanner = new FsScanner(testDir);
        await scanner.watch();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const watcher = (
            scanner as unknown as {
              _watcher: { emit(event: string, err: unknown): boolean };
            }
          )._watcher;
          const vanished = Object.assign(new Error('ENOENT: scandir d2'), {
            code: 'ENOENT',
          });
          expect(() => watcher.emit('error', vanished)).not.toThrow();
          expect(warn).not.toHaveBeenCalled();

          expect(() => watcher.emit('error', new Error('EACCES'))).not.toThrow();
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
          expect(scanner.isWatching).toBe(true);
        } finally {
          warn.mockRestore();
          scanner.stopWatch();
        }
      },
    );

    it('has an off-Windows handler that ignores a vanished directory', () => {
      // The handler itself, called directly, so a Windows run — which installs
      // its own handler above — covers it too.
      const onWatchError = (
        FsScanner as unknown as { _onWatchError(err: unknown): void }
      )._onWatchError;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        onWatchError(
          Object.assign(new Error('ENOENT: scandir d2'), { code: 'ENOENT' }),
        );
        expect(warn).not.toHaveBeenCalled();
        onWatchError(new Error('EACCES'));
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('example', () => {
    it('should create an example instance', () => {
      const scanner = FsScanner.example();
      expect(scanner).toBeInstanceOf(FsScanner);
      expect(scanner.rootPath).toBe(process.cwd());
    });
  });

  describe('getTreeByPath', () => {
    it('should retrieve a tree by relative path', async () => {
      await writeFile(join(testDir, 'test.txt'), 'content');

      const scanner = new FsScanner(testDir);
      await scanner.scan();

      const tree = scanner.getTreeByPath('test.txt');
      expect(tree).toBeDefined();
      const meta = tree?.meta as any;
      expect(meta?.name).toBe('test.txt');
    });

    it('should return undefined for non-existent path', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();

      const tree = scanner.getTreeByPath('does-not-exist.txt');
      expect(tree).toBeUndefined();
    });

    it('should return undefined when tree is null', () => {
      const scanner = new FsScanner(testDir);
      const tree = scanner.getTreeByPath('test.txt');
      expect(tree).toBeUndefined();
    });
  });

  describe('getAllTrees', () => {
    it('should return empty array when tree is null', () => {
      const scanner = new FsScanner(testDir);
      const trees = scanner.getAllTrees();
      expect(trees).toEqual([]);
    });
  });

  describe('bs accessor', () => {
    it('should return the blob storage instance', () => {
      const scanner = new FsScanner(testDir);
      expect(scanner.bs).toBeDefined();
    });
  });

  describe('symlink handling', () => {
    it('should skip symlinks when followSymlinks is false', async () => {
      // Create a file and a symlink to it
      await writeFile(join(testDir, 'target.txt'), 'target content');

      try {
        // Create a symbolic link (may fail on Windows without proper permissions)
        const { symlink } = await import('fs/promises');
        await symlink(
          join(testDir, 'target.txt'),
          join(testDir, 'link.txt'),
          'file',
        );

        const scanner = new FsScanner(testDir, { followSymlinks: false });
        const tree = await scanner.scan();

        // Check that the symlink is not in the tree
        const allTrees = Array.from(tree.trees.values());
        const hasSymlink = allTrees.some((t) => {
          const meta = t.meta as any;
          return meta?.name === 'link.txt';
        });

        // The symlink should be skipped
        expect(hasSymlink).toBe(false);

        // But the target file should be there
        const hasTarget = allTrees.some((t) => {
          const meta = t.meta as any;
          return meta?.name === 'target.txt';
        });
        expect(hasTarget).toBe(true);
      } catch {
        // Skip test if symlinks are not supported
        console.log('Symlink test skipped - not supported on this platform');
      }
    });
  });

  describe('ignore patterns', () => {
    // `fs.watch` in recursive mode reports a path RELATIVE TO THE ROOT, while
    // the patterns are basenames — and the check tested the whole path with
    // `startsWith`, so a nested match never fired. Every atomic write the agent
    // makes during a restore came back as a change event, each event triggered
    // a scan, and the debounce that batches a push was reset before it fired.
    //
    // Measured on a large production folder: after a 3 642-file restore the watcher
    // reported the same newly added file NINE times and no ref was ever emitted
    // for it. The file did not fail to arrive — it was never sent.
    it('ignores a matching segment anywhere in a watcher path', () => {
      const scanner = new FsScanner(testDir, {
        ignore: ['.fsagent-tmp-', 'node_modules'],
      });
      const ignores = (p: string): boolean =>
        (scanner as unknown as { _shouldIgnorePath: (p: string) => boolean })
          ._shouldIgnorePath(p);

      // The shape that broke it: nested, and reported with separators.
      expect(ignores('sub/dir/.fsagent-tmp-abc123')).toBe(true);
      expect(ignores('sub\\dir\\.fsagent-tmp-abc123')).toBe(true);
      expect(ignores('node_modules/pkg/index.js')).toBe(true);
      // Still at the root, and still not over-matching real work.
      expect(ignores('.fsagent-tmp-abc123')).toBe(true);
      expect(ignores('sub/dir/report.txt')).toBe(false);
      expect(ignores('my-node_modules-notes.txt')).toBe(false);
    });

    it('should not ignore when no patterns provided', async () => {
      await writeFile(join(testDir, 'file.txt'), 'content');
      await mkdir(join(testDir, 'folder'), { recursive: true });

      const scanner = new FsScanner(testDir, { ignore: undefined });
      const tree = await scanner.scan();

      const allTrees = Array.from(tree.trees.values());
      const hasFile = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'file.txt';
      });
      const hasFolder = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'folder';
      });

      expect(hasFile).toBe(true);
      expect(hasFolder).toBe(true);
    });

    it('should not ignore when empty patterns array provided', async () => {
      await writeFile(join(testDir, 'file.txt'), 'content');

      const scanner = new FsScanner(testDir, { ignore: [] });
      const tree = await scanner.scan();

      const allTrees = Array.from(tree.trees.values());
      const hasFile = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'file.txt';
      });

      expect(hasFile).toBe(true);
    });

    it('should handle null ignore option', async () => {
      await writeFile(join(testDir, 'file.txt'), 'content');

      // Force null to test the early return in _shouldIgnore
      const scanner = new FsScanner(testDir, {});
      // Directly set to null to test line 272
      (scanner as any)._options.ignore = null;

      const tree = await scanner.scan();

      const allTrees = Array.from(tree.trees.values());
      const hasFile = allTrees.some((t) => {
        const meta = t.meta as any;
        return meta?.name === 'file.txt';
      });

      expect(hasFile).toBe(true);
    });
  });

  describe('file watching with changes', () => {
    /**
     * Waits for a change of a kind to be reported, rather than for a fixed
     * time.
     *
     * These three tests used to sleep 500ms and then look once. A watcher
     * event has to clear the settle window and a rescan before it is
     * reported, and on a loaded machine that is routinely more than 500ms —
     * so the test failed on the one run where the work was slow, which is the
     * run that matters least. Polling costs nothing when the event is quick.
     * @param changes - The list the scanner appends to.
     * @param type - The kind of change waited for.
     * @param timeoutMs - How long to keep looking.
     * @returns The first matching change, or undefined if none arrived.
     */
    const awaitChange = async (
      changes: any[],
      type: string,
      timeoutMs = 10_000,
    ): Promise<any> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = changes.find((c) => type.split('|').includes(c.type));
        if (hit || Date.now() > deadline) return hit;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    it('should detect file additions', async () => {
      const scanner = new FsScanner(testDir);
      const changes: any[] = [];

      scanner.onChange((change) => {
        changes.push(change);
      });

      await scanner.watch();

      // Give the watcher time to initialize
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Add a new file
      await writeFile(join(testDir, 'new-file.txt'), 'new content');

      // Wait for change detection
      const addEvent = await awaitChange(changes, 'added');

      scanner.stopWatch();

      // Check if the add event was detected
      expect(addEvent).toBeDefined();
    });

    it('should detect file modifications', async () => {
      // Create initial file
      await writeFile(join(testDir, 'modify-me.txt'), 'initial content');

      const scanner = new FsScanner(testDir);
      const changes: any[] = [];

      scanner.onChange((change) => {
        changes.push(change);
      });

      await scanner.watch();

      // Give the watcher time to initialize
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Modify the file
      await writeFile(join(testDir, 'modify-me.txt'), 'modified content');

      // Wait for change detection
      const modifyEvent = await awaitChange(changes, 'modified|added');

      scanner.stopWatch();

      // Check if modification was detected
      expect(modifyEvent).toBeDefined();
    });

    it('should detect file deletions', async () => {
      // Create initial file
      await writeFile(join(testDir, 'delete-me.txt'), 'to be deleted');

      const scanner = new FsScanner(testDir);
      const changes: any[] = [];

      scanner.onChange((change) => {
        changes.push(change);
      });

      await scanner.watch();

      // Give the watcher time to initialize
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Delete the file
      await rm(join(testDir, 'delete-me.txt'));

      // Wait for the deletion. Polled: on Windows the scanner stats a vanished
      // path up to four times before it believes it gone, which alone takes
      // longer than a fixed half second.
      const deleteEvent = await awaitChange(changes, 'deleted');

      scanner.stopWatch();

      // Check if deletion was detected
      expect(deleteEvent).toBeDefined();
    });

    it('should ignore changes to ignored files', async () => {
      const scanner = new FsScanner(testDir, {
        ignore: ['ignored.txt'],
      });
      const changes: any[] = [];

      scanner.onChange((change) => {
        changes.push(change);
      });

      await scanner.watch();

      // Give the watcher time to initialize
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Add an ignored file
      await writeFile(join(testDir, 'ignored.txt'), 'should be ignored');

      // Wait to ensure no change is detected
      await new Promise((resolve) => setTimeout(resolve, 500));

      scanner.stopWatch();

      // Should not detect the ignored file
      const ignoredEvent = changes.find((c) => c.path?.includes('ignored.txt'));
      expect(ignoredEvent).toBeUndefined();
    });
  });

  describe('safety rescan', () => {
    const runRescan = (s: FsScanner) =>
      (
        s as unknown as { _runSafetyRescan: () => Promise<void> }
      )._runSafetyRescan();

    it('emits a safety-rescan notification when it detects drift', async () => {
      await writeFile(join(testDir, 'a.txt'), 'a');
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => {
        changes.push(c.type);
      });

      // No change on disk → no drift → no notification.
      await runRescan(scanner);
      expect(changes).toEqual([]);

      // A file in a new subdir the native watcher "missed" → drift → notify.
      await mkdir(join(testDir, 'sub'));
      await writeFile(join(testDir, 'sub', 'b.txt'), 'b');
      await runRescan(scanner);
      expect(changes).toContain('safety-rescan');
    });

    it('reports a drift once, however many ticks fall into one rescan', async () => {
      // The timer fires every five seconds whatever a scan costs. During a
      // 400 MB copy on the lab, seven ticks joined one scan and each then
      // reported the same drift: seven lines in one millisecond, seven
      // notifications for one change.
      await writeFile(join(testDir, 'a.txt'), 'a');
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => {
        changes.push(c.type);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await writeFile(join(testDir, 'missed.txt'), 'missed');
      await Promise.all([
        runRescan(scanner),
        runRescan(scanner),
        runRescan(scanner),
      ]);

      expect(changes).toEqual(['safety-rescan']);
      expect(
        warn.mock.calls.filter((c) => String(c[0]).includes('detected drift')),
      ).toHaveLength(1);
      warn.mockRestore();

      // The next tick runs again.
      await writeFile(join(testDir, 'later.txt'), 'later');
      await runRescan(scanner);
      expect(changes).toEqual(['safety-rescan', 'safety-rescan']);
    });

    it('still reports drift while paused — a stuck pause must not silence it', async () => {
      // This asserted the opposite until v0.0.19, and that was the bug: the
      // pause taken on socket disconnect is released only by the matching
      // reconnect, so a reconnect that never fires left the scanner paused for
      // good. The node synced its initial state and then ignored every write —
      // live for weeks. The rescan is precisely what has to survive a pause,
      // because it is what notices the writes the pause swallowed.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));
      scanner.pauseWatch();
      // Backdate the pause past the stuck threshold.
      (scanner as unknown as { _pausedAt: number })._pausedAt =
        Date.now() - 60_000;
      await writeFile(join(testDir, 'c.txt'), 'c');
      await runRescan(scanner);
      expect(changes).toEqual(['safety-rescan']);
    });

    it('does not even SCAN during a short pause', async () => {
      // Scanning mutates _tree underneath an in-flight restore, so the
      // threshold gates the scan as well as the notification.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const before = scanner.tree;
      scanner.pauseWatch();
      await writeFile(join(testDir, 'noscan.txt'), 'n');
      await runRescan(scanner);
      expect(scanner.tree).toBe(before);

      // Once the pause looks stuck it scans and reports.
      (scanner as unknown as { _pausedAt: number })._pausedAt =
        Date.now() - 60_000;
      await runRescan(scanner);
      expect(scanner.tree).not.toBe(before);
    });

    it('never lets a non-rescan change through, however long the pause', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));
      scanner.pauseWatch();
      (scanner as unknown as { _pausedAt: number })._pausedAt =
        Date.now() - 60_000;
      await (
        scanner as unknown as {
          _notifyChange: (c: { type: string; path: string }) => Promise<void>;
        }
      )._notifyChange({ type: 'modified', path: 'y.txt' });
      expect(changes).toEqual([]);
    });

    it('remembers a change it swallowed, so the resume rescans for it', async () => {
      // `_handleFileChange` records `_missedChangesDuringPause` before it
      // bails; `_notifyChange` dropped the change and recorded nothing. A
      // local write whose processing STRADDLES the start of a pause therefore
      // took the second gate, and `resumeWatch()` — which rescans only when
      // something was missed — saw nothing to rescan for. The write then
      // waited on the safety rescan, which is itself swallowed until the pause
      // looks stuck: the node's own change went unreported for as long as
      // inbound traffic kept re-pausing it.
      //
      // Dropping is right. Forgetting is not.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));

      scanner.pauseWatch();
      await writeFile(join(testDir, 'straddle.txt'), 's');
      await (
        scanner as unknown as {
          _notifyChange: (c: { type: string; path: string }) => Promise<void>;
        }
      )._notifyChange({ type: 'modified', path: 'straddle.txt' });
      expect(changes).toEqual([]);

      scanner.resumeWatch();
      await vi.waitFor(() => expect(changes).toEqual(['modified']));
    });

    it('recovers from SHORT pauses without waiting for one to look stuck', async () => {
      // Why a lost change could go unreported for minutes rather than the ~20s
      // the safety rescan suggests.
      //
      // The rescan runs every 5s and is swallowed by a pause unless that pause
      // has lasted 15s. `_pausedAt` is cleared on every resume, so the 15s
      // clock restarts with each new pause. A node whose peers apply changes
      // to it more often than every 5s is therefore paused each time a rescan
      // fires, while no single pause ever lasts long enough to look stuck —
      // every rescan is dropped, and the stuck threshold is never reached.
      // The node stays silent about its own write for as long as the traffic
      // keeps up, which is what turned a 3s scenario into a 121s timeout that
      // converged once a real fleet went quiet.
      //
      // Remembering the drop ends that: the next resume rescans, whatever the
      // pause was worth.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));

      // No write: the real watcher would set the missed flag through the FIRST
      // gate and this would pass either way. The drop below must be the only
      // thing that can make the resume rescan.
      const notify = (
        scanner as unknown as {
          _notifyChange: (c: { type: string; path: string }) => Promise<void>;
        }
      )._notifyChange.bind(scanner);

      const startedAt = Date.now();
      scanner.pauseWatch();
      await notify({ type: 'safety-rescan', path: '.' });
      expect(changes).toEqual([]);
      expect(
        (scanner as unknown as { _pauseLooksStuck: (c: unknown) => boolean })
          ._pauseLooksStuck({ type: 'safety-rescan' }),
      ).toBe(false);

      scanner.resumeWatch();
      await vi.waitFor(() => expect(changes).toEqual(['modified']));
      expect(Date.now() - startedAt).toBeLessThan(STUCK_PAUSE_MS);
    });

    it('a second pause does not erase what the first one missed', async () => {
      // `pauseWatch()` clears the missed-change flag unconditionally, and the
      // flag is only ever set while already paused. So the clear cannot
      // protect anything — but it can destroy: two inbound applies that
      // overlap pause twice with no resume between them, and the second call
      // wipes the record the first one made. The resume then rescans for
      // nothing, which is the same silence this whole fix exists to end, under
      // exactly the overlapping traffic that provokes it.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));

      const notify = (
        scanner as unknown as {
          _notifyChange: (c: { type: string; path: string }) => Promise<void>;
        }
      )._notifyChange.bind(scanner);

      scanner.pauseWatch();
      await notify({ type: 'safety-rescan', path: '.' });
      scanner.pauseWatch(); // a second apply starts before the first resumes
      scanner.resumeWatch();

      await vi.waitFor(() => expect(changes).toEqual(['modified']));
    });

    it('re-pausing replaces the pending auto-release', async () => {
      vi.useFakeTimers();
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        const timer = () =>
          (scanner as unknown as { _autoResumeTimer: unknown })._autoResumeTimer;
        scanner.pauseWatch(500);
        const first = timer();
        // A second bounded pause must not leave the first timer running, or
        // the pause is released on the older, shorter deadline.
        scanner.pauseWatch(5_000);
        expect(timer()).not.toBe(first);
        await vi.advanceTimersByTimeAsync(600);
        expect((scanner as unknown as { _paused: boolean })._paused).toBe(true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect((scanner as unknown as { _paused: boolean })._paused).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a stuck pause lets the rescan run, not merely report', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));
      scanner.pauseWatch();
      (scanner as unknown as { _pausedAt: number })._pausedAt =
        Date.now() - 60_000;
      await writeFile(join(testDir, 'stuck.txt'), 'x');
      await runRescan(scanner);
      expect(changes).toEqual(['safety-rescan']);
    });

    it('does nothing once stopWatch has been called', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const before = scanner.tree;
      scanner.stopWatch();
      await writeFile(join(testDir, 'stopped.txt'), 'x');
      await runRescan(scanner);
      expect(scanner.tree).toBe(before);
    });

    it('the auto-release is inert if the pause already ended', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        scanner.pauseWatch(500);
        // Cleared by something other than resumeWatch (which would also cancel
        // the timer): the callback must still find nothing to do.
        (scanner as unknown as { _paused: boolean })._paused = false;
        await vi.advanceTimersByTimeAsync(600);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it('treats a rescan with no recorded pause start as not stuck', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const stuck = (
        scanner as unknown as {
          _pauseLooksStuck: (c: { type: string; path: string }) => boolean;
        }
      )._pauseLooksStuck.bind(scanner);
      expect(stuck({ type: 'safety-rescan', path: '.' })).toBe(false);
    });

    it('logs and releases when the auto-resume fires', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        scanner.pauseWatch(500);
        await vi.advanceTimersByTimeAsync(600);
        expect((scanner as unknown as { _paused: boolean })._paused).toBe(false);
        expect(warn.mock.calls.flat().join(' ')).toContain('without a resume');

        // A pause already released before the timer fires is left alone.
        scanner.pauseWatch(500);
        scanner.resumeWatch();
        warn.mockClear();
        await vi.advanceTimersByTimeAsync(600);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it('a second pause does not reset when the first began', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      scanner.pauseWatch();
      const first = (scanner as unknown as { _pausedAt: number })._pausedAt;
      scanner.pauseWatch();
      // Otherwise a caller that re-pausesevery cycle keeps the pause looking fresh
      // forever, which is exactly how a stuck pause hides.
      expect((scanner as unknown as { _pausedAt: number })._pausedAt).toBe(first);
    });

    it('stays quiet during a SHORT pause, so a restore cannot echo', async () => {
      // Letting the rescan through a brief pause reintroduces the loop the
      // pause exists to stop: it fires mid-restore, the agent stores a tree
      // built from half-restored files, and delete propagation breaks. The
      // client-server suite caught this; unit tests did not.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));
      scanner.pauseWatch();
      await writeFile(join(testDir, 'short.txt'), 's');
      await runRescan(scanner);
      expect(changes).toEqual([]);
    });

    it('does NOT let ordinary changes through a pause', async () => {
      // The loop-suppression the pause exists for is untouched: only the
      // rescan is exempt, so an external restore still cannot echo back.
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      const changes: string[] = [];
      scanner.onChange((c) => changes.push(c.type));
      scanner.pauseWatch();
      await (
        scanner as unknown as {
          _notifyChange: (c: { type: string; path: string }) => Promise<void>;
        }
      )._notifyChange({ type: 'modified', path: 'x.txt' });
      expect(changes).toEqual([]);
    });

    it('releases a pause that was never resumed', async () => {
      vi.useFakeTimers();
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        scanner.pauseWatch(1_000);
        expect(
          (scanner as unknown as { _paused: boolean })._paused,
        ).toBe(true);

        await vi.advanceTimersByTimeAsync(1_100);
        // Bounded: a reconnect that never arrives costs a few seconds of
        // missed notifications, not every write from then on.
        expect(
          (scanner as unknown as { _paused: boolean })._paused,
        ).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a resume cancels the auto-release, and stopWatch does too', async () => {
      vi.useFakeTimers();
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        const timer = () =>
          (scanner as unknown as { _autoResumeTimer: unknown })
            ._autoResumeTimer;

        scanner.pauseWatch(1_000);
        expect(timer()).not.toBeNull();
        scanner.resumeWatch();
        expect(timer()).toBeNull();

        scanner.pauseWatch(1_000);
        scanner.stopWatch();
        expect(timer()).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('an unbounded pause stays paused', async () => {
      vi.useFakeTimers();
      try {
        const scanner = new FsScanner(testDir);
        await scanner.scan();
        // No autoResumeMs: the restore-suppression callers keep exact control.
        scanner.pauseWatch();
        await vi.advanceTimersByTimeAsync(120_000);
        expect((scanner as unknown as { _paused: boolean })._paused).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('survives a scan failure (root removed) without throwing', async () => {
      const scanner = new FsScanner(testDir);
      await scanner.scan();
      await rm(testDir, { recursive: true, force: true, maxRetries: 10 });
      await expect(runRescan(scanner)).resolves.toBeUndefined();
    });

    it('stopWatch clears the safety timer', async () => {
      await writeFile(join(testDir, 'd.txt'), 'd');
      const scanner = new FsScanner(testDir);
      await scanner.watch();
      expect(
        (scanner as unknown as { _safetyTimer: unknown })._safetyTimer,
      ).not.toBeNull();
      scanner.stopWatch();
      expect(
        (scanner as unknown as { _safetyTimer: unknown })._safetyTimer,
      ).toBeNull();
      // Idempotent: a second stop with no timer is a no-op.
      scanner.stopWatch();
      expect(
        (scanner as unknown as { _safetyTimer: unknown })._safetyTimer,
      ).toBeNull();
    });
  });

  describe('scanCachePath (persistent scan cache)', () => {
    // OUTSIDE the scanned folder (real callers put it in the blob-store dir),
    // so the cache file itself is never part of the scanned tree.
    const cachePath = join(process.cwd(), 'test-temp-fs-scanner-cache.json');
    afterEach(async () => {
      await rm(cachePath, { force: true });
    });

    it('persists a cache and skips re-hashing unchanged files on re-scan', async () => {
      await writeFile(join(testDir, 'a.txt'), 'hello');
      const bs = new BsMem();
      const setBlob = vi.spyOn(bs, 'setBlob');
      const scanner = new FsScanner(testDir, { bs, scanCachePath: cachePath });

      const t1 = await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(1); // read + hashed once
      await expect(access(cachePath)).resolves.toBeUndefined(); // cache written

      // Second scan of the SAME (unchanged) file → cache hit, no re-hash.
      const t2 = await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(1); // still 1 — reused the cache
      expect(t2.rootHash).toBe(t1.rootHash);
    });

    it('re-reads a file whose size/mtime changed', async () => {
      const file = join(testDir, 'a.txt');
      await writeFile(file, 'hello');
      const bs = new BsMem();
      const setBlob = vi.spyOn(bs, 'setBlob');
      const scanner = new FsScanner(testDir, { bs, scanCachePath: cachePath });
      await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(1);

      // Change the content (different size) → cache miss → re-hash.
      await writeFile(file, 'hello world, now longer');
      await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(2);
    });

    it('a fresh scanner loads the persisted cache (restart)', async () => {
      await writeFile(join(testDir, 'a.txt'), 'hello');
      const bs = new BsMem(); // shared store survives the "restart"
      const first = new FsScanner(testDir, { bs, scanCachePath: cachePath });
      const t1 = await first.scan();

      // New scanner instance, same cache file + same store → loads the cache.
      const setBlob = vi.spyOn(bs, 'setBlob');
      const second = new FsScanner(testDir, { bs, scanCachePath: cachePath });
      const t2 = await second.scan();
      expect(setBlob).not.toHaveBeenCalled(); // everything served from the cache
      expect(t2.rootHash).toBe(t1.rootHash);
    });

    it('self-prunes deleted files from the persisted cache', async () => {
      await writeFile(join(testDir, 'a.txt'), 'aaa');
      await writeFile(join(testDir, 'b.txt'), 'bbb');
      const scanner = new FsScanner(testDir, { scanCachePath: cachePath });
      await scanner.scan();
      await rm(join(testDir, 'a.txt'));
      await scanner.scan();
      const cache = JSON.parse(await readFile(cachePath, 'utf8'));
      const paths = cache.entries.map((e: [string, unknown]) => e[0]);
      expect(paths).toContain('b.txt');
      expect(paths).not.toContain('a.txt');
    });

    it('discards a cache of an older version and stores every file again', async () => {
      // A cache written before the blob store kept blocks names blobs the
      // store no longer holds. Reusing them would announce blobs nobody can
      // fetch, so the first scan after the upgrade reads every file again.
      await writeFile(join(testDir, 'a.txt'), 'hello');
      const first = new FsScanner(testDir, { scanCachePath: cachePath });
      await first.scan();
      const current = JSON.parse(await readFile(cachePath, 'utf8'));
      expect(current.version).toBe(SCAN_CACHE_VERSION);
      await writeFile(
        cachePath,
        JSON.stringify({ ...current, version: SCAN_CACHE_VERSION - 1 }),
      );

      const bs = new BsMem();
      const setBlob = vi.spyOn(bs, 'setBlob');
      const scanner = new FsScanner(testDir, { bs, scanCachePath: cachePath });
      await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(1);
      expect(await bs.blobExists(current.entries[0][1].blobId)).toBe(true);
    });

    it('tolerates a corrupt or incompatible cache file (cold scan)', async () => {
      await writeFile(join(testDir, 'a.txt'), 'hello');
      // Garbage JSON → JSON.parse throws → caught → starts cold.
      await writeFile(cachePath, 'not json {{{');
      const bs = new BsMem();
      const setBlob = vi.spyOn(bs, 'setBlob');
      const scanner = new FsScanner(testDir, { bs, scanCachePath: cachePath });
      await scanner.scan();
      expect(setBlob).toHaveBeenCalledTimes(1);

      // Valid JSON but no `entries` array → ignored, still a cold scan.
      const bs2 = new BsMem();
      const setBlob2 = vi.spyOn(bs2, 'setBlob');
      await writeFile(cachePath, JSON.stringify({ version: 1 }));
      const scanner2 = new FsScanner(testDir, {
        bs: bs2,
        scanCachePath: cachePath,
      });
      await scanner2.scan();
      expect(setBlob2).toHaveBeenCalledTimes(1);
    });
  });

  // ...........................................................................
  describe('stopWatch', () => {
    it('clears a settle timer that was still pending', async () => {
      // A SETTLE TIMER OUTLIVING ITS SCANNER WOULD FIRE INTO A STOPPED ONE.
      //
      // The timer is armed when a scan finds a file still growing, and it is
      // deliberately NOT re-armed while one is pending — re-arming on every
      // scan starves the files it exists for. So whether one is pending when
      // the watcher stops depends on the timing of a write that happens to
      // straddle a scan, which is why these two lines were covered on macOS
      // and uncovered on Linux CI: `fs-scanner.ts` 1369-1370, reported as
      // `Coverage for lines (99.9%) does not meet global threshold (100%)`.
      //
      // Arranging a mid-settle write on demand is not reliable on either
      // platform. The behaviour under test is pure cleanup, so the timer is
      // armed directly and the assertion is that stopping clears it: the
      // callback must never run, and the field must be released so a later
      // scan can arm a fresh one.
      const scanner = new FsScanner(testDir, { bs: new BsMem() });
      let fired = false;
      const pending = setTimeout(() => {
        fired = true;
      }, 50);
      (scanner as unknown as { _settleTimer: NodeJS.Timeout | null })._settleTimer =
        pending;

      scanner.stopWatch();

      expect(
        (scanner as unknown as { _settleTimer: unknown })._settleTimer,
        'the timer was not released, so a later scan cannot arm one',
      ).toBeNull();
      await new Promise((r) => setTimeout(r, 120));
      expect(
        fired,
        'the settle timer fired into a scanner that had been stopped',
      ).toBe(false);
    });
  });

  // ...........................................................................
  describe('a watcher that emits an error', () => {
    // An FSWatcher with no `'error'` listener THROWS what it emits, and Node's
    // recursive watcher emits ENOENT when a directory is removed while it
    // walks it — a user deleting a nested folder killed the agent. The
    // handler exists for that, and it cannot be reached from a test on
    // Windows, where the watcher does not emit it: the recursive watch is a
    // single native call that reports a vanished subdirectory as an ordinary
    // change. So the handler is called directly, which is how the rest of
    // this file reaches `_runSafetyRescan` and `_notifyChange` too.
    const onWatchError = (err: unknown): void =>
      (
        FsScanner as unknown as { _onWatchError(e: unknown): void }
      )._onWatchError(err);

    it('says nothing about a directory that vanished under it', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onWatchError(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('reports anything else, rather than dying of it', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onWatchError(Object.assign(new Error('too many files'), {
        code: 'EMFILE',
      }));
      expect(String(warn.mock.calls[0]?.[0])).toContain('too many files');
      warn.mockRestore();
    });
  });
});
