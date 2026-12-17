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
  members: ReadonlyArray<{ fileId: number; metadata?: { duration?: number } }>;
  details?: {
    offsets?: Record<string, number>;
    relation?: {
      fileA: number;
      fileB: number;
      segments: ReadonlyArray<{ aStart: number; aEnd?: number; bStart: number; bEnd?: number }>;
    };
  };
};

/** Each member's offset on the shared timeline, in seconds (0 when unknown). */
export const memberOffsets = (group: OffsetGroup): Map<number, number> =>
  new Map(group.members.map((m) => [m.fileId, (group.details?.offsets?.[String(m.fileId)] ?? 0) / 1000]));

/** Play All starts this far into the shared content, picked at random: past most intros, short of the credits. */
export const START_RANGE: readonly [number, number] = [0.25, 0.75];

/** A fraction of the way through, drawn uniformly from START_RANGE. */
const pickFraction = (random: () => number): number =>
  START_RANGE[0] + random() * (START_RANGE[1] - START_RANGE[0]);

/**
 * Where each member starts when Play All begins, in seconds: a random point in the middle
 * of the content the copies share, so intros don't eat the comparison. The point is one
 * moment on the shared timeline, so every copy starts on the same scene.
 *
 * Partial matches start inside their longest matched segment. Aligned duplicates start
 * between the first moment every copy has content and the last. Without durations (or
 * segment ends) there is no middle to aim for, and they start at the beginning of the
 * shared content.
 */
export const startPositions = (group: OffsetGroup, random: () => number = Math.random): Map<number, number> => {
  const offsets = memberOffsets(group);
  const rel = group.details?.relation;
  if (rel && rel.segments.length) {
    const length = (seg: typeof rel.segments[number]) => (seg.aEnd ?? seg.aStart) - seg.aStart;
    const seg = rel.segments.reduce((best, s) => (length(s) > length(best) ? s : best));
    const f = seg.aEnd !== undefined && seg.bEnd !== undefined ? pickFraction(random) : 0;
    const a = seg.aStart + f * ((seg.aEnd ?? seg.aStart) - seg.aStart);
    const b = seg.bStart + f * ((seg.bEnd ?? seg.bStart) - seg.bStart);
    return new Map(group.members.map((m) => [
      m.fileId,
      m.fileId === rel.fileA ? a / 1000 : m.fileId === rel.fileB ? b / 1000 : 0,
    ]));
  }
  // Time in file = shared time + offset, so a copy has content from -offset to duration - offset.
  const sharedStart = Math.max(0, ...[...offsets.values()].map((o) => -o));
  const ends = group.members.map((m) => (m.metadata?.duration ?? NaN) - (offsets.get(m.fileId) ?? 0));
  const sharedEnd = ends.every(Number.isFinite) && ends.length ? Math.min(...ends) : sharedStart;
  const start = sharedEnd > sharedStart ? sharedStart + pickFraction(random) * (sharedEnd - sharedStart) : sharedStart;
  return new Map([...offsets].map(([id, o]) => [id, start + o]));
};
