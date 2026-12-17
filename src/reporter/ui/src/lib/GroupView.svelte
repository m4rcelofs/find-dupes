<script lang="ts">
  import FileCard from './FileCard.svelte';
  import { saveAction, releaseVideo } from './api.js';
  import { playWindow, MAX_CONCURRENT_PLAYBACK, syncTarget, memberOffsets, startPositions } from './playback.js';
  import { describeRelation, timelineFor, isMirrored, metricLabel, isPartsGroup } from './relation.js';
  import { visibleMembers as visibleOf, comparesByQuality, bestMemberId as bestOf } from '../../../../review/order.js';
  import { strategyLabel } from './filters.js';
  import type { GroupWithMembers, Decision } from '../../../../types.js';

  type Props = {
    group: GroupWithMembers;
    onDecided: () => void;
  };

  const { group, onDecided }: Props = $props();

  const isExact = group.strategy === 'exactHash';
  // Two files sharing part of their content: neither is a copy of the other, so nothing is
  // pre-marked for deletion.
  const isParts = isPartsGroup(group.strategy);
  const relationText = describeRelation(group);
  const offsets = memberOffsets(group);
  const starts = startPositions(group);

  // Hide files already committed for deletion in another group — no value reviewing them again.
  const visibleMembers = visibleOf(group);
  const allHaveResolution = comparesByQuality(group);
  const bestMemberId = bestOf(group) ?? 0;

  const bestMember = visibleMembers.find((m) => m.fileId === bestMemberId);

  const getBadgeLabel = (m: typeof visibleMembers[0]): string => {
    if (m.fileId === bestMemberId) return 'Best';
    if (allHaveResolution) return 'Lower res';
    return 'Smaller';
  };

  let decisions = $state<Record<string, Decision>>(
    isExact || isParts
      ? Object.fromEntries(visibleMembers.filter((m) => m.priorDecision === 'keep').map((m) => [String(m.fileId), 'keep' as Decision]))
      : Object.fromEntries(visibleMembers.map((m) => [
          String(m.fileId),
          m.priorDecision === 'keep' ? 'keep' : m.fileId === bestMemberId ? 'keep' : 'delete',
        ] as [string, Decision])),
  );

  const setDecision = (fileId: number, d: Decision) => {
    if (saving) return; // the decision is already on its way to the server
    decisions = { ...decisions, [String(fileId)]: d };
    // Only the user's own Delete click retires a video from the play window. The defaults
    // above pre-mark every copy but the best one, which is a recommendation, not a
    // viewing choice — honouring it would leave one video to compare against nothing.
    explicitlyDeleted = d === 'delete'
      ? (explicitlyDeleted.includes(fileId) ? explicitlyDeleted : [...explicitlyDeleted, fileId])
      : explicitlyDeleted.filter((id) => id !== fileId);
  };

  // --- Synced playback -------------------------------------------------------------------
  // Watch the copies in lockstep instead of starting each one by hand. At most
  // MAX_CONCURRENT_PLAYBACK play at once: two groups here have 190 and 339 members.

  /** Seconds of drift tolerated before a video is re-seeked. Also stops sync feedback loops:
   *  syncing converges once every element is within tolerance, so no flag is needed. */
  const SYNC_TOLERANCE = 0.3;

  let playing = $state(false);
  let explicitlyDeleted = $state<number[]>([]);
  let cardsEl = $state<HTMLElement | null>(null);

  const videoOrder = visibleMembers
    .filter((m) => m.file.mimeType.startsWith('video/'))
    .map((m) => m.fileId);

  const activeWindow = $derived(playing ? playWindow(videoOrder, explicitlyDeleted) : []);

  // Queried on demand rather than kept in a registry: the DOM is the authority and cannot
  // go stale. The elements live as long as this group is mounted.
  const videoElements = (): HTMLVideoElement[] =>
    cardsEl ? [...cardsEl.querySelectorAll<HTMLVideoElement>('video[data-file-id]')] : [];

  const videoId = (el: HTMLVideoElement) => Number(el.dataset.fileId);

  const togglePlayAll = () => { playing = !playing; };

  // Drive the elements from activeWindow: start what should play (at the timestamp its
  // neighbours are already at), pause what should not. Writes only to the DOM, never to
  // tracked state, so it cannot re-trigger itself.
  // Copies may start at different points (a clip inside a film, a re-cut with a longer
  // intro): positions go through each file's offset on the group's shared timeline.
  const targetFor = (el: HTMLVideoElement, leader: HTMLVideoElement | undefined): number =>
    leader
      ? syncTarget(leader.currentTime, offsets.get(videoId(leader)) ?? 0, offsets.get(videoId(el)) ?? 0)
      : starts.get(videoId(el)) ?? 0;

  $effect(() => {
    const active = new Set(activeWindow);
    const els = videoElements();
    const reference = els.find((el) => active.has(videoId(el)) && !el.paused);

    for (const el of els) {
      if (!active.has(videoId(el))) {
        if (!el.paused) el.pause();
        continue;
      }
      if (!el.paused) continue;
      const target = targetFor(el, reference);
      if (Math.abs(el.currentTime - target) > SYNC_TOLERANCE) el.currentTime = target;
      // Rejects on an undecodable file; one bad copy must not stop the others.
      el.play().catch(() => {});
    }
  });

  // Leaving the group: stop its videos downloading, not just playing, so they give their
  // connections and the share's bandwidth to the next group straight away.
  $effect(() => {
    const els = videoElements();
    return () => els.forEach(releaseVideo);
  });

  // Keep the transport in sync with whatever the native controls do.
  $effect(() => {
    const els = videoElements();
    if (els.length === 0) return;

    const onSeeked = (e: Event) => {
      const el = e.currentTarget as HTMLVideoElement;
      if (!activeWindow.includes(videoId(el))) return;
      for (const other of els) {
        if (other === el || !activeWindow.includes(videoId(other))) continue;
        const t = targetFor(other, el);
        if (Math.abs(other.currentTime - t) > SYNC_TOLERANCE) other.currentTime = t;
      }
    };

    const onPause = (e: Event) => {
      const el = e.currentTarget as HTMLVideoElement;
      // Ignore a pause we caused by retiring the video, and the one a clip fires when it
      // reaches its end — neither means the user stopped the set.
      if (el.ended || !activeWindow.includes(videoId(el))) return;
      playing = false;
    };

    for (const el of els) {
      el.addEventListener('seeked', onSeeked);
      el.addEventListener('pause', onPause);
    }
    return () => {
      for (const el of els) {
        el.removeEventListener('seeked', onSeeked);
        el.removeEventListener('pause', onPause);
      }
    };
  });

  const hasDecisions = $derived(Object.keys(decisions).length > 0);

  // One decision per group: this view stays on screen until the next group arrives, so
  // every action is locked from the first click until then. `saving` names the action
  // that was pressed, so its button can say it is working.
  type Action = 'confirm' | 'skip' | 'keep-all' | `keep-${number}`;
  let saving = $state<Action | null>(null);
  const decide = async (action: Action, d: Record<string, Decision>) => {
    if (saving) return;
    saving = action;
    // Stop playback before the group goes: the set started with Play All, and any copy
    // the user started from its own controls.
    playing = false;
    for (const el of videoElements()) if (!el.paused) el.pause();
    try {
      await saveAction(group.id, d);
    } catch (e) {
      saving = null;
      throw e;
    }
    onDecided();
  };

  const onSubmit = () => decide('confirm', decisions);

  const onSkip = () => decide('skip', Object.fromEntries(visibleMembers.map((m) => [String(m.fileId), 'skip' as Decision])));

  const onKeepAll = () => decide('keep-all', Object.fromEntries(visibleMembers.map((m) => [String(m.fileId), 'keep' as Decision])));

  // For exact matches: clicking Keep on one file auto-marks the rest as delete and submits immediately.
  const onKeepExact = (fileId: number) => decide(`keep-${fileId}`, Object.fromEntries(
    visibleMembers.map((m) => [String(m.fileId), (m.fileId === fileId ? 'keep' : 'delete') as Decision]),
  ));

  // Ignore keystrokes aimed at a control (buttons, the filter checkboxes, …) so focusing
  // one cannot decide the group behind it.
  const isControlTarget = (target: EventTarget | null) =>
    target instanceof HTMLElement
    && target.closest('button, input, select, textarea, video, audio, [contenteditable="true"]') !== null;

  // With exactly two cards side by side, ← and → press the left and right card's Keep.
  const keepFor = (fileId: number) => (isExact ? () => onKeepExact(fileId) : () => setDecision(fileId, 'keep'));
  const sideKeys = visibleMembers.length === 2 ? ['←', '→'] : [];

  // Keyboard shortcuts: Enter = confirm, k = keep all, s = skip, ←/→ = keep left/right.
  // Focused videos are skipped by isControlTarget, so their arrow keys still seek.
  $effect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return; // ⌘S must save the page, not skip
      if (isControlTarget(e.target)) return;
      if (e.key === 'Enter' && hasDecisions) onSubmit();
      if (e.key === 'k') onKeepAll();
      if (e.key === 's') onSkip();
      if (e.key === 'p' && videoOrder.length >= 2) togglePlayAll();
      if (sideKeys.length && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault(); // don't also scroll the page sideways
        keepFor(visibleMembers[e.key === 'ArrowLeft' ? 0 : 1].fileId)();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });
</script>

<div class="group">
  <div class="group-meta">
    <span class="strategy" title={group.strategy}>{strategyLabel(group.strategy)}</span>
    <span class="score">{group.similarityScore.toFixed(0)}% similar</span>
    {#if videoOrder.length >= 2}
      <button
        class="play-all"
        onclick={togglePlayAll}
        title={`Plays up to ${MAX_CONCURRENT_PLAYBACK} copies at once, in step. Marking one for deletion hands its slot to the next copy.`}
      >
        {playing ? 'Pause All (p)' : 'Play All (p)'}
      </button>
    {/if}
  </div>

  {#if relationText}
    <p class="relation">{relationText}</p>
  {/if}

  <div class="cards" bind:this={cardsEl}>
    {#each visibleMembers as member, i (member.fileId)}
      <FileCard
        {member}
        strategy={group.strategy}
        decision={decisions[String(member.fileId)] ?? 'none'}
        isBest={!isExact && !isParts && member.fileId === bestMemberId}
        badgeLabel={isExact || isParts ? '' : getBadgeLabel(member)}
        onKeep={keepFor(member.fileId)}
        keepKey={sideKeys[i]}
        onDelete={() => setDecision(member.fileId, 'delete')}
        disabled={saving !== null}
        keepSaving={saving === `keep-${member.fileId}`}
        segments={timelineFor(group, member.fileId)}
        mirrored={isMirrored(group, member.fileId)}
        metric={metricLabel(group, member.fileId)}
      />
    {/each}
  </div>

  <div class="group-actions">
    <button class="skip" disabled={saving !== null} onclick={onSkip}>
      {#if saving === 'skip'}<span class="spinner"></span> Skipping…{:else}Skip (s){/if}
    </button>
    <button class="keep-all" disabled={saving !== null} onclick={onKeepAll}>
      {#if saving === 'keep-all'}<span class="spinner"></span> Saving…{:else}Keep All (k){/if}
    </button>
    <!-- Exact groups too: Keep there saves at once, but a Delete click needs confirming. -->
    <button class="confirm" disabled={!hasDecisions || saving !== null} onclick={onSubmit}>
      {#if saving === 'confirm'}<span class="spinner"></span> Saving…{:else}Confirm (Enter){/if}
    </button>
  </div>
</div>

<style>
  .group { margin-bottom: 2rem; }
  .group-meta { display: flex; gap: 1rem; margin-bottom: 0.75rem; font-size: 0.85rem; opacity: 0.7; }
  .strategy { font-weight: 600; }
  .relation { margin: -0.25rem 0 0.75rem; font-size: 0.9rem; opacity: 0.85; }
  .play-all { margin-left: auto; padding: 0.2rem 0.6rem; background: transparent; border: 1px solid #555; color: #ccc; border-radius: 4px; font-size: 0.8rem; cursor: pointer; }
  .cards { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
  .group-actions { display: flex; justify-content: flex-end; gap: 0.75rem; margin-top: 1rem; }
  .skip { padding: 0.5rem 1.25rem; background: transparent; border: 1px solid #555; color: #aaa; border-radius: 4px; cursor: pointer; }
  .keep-all { padding: 0.5rem 1.25rem; background: transparent; border: 1px solid #2a6; color: #2a6; border-radius: 4px; cursor: pointer; }
  .confirm { padding: 0.5rem 1.25rem; background: #2469e1; color: white; border: none; border-radius: 4px; cursor: pointer; }
  .group-actions button { display: inline-flex; align-items: center; gap: 0.4rem; }
  .group-actions button:disabled { opacity: 0.4; cursor: not-allowed; }
  .spinner { width: 0.8em; height: 0.8em; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
