/**
 * End-to-end: generate the synthetic corpus, scan it with the real strategies, and check
 * every expected finding. Slow (a few minutes), so opt-in: `npm run test:e2e`.
 * Set FIND_DUPES_E2E_DIR to reuse a generated corpus between runs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { generateCorpus, EXPECTATIONS } from '../testing/corpus.js';
import { createCacheStore, type CacheStore } from '../cache/cacheStore.js';
import { runScan } from '../scanner/scanner.js';
import { createMetadataStrategy } from '../strategies/metadata.js';
import { createVideoSequenceStrategy } from '../strategies/videoSequence.js';
import { createAudioSequenceStrategy } from '../strategies/audioSequence.js';
import { createVideoQualityStrategy } from '../strategies/videoQuality.js';
import type { GroupWithMembers } from '../types.js';

const enabled = !!process.env.FIND_DUPES_E2E;

describe.skipIf(!enabled)('synthetic corpus end to end', () => {
  let dir: string;
  let ownDir = false;
  let store: CacheStore;
  let groups: GroupWithMembers[];
  let name: Map<number, string>;
  const timings: Record<string, number> = {};

  beforeAll(async () => {
    dir = process.env.FIND_DUPES_E2E_DIR ?? mkdtempSync(join(tmpdir(), 'fd-corpus-'));
    ownDir = !process.env.FIND_DUPES_E2E_DIR;
    let t = Date.now();
    await generateCorpus(dir);
    timings.generate = Date.now() - t;
    const db = join(mkdtempSync(join(tmpdir(), 'fd-corpus-db-')), 'scan.db');
    store = createCacheStore(db, dir);
    t = Date.now();
    await runScan({
      rootDir: dir, store, thresholds: {}, jobs: 6,
      strategies: [createMetadataStrategy(), createVideoSequenceStrategy(), createAudioSequenceStrategy(), createVideoQualityStrategy()],
      compare: { vmaf: false, budgetMinutes: 5 },
      onProgress: (e) => { if (e.type === 'error') console.error(`scan error ${e.strategy} ${e.path}: ${e.message}`); },
    });
    timings.scan = Date.now() - t;
    groups = store.getGroupsWithMembers();
    name = new Map(store.getAllFiles().map((f) => [f.id, basename(f.path)]));
    console.log('timings (ms)', timings);
    for (const g of groups) {
      const r = g.details?.relation;
      console.log(`${g.strategy.padEnd(18)} ${g.members.map((m) => name.get(m.fileId)).join(' + ')}${r ? `  ${r.kind} @${r.offsetMs}ms covB=${r.coverageB.toFixed(2)}${r.mirrored ? ' mirrored' : ''}` : ''}`);
    }
  }, 30 * 60_000);

  afterAll(() => {
    store?.close();
    if (ownDir) rmSync(dir, { recursive: true, force: true });
  });

  const names = (g: GroupWithMembers) => g.members.map((m) => name.get(m.fileId)!).sort();
  const filmCopies = () => {
    const dup = groups.find((g) => g.strategy === 'videoSequence' && names(g).includes('film.mp4'));
    return new Set(dup ? names(dup) : ['film.mp4']);
  };

  for (const e of EXPECTATIONS) {
    it(`${e.kind}: ${JSON.stringify(e).slice(0, 140)}`, () => {
      if (e.kind === 'duplicate') {
        const g = groups.find((x) => x.strategy === e.strategy && names(x).includes(e.files[0]));
        expect(g, 'group exists').toBeDefined();
        expect(names(g!)).toEqual([...e.files].sort());
        for (const m of e.mirrored ?? []) {
          const id = [...name].find(([, n]) => n === m)![0];
          const firstMirrored = g!.details?.mirroredFileIds?.includes(id);
          const firstIsMirror = g!.details?.mirroredFileIds?.includes(g!.members[0].fileId);
          // Mirroring is relative to the cluster root, so exactly one side of the flip is marked.
          expect(firstMirrored || firstIsMirror).toBe(true);
        }
      } else if (e.kind === 'contains') {
        const copies = e.container === 'film' ? filmCopies() : new Set([e.container]);
        const g = groups.find((x) => x.strategy === e.strategy && x.details?.relation?.kind === 'contains'
          && name.get(x.details.relation.fileB) === e.part && copies.has(name.get(x.details.relation.fileA)!));
        expect(g, `contains group for ${e.part}`).toBeDefined();
        const r = g!.details!.relation!;
        expect(Math.abs(r.offsetMs - e.atSeconds * 1000)).toBeLessThanOrEqual(1500);
        expect(r.coverageB).toBeGreaterThanOrEqual(0.8);
        const containerMirrored = name.get(r.fileA) === 'film_mirror.mp4';
        expect(!!r.mirrored).toBe(!!e.mirrored !== containerMirrored);
      } else if (e.kind === 'overlap') {
        const [x, y] = e.files;
        const ys = y === 'film' ? filmCopies() : new Set([y]);
        const g = groups.find((gr) => gr.strategy === e.strategy && names(gr).includes(x) && names(gr).some((n) => ys.has(n)));
        expect(g, `overlap ${x} ~ ${y}`).toBeDefined();
      } else if (e.kind === 'unrelated') {
        const sequenceGroups = groups.filter((g) => /Sequence|Parts/.test(g.strategy));
        for (const g of sequenceGroups) {
          const together = names(g).filter((n) => e.files.includes(n));
          expect(together.length, `${g.strategy}: ${names(g).join(', ')}`).toBeLessThan(2);
        }
      } else if (e.kind === 'upscaled') {
        const results = store.getAllStrategyResults('videoQuality');
        const byName = new Map(results.map((r) => [name.get(r.fileId), r.metadata]));
        expect(byName.get(e.file)?.nativeHeightEstimate).toBeDefined();
        expect(byName.get('film.mp4')?.nativeHeightEstimate).toBeUndefined();
        expect(byName.get('film_letterbox.mp4')).toMatchObject({ effectiveWidth: 640, effectiveHeight: 270 });
      }
    });
  }
});
