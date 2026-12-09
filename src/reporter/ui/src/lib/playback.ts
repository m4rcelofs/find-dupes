/** How many videos may play at once. More than a handful stalls the tab on a network share. */
export const MAX_CONCURRENT_PLAYBACK = 3;

/**
 * Picks which of a group's videos should be playing.
 *
 * Takes the first `max` file ids in display order that the user has not explicitly clicked
 * Delete on. "Explicitly" matters: a non-exact group opens with every copy except the best
 * one pre-marked for deletion, and those defaults are not a viewing choice — honouring them
 * would leave a single video to compare against nothing.
 */
export const playWindow = (
  orderedVideoFileIds: readonly number[],
  explicitlyDeleted: readonly number[],
  max = MAX_CONCURRENT_PLAYBACK,
): number[] => {
  const deleted = new Set(explicitlyDeleted);
  const window: number[] = [];
  for (const fileId of orderedVideoFileIds) {
    if (window.length >= max) break;
    if (deleted.has(fileId) || window.includes(fileId)) continue;
    window.push(fileId);
  }
  return window;
};

/**
 * Where a member should be when the leader is at `leaderTime`, given each file's offset on
 * the group's shared timeline (time in file = shared time + offset). Seconds.
 */
export const syncTarget = (leaderTime: number, leaderOffset: number, memberOffset: number): number =>
  Math.max(0, leaderTime - leaderOffset + memberOffset);

type OffsetGroup = {
  members: ReadonlyArray<{ fileId: number }>;
  details?: {
    offsets?: Record<string, number>;
    relation?: { fileA: number; fileB: number; segments: ReadonlyArray<{ aStart: number; bStart: number }> };
  };
};

/** Each member's offset on the shared timeline, in seconds (0 when unknown). */
export const memberOffsets = (group: OffsetGroup): Map<number, number> =>
  new Map(group.members.map((m) => [m.fileId, (group.details?.offsets?.[String(m.fileId)] ?? 0) / 1000]));

/**
 * Where each member starts when Play All begins: at the first matched segment for partial
 * matches, or at the earliest moment every copy has content for aligned duplicates.
 */
export const startPositions = (group: OffsetGroup): Map<number, number> => {
  const offsets = memberOffsets(group);
  const rel = group.details?.relation;
  if (rel && rel.segments.length) {
    const first = rel.segments[0];
    return new Map(group.members.map((m) => [
      m.fileId,
      m.fileId === rel.fileA ? first.aStart / 1000 : m.fileId === rel.fileB ? first.bStart / 1000 : 0,
    ]));
  }
  const shared = Math.max(0, ...[...offsets.values()].map((o) => -o));
  return new Map([...offsets].map(([id, o]) => [id, shared + o]));
};
