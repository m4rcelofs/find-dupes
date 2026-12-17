<script lang="ts">
  import { onMount } from 'svelte';
  import { fetchReview, loadConfig, preloadGroup, cleanupExact, commitDeletes, fetchPendingCount, type CommitResult, type ReviewPage } from './lib/api.js';
  import { formatCommitProgress } from './lib/progress.js';
  import { availableStrategies, reconcileSelection } from './lib/filters.js';
  import { formatBytes } from '../../../cli/format.js';
  import GroupView from './lib/GroupView.svelte';

  let page = $state<ReviewPage | null>(null);
  let status = $state('');
  let pendingCount = $state(0);
  let pendingBytes = $state(0);
  let trashed = $state({ count: 0, bytes: 0 });
  // True on first paint: without it the empty-list branch renders "No duplicate groups
  // found." while the server loads the groups (seconds, on a network volume).
  let loading = $state(true);
  // Tells "all reviewed" apart from "none found" — both leave the list empty.
  let decidedAny = $state(false);
  let committing = $state(false);
  // Pending count snapshotted when Commit was clicked, so progress has a denominator.
  let commitTotal = $state(0);
  let selectedStrategies = $state<string[]>([]);

  const refreshPendingCount = async () => {
    try { ({ count: pendingCount, bytes: pendingBytes, trashed } = await fetchPendingCount()); } catch { /* ignore */ }
  };

  const STORAGE_KEY = 'find-dupes.strategyFilter';

  // Read and write need separate guards: Safari private mode throws on setItem but not
  // getItem, and a sandboxed frame throws on the property access itself.
  const readSavedStrategies = (): string[] | null => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.every((s) => typeof s === 'string') ? parsed : null;
    } catch { return null; }
  };

  const writeSavedStrategies = (list: string[]) => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch { /* not persisted */ }
  };

  const toggleStrategy = (strategy: string) => {
    const next = selectedStrategies.includes(strategy)
      ? selectedStrategies.filter((s) => s !== strategy)
      : [...selectedStrategies, strategy];
    selectedStrategies = next;
    writeSavedStrategies(next);
    refresh().catch((e) => { status = `Failed to load groups: ${e}`; });
  };

  // The server picks the next groups (most space freed first, within the filter) and
  // updates its list as decisions come in, so a decision costs one small request instead
  // of reloading every group. Each refresh supersedes earlier ones: after a quick run of
  // filter clicks, an older, slower answer must not overwrite a newer one.
  let latest = 0;
  const show = (next: ReviewPage) => {
    page = next;
    preloadGroup(next.groups[1]);
  };
  const refresh = async (): Promise<void> => {
    const ticket = ++latest;
    const next = await fetchReview(selectedStrategies);
    if (ticket === latest) show(next);
  };

  onMount(async () => {
    try {
      await loadConfig(); // before the first card renders a media URL
      const first = await fetchReview(null);
      const all = availableStrategies(first.strategies).map((s) => s.strategy);
      // Set before the page so an empty saved selection never renders "no groups match".
      selectedStrategies = reconcileSelection(readSavedStrategies(), all);
      if (selectedStrategies.length === all.length) show(first);
      else await refresh();
    } catch (e) {
      status = `Failed to load groups: ${e}`;
    } finally {
      loading = false;
    }
    await refreshPendingCount();
  });

  // Counts cover every strategy, so they stay put when a box is unchecked.
  const strategies = $derived(availableStrategies(page?.strategies ?? []));
  const totalLeft = $derived(strategies.reduce((n, s) => n + s.count, 0));
  const currentGroup = $derived(page?.groups[0]);
  const remaining = $derived(page?.remaining ?? 0);
  const commitProgress = $derived(formatCommitProgress({ total: commitTotal, pending: pendingCount }));

  const onDecided = async () => {
    decidedAny = true; // the decision is already saved server-side, however the refresh goes
    try {
      await refresh();
    } catch (e) {
      status = `Failed to load the next group: ${e}`;
    }
    refreshPendingCount();
  };

  /** Polls the pending count once a second; returns a stop function. */
  const startPendingPoll = () => {
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return; // a slow poll must not queue up behind itself
      inFlight = true;
      try { ({ count: pendingCount, bytes: pendingBytes, trashed } = await fetchPendingCount()); }
      catch { /* transient — keep the last known count */ }
      finally { inFlight = false; }
    }, 1000);
    return () => clearInterval(timer);
  };

  // Bulk cleanup is offered for exact matches alone: their copies are byte-for-byte the same,
  // so which one stays doesn't matter. Similar-looking matches always need a look.
  const exactOption = $derived(strategies.find((s) => s.strategy === 'exactHash'));
  const showCleanup = $derived(selectedStrategies.length === 1 && selectedStrategies[0] === 'exactHash' && exactOption !== undefined);
  let cleaning = $state(false);

  const onCleanup = async () => {
    if (cleaning || !exactOption) return;
    const ok = confirm(
      `Keep one copy in each of the ${exactOption.count.toLocaleString('en-US')} exact-match groups and mark `
      + `the other copies for deletion (${formatBytes(exactOption.bytes)})?\n\n`
      + 'Only byte-for-byte identical files are affected. Copies you kept elsewhere stay. '
      + 'Nothing is deleted until you click Commit Deletes.',
    );
    if (!ok) return;
    cleaning = true;
    try {
      const r = await cleanupExact();
      decidedAny = true;
      status = `Marked ${r.files.toLocaleString('en-US')} copies (${formatBytes(r.bytes)}) for deletion in `
        + `${r.groups.toLocaleString('en-US')} exact-match groups. Commit Deletes moves them to the trash.`
        + (r.missing ? ` Skipped ${r.missing.toLocaleString('en-US')} group(s) with no copy left on disk (moved or deleted since the scan).` : '');
      await refresh();
    } catch (e) {
      status = `Cleanup failed: ${e}`;
    } finally {
      cleaning = false;
    }
    await refreshPendingCount();
  };

  const onCommit = async () => {
    if (committing) return; // the disabled attribute alone races a double click
    commitTotal = pendingCount;
    committing = true;
    status = '';
    // The commit marks each file deleted as it goes, so the pending count drops in real
    // time and doubles as a progress signal.
    const stopPolling = startPendingPoll();

    let result: CommitResult | undefined;
    try {
      result = await commitDeletes();
    } catch (e) {
      status = `Commit failed: ${e}`;
    } finally {
      // Scoped to the commit itself, not the regroup below: otherwise the progress line
      // would hide the summary for the several seconds the regroup takes.
      stopPolling();
      committing = false;
    }

    if (!result) {
      await refreshPendingCount();
      return;
    }

    if (result.dryRun) {
      status = `Dry run — would delete: ${result.wouldDelete?.join(', ')}`;
    } else {
      const fallbackCount = result.fallback?.length ?? 0;
      const parts = [`Moved ${result.deleted?.length ?? 0} file(s) to trash.`];
      if (fallbackCount > 0) {
        // Network volumes have no system trash, so those files went to a dir on the volume.
        parts.push(`${fallbackCount} went to ${result.fallbackDir}/ (volume has no trash).`);
      }
      // Errors used to be dropped silently, which made a total failure look like a no-op.
      for (const err of result.errors ?? []) parts.push(`Failed: ${err.path} — ${err.error}`);
      status = parts.join(' ');

      loading = true;
      try { await refresh(); }
      catch (e) { status = `${status} Failed to reload groups: ${e}`; }
      finally { loading = false; }
    }
    await refreshPendingCount();
  };
</script>

<div class="app">
  <header>
    <h1>find-dupes</h1>
    <span>{remaining} group(s) remaining; {trashed.count.toLocaleString('en-US')} file(s) ({formatBytes(trashed.bytes)}) in trash</span>
    {#if showCleanup}
      <button
        class="cleanup"
        onclick={onCleanup}
        disabled={cleaning || committing}
        title="Keeps one copy of each exact match and marks the other copies for deletion. Exact matches only."
      >
        {cleaning ? 'Cleaning up…' : 'Cleanup'}
      </button>
    {/if}
    <button
      onclick={onCommit}
      disabled={committing || pendingCount === 0}
      title="Commits every file marked for deletion, including groups hidden by the current filter."
    >
      {#if committing}
        Moving…
      {:else}
        Commit Deletes{pendingCount > 0 ? ` (${pendingCount.toLocaleString('en-US')} · ${formatBytes(pendingBytes)})` : ''}
      {/if}
    </button>
  </header>

  {#if strategies.length > 1}
    <div class="filters">
      {#each strategies as option (option.strategy)}
        <label
          class="filter"
          class:on={selectedStrategies.includes(option.strategy)}
          title={option.bytes ? 'Groups left, and the space freed by keeping only the recommended copy in each' : 'Groups left'}
        >
          <input
            type="checkbox"
            checked={selectedStrategies.includes(option.strategy)}
            onchange={() => toggleStrategy(option.strategy)}
          />
          {option.label} ({option.count.toLocaleString('en-US')}{option.bytes ? ` · ${formatBytes(option.bytes)}` : ''})
        </label>
      {/each}
    </div>
  {/if}

  {#if committing || status}
    <div class="status">{committing ? commitProgress : status}</div>
  {/if}

  {#if loading}
    <p class="loading"><span class="spinner"></span> Loading duplicate groups…</p>
  {:else if currentGroup}
    {#key currentGroup.id}
      <GroupView group={currentGroup} onDecided={onDecided} />
    {/key}
  {:else if totalLeft === 0}
    <p class="empty">{decidedAny ? 'All groups reviewed.' : 'No duplicate groups found.'}</p>
  {:else}
    <p class="empty">No groups match the current filter.</p>
  {/if}
</div>

<style>
  .app { max-width: 1400px; margin: 0 auto; padding: 1rem; }
  header { display: flex; align-items: center; gap: 1rem; margin-bottom: 1.5rem; }
  h1 { font-size: 1.5rem; }
  button { margin-left: auto; padding: 0.5rem 1rem; background: #e53; color: white; border: none; border-radius: 4px; cursor: pointer; }
  button:disabled { opacity: 0.4; cursor: not-allowed; }
  .cleanup { background: transparent; border: 1px solid #e53; color: #e53; }
  .cleanup + button { margin-left: 0; }
  .status { padding: 0.75rem; background: #1a1a1a; border-radius: 4px; margin-bottom: 1rem; }
  .empty { text-align: center; opacity: 0.5; margin-top: 4rem; }
  .filters { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1rem; }
  .filter { display: flex; align-items: center; gap: 0.4rem; padding: 0.3rem 0.6rem; background: transparent; border: 1px solid #444; border-radius: 4px; color: #ccc; font-size: 0.85rem; cursor: pointer; }
  .filter.on { border-color: #2a6; color: #e0e0e0; }
  .filter input { accent-color: #2a6; cursor: pointer; }
  .loading { display: flex; align-items: center; justify-content: center; gap: 0.6rem; margin-top: 4rem; color: #888; }
  /* Svelte hashes keyframe names per component, so these must stay in this file. */
  .spinner { width: 16px; height: 16px; border: 2px solid #333; border-top-color: #88aaff; border-radius: 50%; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
