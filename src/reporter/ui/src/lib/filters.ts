/** `bytes`: space freed by keeping only the recommended copy in each group (0 when unknown). */
export type StrategyOption = { strategy: string; label: string; count: number; bytes: number };

const LABELS: Record<string, string> = {
  exactHash: 'Exact match',
  perceptualImage: 'Similar images',
  perceptualVideo: 'Similar videos',
  audioFingerprint: 'Audio',
  videoSequence: 'Same video (aligned)',
  audioSequence: 'Same audio (aligned)',
  semanticVideo: 'Same scenes (AI)',
  sharedVideoParts: 'Shared video parts',
  sharedAudioParts: 'Shared audio parts',
  sharedSemanticParts: 'Shared scenes (AI)',
  metadata: 'Metadata',
};

/** Fixed display order, so the filter bar does not reshuffle as counts change. */
const ORDER = [
  'exactHash', 'perceptualImage', 'perceptualVideo', 'videoSequence', 'semanticVideo', 'audioFingerprint', 'audioSequence',
  'sharedVideoParts', 'sharedAudioParts', 'sharedSemanticParts', 'metadata',
];

const rank = (strategy: string) => {
  const i = ORDER.indexOf(strategy);
  return i === -1 ? ORDER.length : i;
};

export const strategyLabel = (strategy: string): string => LABELS[strategy] ?? strategy;

/**
 * The filter bar's options: each strategy that has groups left, with its count, in a fixed
 * display order. Counts come from the server over every strategy, so they stay stable while
 * filtering instead of collapsing to zero the moment a box is unchecked.
 */
export const availableStrategies = (counts: readonly { strategy: string; count: number; bytes?: number }[]): StrategyOption[] =>
  counts
    .filter((c) => c.count > 0)
    .sort((a, b) => rank(a.strategy) - rank(b.strategy) || a.strategy.localeCompare(b.strategy))
    .map(({ strategy, count, bytes = 0 }) => ({ strategy, label: strategyLabel(strategy), count, bytes }));

/**
 * Intersects a persisted selection with what the current database actually offers,
 * returned in `available` order so the result is deterministic.
 *
 * Falls back to everything when the saved value is missing, unusable, or would hide every
 * group — a selection saved before a re-scan should not present an empty screen. This
 * applies at load only; unchecking every box during a session is a legitimate state.
 */
export const reconcileSelection = (
  saved: readonly string[] | null | undefined,
  available: readonly string[],
): string[] => {
  const all = [...available];
  if (all.length === 0) return [];
  if (!Array.isArray(saved)) return all;
  const savedSet = new Set(saved);
  const kept = all.filter((s) => savedSet.has(s));
  return kept.length > 0 ? kept : all;
};
