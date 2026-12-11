import type { Strategy, ScanProgressEvent } from '../types.js';
import { createMediaContext } from '../media/context.js';
import { matchSequences, SEQUENCE_STRATEGIES, PROFILES, type MatchTuning } from '../matching/matcher.js';
import { compareGroup, type CompareContext, type CompareResult } from '../matching/compare.js';
import type { GroupSpec } from '../matching/relations.js';
import { DEFAULT_DB_NAME, type CacheStore } from '../cache/cacheStore.js';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { walkDirectory } from './fileWalker.js';
import { groupExact, groupPerceptual } from './grouping.js';
import { computeQualityScore } from './qualityScoring.js';
import type { Stager, StagedFile } from './staging.js';
import { SHA256_KEY } from '../strategies/exactHash.js';
import { createYielder } from '../util/yielder.js';

/**
 * Strategy names that produce match groups. `metadata` is excluded — it is enrichment-only,
 * used for quality scoring and UI display, not for identifying duplicates.
 * Adding a new grouping strategy requires adding its name here.
 */
const GROUPING_STRATEGY_NAMES = new Set(['exactHash', 'perceptualImage', 'perceptualVideo']);

/**
 * Grouping strategies no longer run, whose groups an older scan may have left in the
 * database: cleared on every scan so the report stops showing them.
 * `audioFingerprint` (the first 30 s of audio as one fingerprint) compared every pair of
 * files; `audioSequence` finds the same files, and more, from the whole track.
 */
const RETIRED_GROUPING_STRATEGIES = ['audioFingerprint'];

/**
 * Returns true if a strategy applies to the given MIME type.
 * Handles both exact types (`image/jpeg`) and wildcard patterns (`image/*`).
 */
const strategyApplies = (strategy: Strategy, mimeType: string): boolean =>
  strategy.supportedMimeTypes.some((pattern) => {
    if (pattern.endsWith('/*')) return mimeType.startsWith(pattern.slice(0, -1));
    return pattern === mimeType;
  });

type ScanOptions = {
  rootDir: string;
  store: CacheStore;
  strategies: Strategy[];
  /** Per-strategy Hamming distance thresholds. Keyed by strategy name; falls back to 10 if absent. */
  thresholds: Record<string, number>;
  /** When true, ignore cached fingerprints and re-run all strategies on every file. */
  force?: boolean;
  onProgress: (event: ScanProgressEvent) => void;
  /** Files analyzed in parallel. Each runs its own ffmpeg/fpcalc processes. Default 1. */
  jobs?: number;
  /** Thresholds for sequence matching (videoSequence, audioSequence, semanticVideo). */
  matchTuning?: MatchTuning;
  /**
   * Measure SSIM (and VMAF) between aligned copies in video sequence groups, for at most
   * `budgetMinutes` of wall-clock time. Off when absent.
   */
  compare?: { vmaf: boolean; budgetMinutes: number };
  /**
   * Copy each file to a local folder once before analysing it, instead of letting every
   * tool read it from where it is. For network shares. Off when absent.
   */
  stager?: Stager;
};

/**
 * Runs `worker` over `items` with at most `limit` in flight. Never rejects: workers are
 * expected to handle their own errors (the scanner counts and reports them per file).
 */
export const runPool = async <T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> => {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
};

/**
 * Full scan pipeline:
 *
 * 1. Walk `rootDir` and collect all live image/video files.
 * 2. Soft-delete DB records for files no longer on disk.
 * 3. Fingerprint each file — cache hits only run strategies with no existing result
 *    (handles newly added strategies); cache misses invalidate stale results and run all strategies.
 *    Strategy failures (e.g. fpcalc not installed, corrupt file) are counted and reported in the groups event.
 * 4. For each grouping strategy: clear previous groups, cluster current fingerprints,
 *    insert groups and members with quality scores.
 */
export const runScan = async ({ rootDir, store, strategies, thresholds, force = false, onProgress, jobs = 1, matchTuning = {}, compare, stager }: ScanOptions): Promise<void> => {
  // Step 1: Walk directory and collect all live files
  const liveFiles: Array<{ path: string; size: number; mtime: number; mimeType: string }> = [];
  let ignoredDirs = 0;
  let ignoredFiles = 0;
  const foundDbs: string[] = [];
  await walkDirectory(rootDir, (f) => liveFiles.push(f), undefined, (_, fileCount) => {
    ignoredDirs++;
    ignoredFiles += fileCount;
  }, (dbPath) => foundDbs.push(dbPath));
  const totalBytes = liveFiles.reduce((sum, f) => sum + f.size, 0);
  onProgress({ type: 'walked', files: liveFiles.length, bytes: totalBytes });

  store.recordRoot();

  // Reuse results of earlier scans of subfolders (found by the walk) and of parent folders
  // (looked up on the way to the top of the disk). A database's paths are relative to the
  // folder it sits in. Only files found now, unchanged, are taken.
  const ancestors: string[] = [];
  for (let dir = dirname(resolve(rootDir)); ; dir = dirname(dir)) {
    const candidate = join(dir, DEFAULT_DB_NAME);
    if (existsSync(candidate)) ancestors.push(candidate);
    if (dirname(dir) === dir) break;
  }
  const own = resolve(store.dbPath);
  const live = new Map(liveFiles.map((f) => [f.path, { size: f.size, mtime: f.mtime }]));
  const sources: Array<{ root: string; files: number }> = [];
  for (const dbPath of [...foundDbs, ...ancestors]) {
    if (resolve(dbPath) === own) continue;
    onProgress({ type: 'preparing', step: 'import', path: dbPath });
    const files = store.importFrom(dbPath, dirname(dbPath), live);
    if (files > 0) sources.push({ root: dirname(dbPath), files });
  }
  if (sources.length > 0) onProgress({ type: 'cacheImport', sources });

  // Step 2: Mark deleted files (files in DB that are no longer on disk)
  onProgress({ type: 'preparing', step: 'deleted' });
  store.markDeletedExcept(new Set(liveFiles.map((f) => f.path)));

  // Step 3: Cache check and fingerprint each file, `jobs` files at a time.
  let current = 0;
  let skipped = 0;
  let errors = 0;
  let scannedBytes = 0;
  let analysedFiles = 0;

  const reportError = (path: string, strategy: string, err: unknown) => {
    errors++;
    onProgress({ type: 'error', path, strategy, message: err instanceof Error ? err.message : String(err) });
  };

  const runStrategies = async (
    file: { path: string; mimeType: string; size: number },
    fileId: number,
    toRun: Strategy[],
    staging: Promise<StagedFile | null> | undefined,
  ): Promise<void> => {
    // One context per file: strategies share its ffprobe output, keyframes and audio print.
    const ctx = createMediaContext();

    // A local copy, when one was made: the tools read it instead of the original. A failed
    // copy is reported and the file is read in place.
    let staged: StagedFile | null = null;
    if (staging) {
      try {
        staged = await staging;
      } catch (err) {
        reportError(file.path, 'staging', err);
      }
    }
    if (staged) {
      const { sha256 } = staged;
      void ctx.memo(SHA256_KEY, async () => sha256);
    }
    const target = staged ? { ...file, path: staged.path } : file;

    try {
      for (const strategy of toRun) {
        try {
          const result = await strategy.analyze(target, ctx);
          if (result.sequence) store.upsertSequence(fileId, result.sequence);
          store.upsertStrategyResult(fileId, strategy.name, result.fingerprint, result.metadata ?? {}, strategy.version ?? 1);
        } catch (err) {
          reportError(file.path, strategy.name, err);
        }
      }
    } finally {
      staged?.release();
    }
  };

  // Cache check for every file up front, so the copier knows which files will be read.
  // One batch read of the whole cache rather than queries per file and strategy.
  onProgress({ type: 'preparing', step: 'cache' });
  const cache = store.getCacheIndex();
  const plans = liveFiles.map((walkedFile) => {
    const existing = cache.get(walkedFile.path);
    const applicable = strategies.filter((s) => strategyApplies(s, walkedFile.mimeType));
    if (!force && existing && existing.size === walkedFile.size && existing.mtime === walkedFile.mtime) {
      // File unchanged — only run strategies with no cached result, or one from an older version.
      const missing = applicable.filter((s) => existing.versions.get(s.name) !== (s.version ?? 1));
      return { existing, toRun: missing, changed: false };
    }
    // New or modified file: its stale results are dropped and everything runs.
    return { existing, toRun: applicable, changed: true };
  });

  const toAnalyse = plans.map((p, i) => (p.toRun.length > 0 ? liveFiles[i].size : -1)).filter((size) => size >= 0);
  onProgress({ type: 'planned', files: toAnalyse.length, bytes: toAnalyse.reduce((sum, size) => sum + size, 0) });

  // With a stager, a copier walks the files in scan order and copies those about to have a
  // strategy read all of them, staying up to `lookahead` files ahead of the workers. The
  // network then keeps copying while the CPU analyses, instead of each worker copying its
  // own file and leaving the link idle meanwhile. The stager's space budget bounds it too.
  const staging = new Map<number, Promise<StagedFile | null>>();
  let taken = 0;
  let wakeCopier: (() => void) | undefined;
  if (stager) {
    const lookahead = Math.max(1, jobs) * 2 + 2;
    void (async () => {
      for (let i = 0; i < plans.length; i++) {
        if (!plans[i].toRun.some((s) => s.readsWholeFile)) continue;
        while (i >= taken + lookahead) await new Promise<void>((r) => { wakeCopier = r; });
        const copy = stager.stage(liveFiles[i].path, liveFiles[i].size);
        copy.catch(() => {}); // reported by the worker that awaits it
        staging.set(i, copy);
      }
    })();
  }

  const processFile = async (walkedFile: typeof liveFiles[number], index: number): Promise<void> => {
    current++;
    taken = index + 1;
    wakeCopier?.();
    onProgress({ type: 'file', path: walkedFile.path, current, total: liveFiles.length, scannedBytes });

    const { existing, toRun, changed } = plans[index];
    if (toRun.length === 0) {
      skipped++;
      return;
    }
    let fileId = existing?.id;
    if (changed || fileId === undefined) {
      if (existing) store.invalidateFile(existing.id);
      fileId = store.upsertFile(walkedFile);
    }
    // The copier only starts a copy once the file is within reach, so it may not have got
    // here yet: wait for it rather than read the original in parallel.
    let copy = staging.get(index);
    if (stager && !copy && toRun.some((s) => s.readsWholeFile)) {
      while (!(copy = staging.get(index))) await new Promise((r) => setTimeout(r, 5));
    }
    await runStrategies(walkedFile, fileId, toRun, copy);
    scannedBytes += walkedFile.size;
    onProgress({ type: 'analysed', files: ++analysedFiles, bytes: scannedBytes });
  };

  await runPool(liveFiles, Math.max(1, jobs), processFile);

  // Step 4 & 5: Group and quality-score per grouping strategy
  onProgress({ type: 'grouping' });

  // Pre-load all files and metadata once to avoid per-file DB queries in the insertion loop.
  const allFilesMap = new Map(store.getAllFiles().map((f) => [f.id, f]));
  // Metadata plus picture analysis (videoQuality), merged per file.
  const allMetadataMap = new Map(store.getAllStrategyResults('metadata').map((r) => [r.fileId, r]));
  for (const r of store.getAllStrategyResults('videoQuality')) {
    const base = allMetadataMap.get(r.fileId);
    allMetadataMap.set(r.fileId, { ...r, ...base, metadata: { ...(base?.metadata ?? {}), ...r.metadata } });
  }
  const liveFileIds = new Set([...allFilesMap.values()].filter((f) => !f.deleted).map((f) => f.id));

  const groupingStrategies = strategies.filter((s) => GROUPING_STRATEGY_NAMES.has(s.name));
  for (const name of RETIRED_GROUPING_STRATEGIES) store.clearMatchGroupsForStrategy(name);

  // Groups are written in batches, one transaction each: one commit per group and member
  // would wait on the network thousands of times when the database is on a share. Between
  // batches the event loop gets a turn, so the status line keeps redrawing.
  const SAVE_BATCH = 500;
  const saveInBatches = async <T>(strategy: string, items: readonly T[], save: (item: T) => void): Promise<void> => {
    const pause = createYielder();
    for (let i = 0; i < items.length; i += SAVE_BATCH) {
      const batch = items.slice(i, i + SAVE_BATCH);
      store.transaction(() => batch.forEach(save));
      onProgress({ type: 'saving', strategy, done: Math.min(i + SAVE_BATCH, items.length), total: items.length });
      const p = pause();
      if (p) await p;
    }
  };

  for (const strategy of groupingStrategies) {
    store.clearMatchGroupsForStrategy(strategy.name);

    const results = store.getAllStrategyResults(strategy.name);
    // All-zero fingerprints are degenerate (e.g. silent audio, uniform image) and would
    // cause every such file to cluster together. Filter them out before grouping.
    // Storing them rather than throwing means silent files get a cache hit on re-scans.
    const liveResults = results.filter((r) => liveFileIds.has(r.fileId) && !/^0+$/.test(r.fingerprint));

    onProgress({ type: 'grouping', strategy: strategy.name, done: 0, total: liveResults.length });
    const clusters =
      strategy.name === 'exactHash'
        ? groupExact(liveResults)
        : await groupPerceptual(liveResults, thresholds[strategy.name] ?? 10,
          (done, total) => onProgress({ type: 'grouping', strategy: strategy.name, done, total }));

    await saveInBatches(strategy.name, clusters, (cluster) => {
      const groupId = store.insertMatchGroup(
        strategy.name,
        cluster.representativeFingerprint,
        cluster.similarityScore,
      );
      for (const fileId of cluster.fileIds) {
        const file = allFilesMap.get(fileId);
        const sr = allMetadataMap.get(fileId);
        const qualityScore = computeQualityScore(
          sr?.metadata ?? {},
          file?.mimeType ?? '',
          file?.size ?? 0,
          file?.path ?? '',
        );
        store.insertMatchGroupMember(groupId, fileId, qualityScore);
      }
    });
  }

  // Sequence strategies: matched as time series, producing duplicate clusters and
  // contains/overlap pairs with their aligned segments.
  const qualityOf = (fileId: number) => {
    const file = allFilesMap.get(fileId);
    return computeQualityScore(allMetadataMap.get(fileId)?.metadata ?? {}, file?.mimeType ?? '', file?.size ?? 0, file?.path ?? '');
  };
  for (const strategy of strategies) {
    const kind = SEQUENCE_STRATEGIES[strategy.name];
    if (!kind) continue;
    const profile = PROFILES[kind];
    store.clearMatchGroupsForStrategy(profile.strategy);
    store.clearMatchGroupsForStrategy(profile.partsStrategy);
    const { groups } = await matchSequences(
      { iterate: (k) => store.iterateSequences(k), get: (id, k) => store.getSequence(id, k) },
      kind,
      matchTuning,
      (stage, s) => onProgress({ type: 'matching', kind, stage, files: s.files, candidates: s.candidates, done: s.done, relations: s.relations }),
    );
    // Measured comparison of aligned copies, biggest groups (by bytes) first, within budget.
    const preferred = new Map<GroupSpec, number>();
    if (compare && kind === 'video' && groups.length) {
      const bytes = (g: GroupSpec) => g.fileIds.reduce((sum, id) => sum + (allFilesMap.get(id)?.size ?? 0), 0);
      const ordered = [...groups].sort((x, y) => bytes(y) - bytes(x));
      const tally: CompareResult = { measured: 0, cached: 0, skipped: 0, failed: 0 };
      // Loaded at once: one query per pair is slow when the cache sits on a network share.
      const pairCache = store.getAllPairMetrics();
      const ctx: CompareContext = {
        files: allFilesMap,
        metadata: new Map([...allMetadataMap].map(([id, r]) => [id, r.metadata])),
        qualityOf,
        getCached: (a, b) => pairCache.get(`${a}:${b}`),
        putCached: (m) => {
          store.upsertPairMetrics(m);
          pairCache.set(`${m.referenceFileId}:${m.fileId}`, m);
        },
        retryFailed: force,
        vmaf: compare.vmaf,
        deadline: Date.now() + compare.budgetMinutes * 60_000,
      };
      for (const [i, g] of ordered.entries()) {
        onProgress({ type: 'matching', kind, stage: 'comparing', done: i, candidates: ordered.length,
          measured: tally.measured, cached: tally.cached, failed: tally.failed });
        const best = await compareGroup(g, ctx, tally);
        if (best !== undefined) preferred.set(g, best);
      }
      onProgress({ type: 'matching', kind, stage: 'compared', measured: tally.measured, cached: tally.cached, failed: tally.failed, relations: tally.skipped });
    }

    await saveInBatches(profile.strategy, groups, (g) => {
      const groupId = store.insertMatchGroup(g.strategy, g.representative, g.similarity, g.details);
      const scores = new Map(g.fileIds.map((id) => [id, qualityOf(id)]));
      const pick = preferred.get(g);
      // A smaller copy measured as identical to the best one goes to the top.
      if (pick !== undefined) scores.set(pick, Math.max(...scores.values()) * 1.0001 + 1);
      for (const fileId of g.fileIds) store.insertMatchGroupMember(groupId, fileId, scores.get(fileId)!);
    });
  }

  // Counted, not loaded: loading every group with its members is a query per group.
  const { groups: groupCount, members: fileCount } = store.countGroups();
  onProgress({ type: 'groups', count: groupCount, fileCount, totalFiles: liveFiles.length, skipped, errors, ignoredDirs, ignoredFiles,
    scannedBytes, totalBytes,
  });
};
