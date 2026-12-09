/**
 * Review order and recommendations, shared by the report server (which picks the next
 * group) and the review page (which shows it).
 */
import type { GroupWithMembers } from '../types.js';

/** Groups that pair two files sharing part of their content (not whole-file duplicates). */
export const isPartsGroup = (strategy: string): boolean => strategy.startsWith('shared');

type Member = GroupWithMembers['members'][number];

/** Members still to review: files already committed for deletion elsewhere are hidden. */
export const visibleMembers = (group: GroupWithMembers): Member[] =>
  group.members.filter((m) => m.priorDecision !== 'delete');

/**
 * Whether quality scores can be compared. When not every member has resolution data,
 * comparing pixel-based scores is meaningless, so file size is used for everyone instead.
 */
export const comparesByQuality = (group: GroupWithMembers): boolean =>
  visibleMembers(group).every((m) => m.metadata?.width && m.metadata?.height);

/** The best visible member: highest quality score, or the largest file when quality can't be compared. */
export const bestMemberId = (group: GroupWithMembers): number | null => {
  const visible = visibleMembers(group);
  if (visible.length === 0) return null;
  const byQuality = comparesByQuality(group);
  const score = (m: Member) => (byQuality ? m.qualityScore : m.file.size);
  return visible.reduce((best, m) => (score(m) > score(best) ? m : best)).fileId;
};

/**
 * The copy the review recommends keeping: the best member. Null for groups of files that
 * only share parts, where neither file is a copy of the other. In an exact group every copy
 * is the same, so the first is returned.
 */
export const recommendedKeeperId = (group: GroupWithMembers): number | null =>
  isPartsGroup(group.strategy) ? null : bestMemberId(group);

/** Bytes freed by deleting every visible member but the recommended keeper; null without one. */
export const reclaimableBytes = (group: GroupWithMembers): number | null => {
  const keeper = recommendedKeeperId(group);
  if (keeper === null) return null;
  return visibleMembers(group).reduce((sum, m) => sum + (m.fileId === keeper ? 0 : m.file.size), 0);
};

const totalBytes = (group: GroupWithMembers): number =>
  visibleMembers(group).reduce((sum, m) => sum + m.file.size, 0);

/**
 * Review order: the most space freed first. A group without a recommended keeper ranks by
 * its total size instead. Ties go to the more confident match.
 */
export const sortByGain = (groups: readonly GroupWithMembers[]): GroupWithMembers[] => {
  const gain = new Map(groups.map((g) => [g, reclaimableBytes(g) ?? totalBytes(g)]));
  return [...groups].sort((a, b) => gain.get(b)! - gain.get(a)! || b.similarityScore - a.similarityScore);
};
