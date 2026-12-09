import type { Strategy, ScanProgressEvent } from '../types.js';
import { createMediaContext } from '../media/context.js';
import { matchSequences, SEQUENCE_STRATEGIES, PROFILES, type MatchTuning } from '../matching/matcher.js';
import type { CacheStore } from '../cache/cacheStore.js';
import { walkDirectory } from './fileWalker.js';
import { groupExact, groupPerceptual } from './grouping.js';
import { computeQualityScore } from './qualityScoring.js';

/**
 * Strategy names that produce match groups. `metadata` is excluded — it is enrichment-only,
 * used for quality scoring and UI display, not for identifying duplicates.
 * Adding a new grouping strategy requires adding its name here.
 */
const GROUPING_STRATEGY_NAMES = new Set(['exactHash', 'perceptualImage', 'perceptualVideo', 'audioFingerprint']);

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
};

/**
 * Runs `worker` over `items` with at most `limit` in flight. Never rejects: workers are
 * expected to handle their own errors (the scanner counts and reports them per file).
 */
export const runPool = async <T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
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
export const runScan = async ({ rootDir, store, strategies, thresholds, force = false, onProgress, jobs = 1, matchTuning = {} }: ScanOptions): Promise<void> => {
  // Step 1: Walk directory and collect all live files
  const liveFiles: Array<{ path: string; size: number; mtime: number; mimeType: string }> = [];
  let ignoredDirs = 0;
  let ignoredFiles = 0;
  await walkDirectory(rootDir, (f) => liveFiles.push(f), undefined, (_, fileCount) => {
    ignoredDirs++;
    ignoredFiles += fileCount;
  });

  // Step 2: Mark deleted files (files in DB that are no longer on disk)
  store.markDeletedExcept(new Set(liveFiles.map((f) => f.path)));

  // Step 3: Cache check and fingerprint each file, `jobs` files at a time.
  let current = 0;
  let skipped = 0;
  let errors = 0;

  const runStrategies = async (
    file: { path: string; mimeType: string },
    fileId: number,
    toRun: Strategy[],
  ): Promise<void> => {
    // One context per file: strategies share its ffprobe output, keyframes and audio print.
    const ctx = createMediaContext();
    for (const strategy of toRun) {
      try {
        const result = await strategy.analyze(file, ctx);
        if (result.sequence) store.upsertSequence(fileId, result.sequence);
        store.upsertStrategyResult(fileId, strategy.name, result.fingerprint, result.metadata ?? {}, strategy.version ?? 1);
      } catch (err) {
        errors++;
        onProgress({ type: 'error', path: file.path, strategy: strategy.name, message: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const processFile = async (walkedFile: typeof liveFiles[number]): Promise<void> => {
    current++;
    onProgress({ type: 'file', path: walkedFile.path, current, total: liveFiles.length });

    const existing = store.getFileByPath(walkedFile.path);
    const applicable = strategies.filter((s) => strategyApplies(s, walkedFile.mimeType));

    if (!force && existing && existing.size === walkedFile.size && existing.mtime === walkedFile.mtime) {
      // File unchanged — only run strategies with no cached result, or one from an older version.
      const missing = applicable.filter((s) => {
        const cached = store.getStrategyResult(existing.id, s.name);
        return !cached || cached.version !== (s.version ?? 1);
      });
      if (missing.length === 0) skipped++;
      else await runStrategies(walkedFile, existing.id, missing);
    } else {
      // New or modified file — invalidate stale results, then upsert
      if (existing) store.invalidateFile(existing.id);
      const fileId = store.upsertFile(walkedFile);
      await runStrategies(walkedFile, fileId, applicable);
    }
  };

  await runPool(liveFiles, Math.max(1, jobs), processFile);

  // Step 4 & 5: Group and quality-score per grouping strategy
  onProgress({ type: 'grouping' });

  // Pre-load all files and metadata once to avoid per-file DB queries in the insertion loop.
  const allFilesMap = new Map(store.getAllFiles().map((f) => [f.id, f]));
  const allMetadataMap = new Map(store.getAllStrategyResults('metadata').map((r) => [r.fileId, r]));
  const liveFileIds = new Set([...allFilesMap.values()].filter((f) => !f.deleted).map((f) => f.id));

  const groupingStrategies = strategies.filter((s) => GROUPING_STRATEGY_NAMES.has(s.name));

  for (const strategy of groupingStrategies) {
    store.clearMatchGroupsForStrategy(strategy.name);

    const results = store.getAllStrategyResults(strategy.name);
    // All-zero fingerprints are degenerate (e.g. silent audio, uniform image) and would
    // cause every such file to cluster together. Filter them out before grouping.
    // Storing them rather than throwing means silent files get a cache hit on re-scans.
    const liveResults = results.filter((r) => liveFileIds.has(r.fileId) && !/^0+$/.test(r.fingerprint));

    const clusters =
      strategy.name === 'exactHash'
        ? groupExact(liveResults)
        : groupPerceptual(liveResults, thresholds[strategy.name] ?? 10);

    for (const cluster of clusters) {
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
    }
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
    const { groups } = matchSequences(
      { iterate: (k) => store.iterateSequences(k), get: (id, k) => store.getSequence(id, k) },
      kind,
      matchTuning,
      (stage, s) => onProgress({ type: 'matching', kind, stage, files: s.files, candidates: s.candidates, done: s.done, relations: s.relations }),
    );
    for (const g of groups) {
      const groupId = store.insertMatchGroup(g.strategy, g.representative, g.similarity, g.details);
      for (const fileId of g.fileIds) store.insertMatchGroupMember(groupId, fileId, qualityOf(fileId));
    }
  }

  const groups = store.getGroupsWithMembers();
  const fileCount = groups.reduce((sum, g) => sum + g.members.length, 0);
  onProgress({ type: 'groups', count: groups.length, fileCount, totalFiles: liveFiles.length, skipped, errors, ignoredDirs, ignoredFiles });
};
