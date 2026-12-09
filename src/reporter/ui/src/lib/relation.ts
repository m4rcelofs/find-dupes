import type { GroupWithMembers } from '../../../../types.js';
import { formatDuration } from './describe.js';
import { visibleMembers } from './order.js';

/** Groups that pair two files sharing part of their content (not whole-file duplicates). */
export const isPartsGroup = (strategy: string): boolean => strategy.startsWith('shared');

const fileName = (path: string) => path.split('/').pop() ?? path;
const span = (startMs: number, endMs: number) => `${formatDuration(startMs / 1000)}–${formatDuration(endMs / 1000)}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** One-line summary of how a group's files relate, or null for plain groups. */
export const describeRelation = (group: GroupWithMembers): string | null => {
  const d = group.details;
  const rel = d?.relation;
  const pathOf = (id: number) => fileName(group.members.find((m) => m.fileId === id)?.file.path ?? `#${id}`);
  const others = d?.alsoIn?.length ?? 0;
  const mirrored = (d?.mirrored ? ' One copy is mirrored.' : '')
    + (others ? ` Also found in ${others} other cop${others === 1 ? 'y' : 'ies'} of the same video.` : '');
  if (!rel) {
    if (!d?.offsets) return d?.mirrored ? 'Same content. One or more copies are mirrored.' : null;
    const shifted = Object.values(d.offsets).some((o) => Math.abs(o) >= 1000);
    return `Same content${shifted ? ', starting at different times (playback is lined up)' : ''}.${mirrored}`;
  }
  const first = rel.segments[0];
  const last = rel.segments[rel.segments.length - 1];
  // The two cards sit side by side, so name the files by where they are on screen; file
  // names are long and hard to tell apart. Names are the fallback when one card is hidden.
  const shown = visibleMembers(group).map((m) => m.fileId);
  const sideOf = (id: number) => (shown.length === 2 ? (['left', 'right'] as const)[shown.indexOf(id)] : undefined);
  const sideA = sideOf(rel.fileA);
  const sideB = sideOf(rel.fileB);
  const bySide = sideA !== undefined && sideB !== undefined;
  if (rel.kind === 'contains') {
    const where = rel.segments.length === 1 ? `at ${span(first.aStart, first.aEnd)}` : `in ${rel.segments.length} parts from ${span(first.aStart, last.aEnd)}`;
    return bySide
      ? `The ${sideB} video is contained in the ${sideA} one ${where} (${pct(rel.coverageB)} of it matches).${mirrored}`
      : `${pathOf(rel.fileB)} is contained in ${pathOf(rel.fileA)} ${where} (${pct(rel.coverageB)} of it matches).${mirrored}`;
  }
  if (rel.kind === 'overlap') {
    const shared = formatDuration(rel.sharedMs / 1000);
    const spanA = span(first.aStart, last.aEnd);
    const spanB = span(first.bStart, last.bEnd);
    if (!bySide) {
      return `${pathOf(rel.fileA)} and ${pathOf(rel.fileB)} share ${shared}: ${spanA} of the first, ${spanB} of the second.${mirrored}`;
    }
    const [leftSpan, rightSpan] = sideA === 'left' ? [spanA, spanB] : [spanB, spanA];
    return `The left and right videos share ${shared}: ${leftSpan} of the left one, ${rightSpan} of the right one.${mirrored}`;
  }
  return `Same content (${pct(Math.min(rel.coverageA, rel.coverageB))} matched).${mirrored}`;
};

/**
 * Matched stretches of one member's own timeline, as [start, end] fractions of its length,
 * for the timeline bar. Empty when unknown.
 */
export const timelineFor = (group: GroupWithMembers, fileId: number): Array<[number, number]> => {
  const rel = group.details?.relation;
  const member = group.members.find((m) => m.fileId === fileId);
  const durationMs = (member?.metadata?.duration ?? 0) * 1000;
  if (!rel || !durationMs) return [];
  const side = fileId === rel.fileA ? 'a' : fileId === rel.fileB ? 'b' : null;
  if (!side) return [];
  return rel.segments.map((s) => {
    const [start, end] = side === 'a' ? [s.aStart, s.aEnd] : [s.bStart, s.bEnd];
    return [Math.max(0, start / durationMs), Math.min(1, end / durationMs)] as [number, number];
  });
};

/** Whether `fileId` is shown mirrored relative to the group's first member. */
export const isMirrored = (group: GroupWithMembers, fileId: number): boolean =>
  group.details?.mirroredFileIds?.includes(fileId) ?? false;

/** Measured quality of `fileId` against the group's reference copy, as a short label. */
export const metricLabel = (group: GroupWithMembers, fileId: number): string | null => {
  const metrics = group.details?.metrics ?? [];
  if (metrics.some((m) => m.referenceFileId === fileId)) return 'quality reference';
  const m = metrics.find((x) => x.fileId === fileId);
  if (!m) return null;
  const parts = [m.vmaf !== undefined ? `VMAF ${Math.round(m.vmaf)}` : null, m.ssim !== undefined ? `SSIM ${m.ssim.toFixed(3)}` : null].filter(Boolean);
  return parts.length ? `${parts.join(' · ')} vs best` : null;
};
