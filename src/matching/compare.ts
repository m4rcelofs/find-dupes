/**
 * Measured quality comparison between copies of the same content.
 *
 * Resolution and bitrate only hint at quality. Once copies are aligned we can measure it:
 * each copy is compared with one reference copy with SSIM, and VMAF when enabled, at three
 * aligned points. Results, failures included, are cached per pair of unchanged files.
 *
 * The reference is the best-scoring copy, unless an earlier scan already measured most of
 * the group against another member: that one stays the reference, so a rerun measures only
 * the copies that are new to the group.
 *
 * Measurements feed back into which copy is recommended: a copy whose VMAF against the
 * reference is ≥ EQUAL_VMAF looks the same, so the smallest such copy is preferred — this is
 * how a fake-4K upscale loses to the 1080p file it was made from.
 */
import type { FileInfo, FileMetadata, PairMetrics } from '../types.js';
import type { GroupSpec } from './relations.js';
import { measurePair, type MeasureOptions, type Measurement } from '../media/compare.js';

/** VMAF at or above this against the reference counts as visually the same. */
export const EQUAL_VMAF = 95;
/** Length of each compared stretch (seconds). */
const STRETCH_SECONDS = 4;
/** Largest picture compared; bigger references are scaled down (VMAF models a 1080p view). */
const MAX_COMPARE_WIDTH = 1920;

export type CompareContext = {
  files: Map<number, FileInfo>;
  metadata: Map<number, FileMetadata>;
  qualityOf: (fileId: number) => number;
  getCached: (referenceFileId: number, fileId: number) => PairMetrics | undefined;
  putCached: (m: PairMetrics) => void;
  measure?: (o: MeasureOptions) => Promise<Measurement>;
  /** Measure again pairs whose earlier measurement failed. */
  retryFailed?: boolean;
  vmaf: boolean;
  /** Wall-clock time after which no new measurement starts (ms since epoch). */
  deadline: number;
  now?: () => number;
};

export type CompareResult = { measured: number; cached: number; skipped: number; failed: number };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** Compare size: the reference's picture area, capped at MAX_COMPARE_WIDTH wide. */
const compareSize = (m: FileMetadata | undefined): { width: number; height: number } | undefined => {
  const w = m?.effectiveWidth ?? m?.width;
  const h = m?.effectiveHeight ?? m?.height;
  if (!w || !h) return undefined;
  const scale = Math.min(1, MAX_COMPARE_WIDTH / w);
  return { width: even(w * scale), height: even(h * scale) };
};

/**
 * Aligned start times (seconds) in the reference and the other file, spread over the
 * stretch they share. Empty when they share less than one compared stretch.
 */
export const alignedPoints = (group: GroupSpec, ref: number, other: number, durations: Map<number, number>): Array<[number, number]> => {
  const len = STRETCH_SECONDS * 1000;
  const points: Array<[number, number]> = [];
  const rel = group.details.relation;
  if (rel) {
    // Map each segment into (reference time, other time).
    const segs = rel.segments.map((s) => (rel.fileA === ref
      ? { r0: s.aStart, r1: s.aEnd, off: s.bStart - s.aStart }
      : { r0: s.bStart, r1: s.bEnd, off: s.aStart - s.bStart }));
    const usable = segs.filter((s) => s.r1 - s.r0 >= len).sort((x, y) => (y.r1 - y.r0) - (x.r1 - x.r0));
    if (!usable.length) return [];
    const s = usable[0];
    for (const f of [0.2, 0.5, 0.8]) {
      const r = s.r0 + f * (s.r1 - s.r0 - len);
      points.push([r / 1000, (r + s.off) / 1000]);
    }
    return points;
  }
  const offsets = group.details.offsets ?? {};
  // time in other = time in reference − offsets[ref] + offsets[other]
  const shift = (offsets[other] ?? 0) - (offsets[ref] ?? 0);
  const durR = durations.get(ref) ?? 0;
  const durO = durations.get(other) ?? 0;
  const lo = Math.max(0, -shift);
  const hi = Math.min(durR, durO - shift) - len;
  if (hi <= lo) return [];
  for (const f of [0.2, 0.5, 0.8]) {
    const r = lo + f * (hi - lo);
    points.push([r / 1000, (r + shift) / 1000]);
  }
  return points;
};

const average = (xs: Array<number | undefined>): number | undefined => {
  const v = xs.filter((x): x is number => x !== undefined);
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1000) / 1000 : undefined;
};

/**
 * Measure every member of `group` against its best-scoring member, recording the results in
 * `group.details.metrics`. Returns the ids whose quality score should rise to the top, if a
 * smaller copy measured as visually identical to the reference.
 */
export const compareGroup = async (group: GroupSpec, ctx: CompareContext, tally: CompareResult): Promise<number | undefined> => {
  const now = ctx.now ?? Date.now;
  const measure = ctx.measure ?? measurePair;
  const videos = group.fileIds.filter((id) => ctx.files.get(id)?.mimeType.startsWith('video/'));
  if (videos.length < 2) return undefined;
  const top = videos.reduce((best, id) => (ctx.qualityOf(id) > ctx.qualityOf(best) ? id : best), videos[0]);
  const ref = pickReference(videos, top, ctx);
  const size = compareSize(ctx.metadata.get(ref));
  if (!size) return undefined;
  const durations = new Map(videos.map((id) => [id, (ctx.metadata.get(id)?.duration ?? 0) * 1000]));
  const mirrored = new Set(group.details.mirroredFileIds ?? []);
  const metrics: PairMetrics[] = [];

  for (const id of videos) {
    if (id === ref) continue;
    const cached = ctx.getCached(ref, id);
    if (cached?.failed && !ctx.retryFailed) {
      tally.failed++;
      continue;
    }
    if (cached && isComplete(cached, ctx)) {
      metrics.push(cached);
      tally.cached++;
      continue;
    }
    if (now() > ctx.deadline) {
      tally.skipped++;
      continue;
    }
    const points = alignedPoints(group, ref, id, durations);
    if (!points.length) {
      tally.skipped++;
      continue;
    }
    const refMeta = ctx.metadata.get(ref);
    const meta = ctx.metadata.get(id);
    try {
      const results: Measurement[] = [];
      for (const [tr, to] of points) {
        results.push(await measure({
          reference: { path: ctx.files.get(ref)!.path, start: tr, cropWidth: refMeta?.effectiveWidth, cropHeight: refMeta?.effectiveHeight },
          distorted: {
            path: ctx.files.get(id)!.path, start: to, cropWidth: meta?.effectiveWidth, cropHeight: meta?.effectiveHeight,
            mirrored: mirrored.has(id) !== mirrored.has(ref),
          },
          seconds: STRETCH_SECONDS,
          ...size,
          vmaf: ctx.vmaf,
        }));
      }
      const m: PairMetrics = {
        referenceFileId: ref,
        fileId: id,
        ...(average(results.map((r) => r.ssim)) !== undefined ? { ssim: average(results.map((r) => r.ssim)) } : {}),
        ...(average(results.map((r) => r.vmaf)) !== undefined ? { vmaf: average(results.map((r) => r.vmaf)) } : {}),
      };
      ctx.putCached(m);
      metrics.push(m);
      tally.measured++;
    } catch {
      ctx.putCached({ referenceFileId: ref, fileId: id, failed: true });
      tally.failed++;
    }
  }
  if (metrics.length) group.details.metrics = metrics;

  // A smaller copy that looks identical to the best-scoring one is the better one to keep.
  // Copies identical to the reference look the same as each other too.
  const identical = new Set([ref, ...metrics.filter((m) => (m.vmaf ?? 0) >= EQUAL_VMAF).map((m) => m.fileId)]);
  if (!identical.has(top)) return undefined;
  const sizeOf = (id: number) => ctx.files.get(id)?.size ?? Infinity;
  const smallest = [...identical].reduce((a, b) => (sizeOf(b) < sizeOf(a) ? b : a));
  return smallest !== top && sizeOf(smallest) < sizeOf(top) ? smallest : undefined;
};

/** A cached measurement that has everything this run measures. */
const isComplete = (m: PairMetrics, ctx: CompareContext): boolean => !m.failed && (!ctx.vmaf || m.vmaf !== undefined);

/**
 * The member to measure the others against: the one an earlier scan measured the most
 * members against (higher score breaks a tie), or else the best-scoring one.
 */
const pickReference = (videos: number[], top: number, ctx: CompareContext): number => {
  let ref = top;
  let refHits = 0;
  for (const candidate of videos) {
    let hits = 0;
    for (const id of videos) {
      const m = id === candidate ? undefined : ctx.getCached(candidate, id);
      if (m && isComplete(m, ctx)) hits++;
    }
    if (hits > refHits || (hits === refHits && hits > 0 && ctx.qualityOf(candidate) > ctx.qualityOf(ref))) {
      ref = candidate;
      refHits = hits;
    }
  }
  return ref;
};
