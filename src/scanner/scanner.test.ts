import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, copyFileSync, mkdirSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCacheStore } from '../cache/cacheStore.js';
import { createExactHashStrategy } from '../strategies/exactHash.js';
import { runScan } from './scanner.js';
import { createStager } from './staging.js';
import type { Strategy, Sequence, ScanProgressEvent } from '../types.js';
import { randomVideo, cutVideo } from '../matching/testSequences.js';

const FIXTURES = join(import.meta.dirname, '../strategies/fixtures');

let root: string;
let dbPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'find-dupes-scan-'));
  dbPath = join(root, 'test.db');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('detects exact duplicate images', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));

  const store = createCacheStore(dbPath);
  await runScan({
    rootDir: root,
    store,
    strategies: [createExactHashStrategy()],
    thresholds: {},
    onProgress: () => {},
  });

  const groups = store.getGroupsWithMembers();
  expect(groups).toHaveLength(1);
  expect(groups[0].strategy).toBe('exactHash');
  expect(groups[0].members).toHaveLength(2);
  store.close();
});

it('skips unchanged files on re-scan (caches correctly)', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));

  const store = createCacheStore(dbPath);
  const baseStrategy = createExactHashStrategy();
  let callCount = 0;
  const trackingStrategy = {
    ...baseStrategy,
    analyze: async (f: Parameters<typeof baseStrategy.analyze>[0]) => {
      callCount++;
      return baseStrategy.analyze(f);
    },
  };

  await runScan({ rootDir: root, store, strategies: [trackingStrategy], thresholds: {}, onProgress: () => {} });
  const firstCount = callCount;

  // Re-scan without modifying the file
  await runScan({ rootDir: root, store, strategies: [trackingStrategy], thresholds: {}, onProgress: () => {} });

  // Strategy should not have been called again for the unchanged file
  expect(callCount).toBe(firstCount);
  store.close();
});

it('marks deleted files that no longer exist on re-scan', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
  copyFileSync(join(FIXTURES, 'blue-10x10.png'), join(root, 'b.png'));

  const store = createCacheStore(dbPath);
  await runScan({ rootDir: root, store, strategies: [createExactHashStrategy()], thresholds: {}, onProgress: () => {} });

  // Remove b.png and rescan
  rmSync(join(root, 'b.png'));
  await runScan({ rootDir: root, store, strategies: [createExactHashStrategy()], thresholds: {}, onProgress: () => {} });

  const deletedFile = store.getFileByPath(join(root, 'b.png'));
  expect(deletedFile?.deleted).toBe(true);
  store.close();
});

it('runs missing strategy on unchanged file without re-running existing ones', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));

  const store = createCacheStore(dbPath);
  const strategy1 = createExactHashStrategy();
  let s1Calls = 0;
  const tracking1 = {
    ...strategy1,
    analyze: async (f: Parameters<typeof strategy1.analyze>[0]) => { s1Calls++; return strategy1.analyze(f); },
  };

  // First scan: only strategy1
  await runScan({ rootDir: root, store, strategies: [tracking1], thresholds: {}, onProgress: () => {} });
  expect(s1Calls).toBe(1);

  // Second scan: add a second strategy — strategy1 should NOT re-run (result already cached)
  const strategy2 = { ...strategy1, name: 'strategy2' };
  let s2Calls = 0;
  const tracking2 = {
    ...strategy2,
    analyze: async (f: Parameters<typeof strategy2.analyze>[0]) => { s2Calls++; return strategy2.analyze(f); },
  };

  await runScan({ rootDir: root, store, strategies: [tracking1, tracking2], thresholds: {}, onProgress: () => {} });
  expect(s1Calls).toBe(1); // not called again
  expect(s2Calls).toBe(1); // called once for the new strategy
  store.close();
});

it('emits progress events', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));

  const store = createCacheStore(dbPath);
  const events: string[] = [];
  await runScan({
    rootDir: root,
    store,
    strategies: [createExactHashStrategy()],
    thresholds: {},
    onProgress: (e) => events.push(e.type),
  });

  expect(events).toContain('file');
  expect(events).toContain('groups');
  store.close();
});

describe('strategy versions, shared context, sequences and jobs', () => {
  const fakeStrategy = (overrides: Partial<Strategy> = {}): Strategy & { calls: number } => {
    const s = {
      name: 'fake',
      supportedMimeTypes: ['image/*'],
      calls: 0,
      analyze: async () => {
        s.calls++;
        return { fingerprint: 'fp' };
      },
      ...overrides,
    };
    return s;
  };

  it('reports the files and size of the folder once listed, before analysing any', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));
    const size = statSync(join(root, 'a.jpg')).size;
    const store = createCacheStore(dbPath);
    const events: ScanProgressEvent[] = [];
    await runScan({ rootDir: root, store, strategies: [fakeStrategy()], thresholds: {}, onProgress: (e) => events.push(e) });
    expect(events[0]).toEqual({ type: 'walked', files: 2, bytes: 2 * size });
    store.close();
  });

  it('reports how much it will analyse, leaving out cached files', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    const size = statSync(join(root, 'a.jpg')).size;
    const store = createCacheStore(dbPath);
    const planned = async () => {
      let p: ScanProgressEvent | undefined;
      await runScan({ rootDir: root, store, strategies: [fakeStrategy()], thresholds: {}, onProgress: (e) => { if (e.type === 'planned') p = e; } });
      return p;
    };
    expect(await planned()).toEqual({ type: 'planned', files: 1, bytes: size });
    expect(await planned()).toEqual({ type: 'planned', files: 0, bytes: 0 });
    store.close();
  });

  it('reports each finished file with the running count and size, leaving out cached files', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));
    const size = statSync(join(root, 'a.jpg')).size;
    const store = createCacheStore(dbPath);
    const analysed = async () => {
      const events: ScanProgressEvent[] = [];
      await runScan({ rootDir: root, store, strategies: [fakeStrategy()], thresholds: {}, onProgress: (e) => { if (e.type === 'analysed') events.push(e); } });
      return events;
    };
    expect(await analysed()).toEqual([
      { type: 'analysed', files: 1, bytes: size },
      { type: 'analysed', files: 2, bytes: 2 * size },
    ]);
    expect(await analysed()).toEqual([]);
    store.close();
  });

  it('reports bytes analysed this run and the folder total', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));
    const size = statSync(join(root, 'a.jpg')).size;
    const store = createCacheStore(dbPath);
    const summary = async () => {
      let done: Extract<ScanProgressEvent, { type: 'groups' }> | undefined;
      await runScan({ rootDir: root, store, strategies: [fakeStrategy()], thresholds: {}, onProgress: (e) => { if (e.type === 'groups') done = e; } });
      return done!;
    };
    expect(await summary()).toMatchObject({ scannedBytes: 2 * size, totalBytes: 2 * size });
    expect(await summary()).toMatchObject({ scannedBytes: 0, totalBytes: 2 * size });
    store.close();
  });

  it('reports bytes of finished files in each file event, for a throughput readout', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));
    const size = statSync(join(root, 'a.jpg')).size;
    const store = createCacheStore(dbPath);
    const done: number[] = [];
    await runScan({ rootDir: root, store, strategies: [fakeStrategy()], thresholds: {}, onProgress: (e) => { if (e.type === 'file') done.push(e.scannedBytes); } });
    expect(done).toEqual([0, size]);
    store.close();
  });

  it('re-runs a cached strategy when its version changes', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    const store = createCacheStore(dbPath);
    const v1 = fakeStrategy();
    await runScan({ rootDir: root, store, strategies: [v1], thresholds: {}, onProgress: () => {} });
    await runScan({ rootDir: root, store, strategies: [v1], thresholds: {}, onProgress: () => {} });
    expect(v1.calls).toBe(1);
    const v2 = fakeStrategy({ version: 2 });
    await runScan({ rootDir: root, store, strategies: [v2], thresholds: {}, onProgress: () => {} });
    expect(v2.calls).toBe(1);
    store.close();
  });

  it('gives every strategy of a file the same media context', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    const store = createCacheStore(dbPath);
    let probes = 0;
    const probing = (name: string): Strategy => ({
      name,
      supportedMimeTypes: ['image/*'],
      analyze: async (_f, ctx) => {
        await ctx!.memo('probe', async () => { probes++; });
        return { fingerprint: name };
      },
    });
    await runScan({ rootDir: root, store, strategies: [probing('one'), probing('two')], thresholds: {}, onProgress: () => {} });
    expect(probes).toBe(1);
    store.close();
  });

  it('stores sequences returned by a strategy', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    const store = createCacheStore(dbPath);
    const seq = fakeStrategy({
      analyze: async () => ({
        fingerprint: 'n=1',
        sequence: { kind: 'video', wordsPerSample: 1, durationMs: 10, times: new Uint32Array([0]), hashes: new Uint32Array([7]), flags: new Uint8Array([0]) },
      }),
    });
    await runScan({ rootDir: root, store, strategies: [seq], thresholds: {}, onProgress: () => {} });
    const fileId = store.getFileByPath(join(root, 'a.jpg'))!.id;
    expect([...store.getSequence(fileId, 'video')!.hashes]).toEqual([7]);
    store.close();
  });

  it('analyzes files concurrently up to the job limit', async () => {
    for (const n of ['a', 'b', 'c', 'd']) copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, `${n}.jpg`));
    const store = createCacheStore(dbPath);
    let inFlight = 0;
    let peak = 0;
    const slow = fakeStrategy({
      analyze: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return { fingerprint: 'fp' };
      },
    });
    await runScan({ rootDir: root, store, strategies: [slow], thresholds: {}, onProgress: () => {}, jobs: 3 });
    expect(peak).toBe(3);
    store.close();
  });
});

describe('sequence matching during a scan', () => {
  it('stores contains groups with relation details for sequence strategies', async () => {
    for (const n of ['film', 'clip', 'other']) copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, `${n}.jpg`));
    const film = randomVideo(300, 1);
    const seqs: Record<string, Sequence> = {
      film,
      clip: cutVideo(film, { from: 100, to: 130, noise: 1 }),
      other: randomVideo(300, 2),
    };
    const fakeVideoSequence: Strategy = {
      name: 'videoSequence',
      supportedMimeTypes: ['image/*'],
      analyze: async (f) => {
        const name = f.path.split('/').pop()!.replace('.jpg', '');
        return { fingerprint: name, sequence: seqs[name] };
      },
    };
    const store = createCacheStore(dbPath, root);
    const events: string[] = [];
    await runScan({
      rootDir: root, store, strategies: [fakeVideoSequence], thresholds: {},
      onProgress: (e) => { if (e.type === 'matching') events.push(e.stage); },
    });
    const groups = store.getGroupsWithMembers();
    expect(groups).toHaveLength(1);
    expect(groups[0].strategy).toBe('sharedVideoParts');
    expect(groups[0].members.map((m) => m.file.path.split('/').pop()).sort()).toEqual(['clip.jpg', 'film.jpg']);
    expect(groups[0].details?.relation?.kind).toBe('contains');
    expect(events).toContain('done');

    // Re-scanning replaces the groups rather than adding to them.
    await runScan({ rootDir: root, store, strategies: [fakeVideoSequence], thresholds: {}, onProgress: () => {} });
    expect(store.getGroupsWithMembers()).toHaveLength(1);
    store.close();
  });
});

describe('local staging', () => {
  const recorder = (name: string, readsWholeFile: boolean, seen: string[]): Strategy => ({
    name,
    supportedMimeTypes: ['image/*'],
    readsWholeFile,
    analyze: async (f) => {
      seen.push(f.path);
      if (f.path.endsWith('b.jpg') || f.path.endsWith('2.jpg')) throw new Error('bad file');
      return { fingerprint: name };
    },
  });

  it('runs strategies on a local copy, reuses its hash, and names the original in errors', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'b.jpg'));
    const stageDir = mkdtempSync(join(tmpdir(), 'find-dupes-stage-'));
    const stager = await createStager({ dir: stageDir, maxBytes: 1_000_000 });
    const seen: string[] = [];
    const errors: string[] = [];
    const store = createCacheStore(dbPath);
    await runScan({
      rootDir: root, store, strategies: [createExactHashStrategy(), recorder('rec', true, seen)], thresholds: {}, stager,
      onProgress: (e) => { if (e.type === 'error') errors.push(e.path); },
    });
    expect(seen).toHaveLength(2);
    expect(seen.every((p) => p.startsWith(stager.sessionDir))).toBe(true);
    expect(errors).toEqual([join(root, 'b.jpg')]);
    // Same hash as reading the file directly: both copies form one exact group.
    expect(store.getGroupsWithMembers().filter((g) => g.strategy === 'exactHash')).toHaveLength(1);
    expect(store.getFileByPath(join(root, 'a.jpg'))).toBeTruthy();
    expect(readdirSync(stager.sessionDir)).toEqual([]);
    store.close();
    await stager.close();
    rmSync(stageDir, { recursive: true, force: true });
  });

  it('copies the next files while the current one is analysed', async () => {
    for (const n of ['a', 'b', 'c']) copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, `${n}.jpg`));
    const stageDir = mkdtempSync(join(tmpdir(), 'find-dupes-stage-'));
    const real = await createStager({ dir: stageDir, maxBytes: 1_000_000 });
    const requested: string[] = [];
    const stager = { ...real, stage: (p: string, size: number) => { requested.push(p); return real.stage(p, size); } };
    const seenAhead: number[] = [];
    const slow: Strategy = {
      name: 'slow', supportedMimeTypes: ['image/*'], readsWholeFile: true,
      analyze: async () => {
        await new Promise((r) => setTimeout(r, 30));
        seenAhead.push(requested.length);
        return { fingerprint: 'x' };
      },
    };
    const store = createCacheStore(dbPath);
    await runScan({ rootDir: root, store, strategies: [slow], thresholds: {}, jobs: 1, stager, onProgress: () => {} });
    // While the first file was analysed, the other two had already been asked for.
    expect(seenAhead[0]).toBe(3);
    expect(readdirSync(real.sessionDir)).toEqual([]);
    store.close();
    await real.close();
    rmSync(stageDir, { recursive: true, force: true });
  });

  it('reads in place when no strategy to run reads the whole file', async () => {
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
    const stageDir = mkdtempSync(join(tmpdir(), 'find-dupes-stage-'));
    const stager = await createStager({ dir: stageDir, maxBytes: 1_000_000 });
    const seen: string[] = [];
    const store = createCacheStore(dbPath);
    await runScan({ rootDir: root, store, strategies: [recorder('light', false, seen)], thresholds: {}, stager, onProgress: () => {} });
    expect(seen).toEqual([join(root, 'a.jpg')]);
    store.close();
    await stager.close();
    rmSync(stageDir, { recursive: true, force: true });
  });
});

describe('reusing caches of other scans', () => {
  const counting = () => {
    const s = {
      name: 'count', supportedMimeTypes: ['image/*'], calls: 0,
      analyze: async () => { s.calls++; return { fingerprint: 'fp' }; },
    };
    return s;
  };

  it('a parent scan reuses a subfolder scan, and a subfolder scan reuses a parent scan', async () => {
    mkdirSync(join(root, 'child'));
    mkdirSync(join(root, 'other'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'child', 'a.jpg'));
    copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'other', 'b.jpg'));
    const childRoot = join(root, 'child');

    const s1 = counting();
    const childStore = createCacheStore(join(childRoot, '.find-dupes.db'), childRoot);
    await runScan({ rootDir: childRoot, store: childStore, strategies: [s1], thresholds: {}, onProgress: () => {} });
    childStore.close();
    expect(s1.calls).toBe(1);

    const s2 = counting();
    const events: ScanProgressEvent[] = [];
    const parentStore = createCacheStore(join(root, '.find-dupes.db'), root);
    await runScan({ rootDir: root, store: parentStore, strategies: [s2], thresholds: {}, onProgress: (e) => events.push(e) });
    parentStore.close();
    expect(s2.calls).toBe(1); // only other/b.jpg
    expect(events.find((e) => e.type === 'cacheImport')).toEqual({ type: 'cacheImport', sources: [{ root: childRoot, files: 1 }] });

    // A new subfolder scan finds the parent's results for b.jpg.
    rmSync(join(childRoot, '.find-dupes.db'));
    const otherRoot = join(root, 'other');
    const s3 = counting();
    const otherStore = createCacheStore(join(otherRoot, '.find-dupes.db'), otherRoot);
    await runScan({ rootDir: otherRoot, store: otherStore, strategies: [s3], thresholds: {}, onProgress: () => {} });
    otherStore.close();
    expect(s3.calls).toBe(0);
  });
});

it('clears groups an older version left from the retired audioFingerprint strategy', async () => {
  copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, 'a.jpg'));
  const store = createCacheStore(dbPath);
  const a = store.upsertFile({ path: join(root, 'a.jpg'), size: 1, mtime: 1, mimeType: 'image/jpeg' });
  const g = store.insertMatchGroup('audioFingerprint', 'fp', 99);
  store.insertMatchGroupMember(g, a, 1);
  await runScan({ rootDir: root, store, strategies: [createExactHashStrategy()], thresholds: {}, onProgress: () => {} });
  expect(store.getGroupsWithMembers().filter((x) => x.strategy === 'audioFingerprint')).toEqual([]);
  store.close();
});

it('saves groups with progress, and counts them for the summary', async () => {
  for (const n of ['a', 'b', 'c']) copyFileSync(join(FIXTURES, 'red-10x10.jpg'), join(root, `${n}.jpg`));
  const store = createCacheStore(dbPath);
  const events: ScanProgressEvent[] = [];
  await runScan({ rootDir: root, store, strategies: [createExactHashStrategy()], thresholds: {}, onProgress: (e) => events.push(e) });
  expect(events).toContainEqual({ type: 'saving', strategy: 'exactHash', done: 1, total: 1 });
  expect(events.find((e) => e.type === 'groups')).toMatchObject({ count: 1, fileCount: 3 });
  store.close();
});
