import { describe, it, expect } from 'vitest';
import { availableStrategies, reconcileSelection, strategyLabel } from './filters.js';

/** Group counts per strategy, as the server sends them. */
const counts = (...strategies: string[]) => {
  const m = new Map<string, number>();
  for (const s of strategies) m.set(s, (m.get(s) ?? 0) + 1);
  return [...m].map(([strategy, count]) => ({ strategy, count }));
};

describe('strategyLabel', () => {
  it('maps the known strategies to readable names', () => {
    expect(strategyLabel('exactHash')).toBe('Exact match');
    expect(strategyLabel('perceptualImage')).toBe('Similar images');
    expect(strategyLabel('perceptualVideo')).toBe('Similar videos');
    expect(strategyLabel('audioFingerprint')).toBe('Audio');
    expect(strategyLabel('metadata')).toBe('Metadata');
  });

  it('passes an unknown strategy through unchanged', () => {
    expect(strategyLabel('somethingNew')).toBe('somethingNew');
    expect(strategyLabel('')).toBe('');
  });
});

describe('availableStrategies', () => {
  it('returns nothing for no groups', () => {
    expect(availableStrategies([])).toEqual([]);
  });

  it('counts groups per strategy', () => {
    const groups = counts('exactHash', 'exactHash', 'audioFingerprint');
    expect(availableStrategies(groups)).toEqual([
      { strategy: 'exactHash', label: 'Exact match', count: 2, bytes: 0 },
      { strategy: 'audioFingerprint', label: 'Audio', count: 1, bytes: 0 },
    ]);
  });

  it('uses a fixed display order regardless of input order', () => {
    const groups = counts('metadata', 'audioFingerprint', 'exactHash');
    expect(availableStrategies(groups).map((s) => s.strategy)).toEqual([
      'exactHash', 'audioFingerprint', 'metadata',
    ]);
  });

  it('omits strategies with no groups', () => {
    expect(availableStrategies([{ strategy: 'exactHash', count: 1 }, { strategy: 'metadata', count: 0 }]).map((s) => s.strategy)).toEqual(['exactHash']);
  });

  it('sorts unknown strategies after the known ones, alphabetically', () => {
    const groups = counts('zebra', 'aardvark', 'metadata');
    expect(availableStrategies(groups).map((s) => s.strategy)).toEqual(['metadata', 'aardvark', 'zebra']);
    expect(availableStrategies(groups)[1].label).toBe('aardvark');
  });

  it('does not mutate its input', () => {
    const groups = counts('metadata', 'exactHash');
    availableStrategies(groups);
    expect(groups.map((g) => g.strategy)).toEqual(['metadata', 'exactHash']);
  });
});

describe('reconcileSelection', () => {
  const available = ['exactHash', 'audioFingerprint'];

  it('selects everything when nothing was saved', () => {
    expect(reconcileSelection(null, available)).toEqual(available);
    expect(reconcileSelection(undefined, available)).toEqual(available);
  });

  it('selects everything when the saved selection is empty', () => {
    expect(reconcileSelection([], available)).toEqual(available);
  });

  it('selects everything when the saved value is not an array', () => {
    expect(reconcileSelection('exactHash' as unknown as string[], available)).toEqual(available);
  });

  it('selects everything when the saved selection would hide all groups', () => {
    // e.g. a re-scan with different strategies than the last session.
    expect(reconcileSelection(['metadata'], available)).toEqual(available);
  });

  it('keeps a saved subset', () => {
    expect(reconcileSelection(['audioFingerprint'], available)).toEqual(['audioFingerprint']);
  });

  it('returns the intersection in available order, not saved order', () => {
    expect(reconcileSelection(['audioFingerprint', 'exactHash'], available)).toEqual(available);
  });

  it('drops saved strategies that no longer exist', () => {
    expect(reconcileSelection(['exactHash', 'metadata'], available)).toEqual(['exactHash']);
  });

  it('dedupes a saved selection', () => {
    expect(reconcileSelection(['exactHash', 'exactHash'], available)).toEqual(['exactHash']);
  });

  it('returns nothing when no strategy is available at all', () => {
    expect(reconcileSelection(['exactHash'], [])).toEqual([]);
  });
});
