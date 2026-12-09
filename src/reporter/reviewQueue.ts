/**
 * The review queue, kept in the report server's memory.
 *
 * The page used to fetch every undecided group after each decision just to find the next
 * one: slow with thousands of groups, slower with the database on a network share. Instead
 * the server loads the groups once, picks the next ones itself and sends only those.
 *
 * A decision also changes other groups holding the same files (a file kept anywhere is
 * kept; one marked for deletion is hidden elsewhere). `decide` applies that here by the
 * same rule `getGroupsWithMembers` uses, so the queue matches what a reload would give.
 */
import type { Decision, GroupWithMembers } from '../types.js';
import { reclaimableBytes, sortByGain, visibleMembers } from '../review/order.js';

/**
 * Groups left for one strategy, and the bytes freed by keeping only each group's
 * recommended copy. Groups of files sharing only parts have no recommendation and add 0.
 */
export type StrategyCount = { strategy: string; count: number; bytes: number };

export type ReviewPage = {
  /** The next groups to review, in order: the first is shown, the rest can be preloaded. */
  groups: GroupWithMembers[];
  /** Groups left under the current filter. */
  remaining: number;
  /** Groups left per strategy, ignoring the filter, so the filter bar's counts hold still. */
  strategies: StrategyCount[];
};

/** A group still worth showing: two or more visible files, at least one still undecided. */
const reviewable = (g: GroupWithMembers): boolean => {
  const visible = visibleMembers(g);
  return visible.length >= 2 && visible.some((m) => !m.priorDecision);
};

export type ReviewQueue = ReturnType<typeof createReviewQueue>;

/** `load` returns the undecided groups; it runs on first use and after `reset`. */
export const createReviewQueue = (load: () => GroupWithMembers[]) => {
  let groups: GroupWithMembers[] | null = null;
  const current = (): GroupWithMembers[] => (groups ??= load().filter(reviewable));

  /** The next `count` groups among `strategies` (every strategy when null). */
  const next = (strategies: readonly string[] | null, count = 2): ReviewPage => {
    const list = current();
    const counts = new Map<string, StrategyCount>();
    for (const g of list) {
      const c = counts.get(g.strategy) ?? { strategy: g.strategy, count: 0, bytes: 0 };
      c.count++;
      c.bytes += reclaimableBytes(g) ?? 0;
      counts.set(g.strategy, c);
    }
    const shown = strategies ? list.filter((g) => strategies.includes(g.strategy)) : list;
    return {
      groups: sortByGain(shown).slice(0, count),
      remaining: shown.length,
      strategies: [...counts.values()],
    };
  };

  /** Apply a decision already saved to the database. */
  const decide = (groupId: number, decisions: Record<string, Decision>): void => {
    const list = current();
    if (!list.some((g) => g.id === groupId)) {
      // Deciding a group again (or one the queue never held): the rule above can't
      // undo an earlier decision, so rebuild from the database on next use.
      groups = null;
      return;
    }
    const byFile = new Map<number, 'keep' | 'delete'>();
    for (const [id, d] of Object.entries(decisions)) if (d === 'keep' || d === 'delete') byFile.set(Number(id), d);
    for (const g of list) {
      for (const m of g.members) {
        const d = byFile.get(m.fileId);
        // Keep wins over delete, whichever came first.
        if (d && (d === 'keep' || !m.priorDecision)) m.priorDecision = d;
      }
    }
    groups = list.filter((g) => g.id !== groupId && reviewable(g));
  };

  /** Rebuild from the database on next use (after files are deleted). */
  const reset = (): void => { groups = null; };

  return { next, decide, reset };
};
