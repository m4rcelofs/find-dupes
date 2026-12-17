<script lang="ts">
  import { mediaUrl } from './api.js';
  import { formatDuration, videoChips, infoRows } from './describe.js';
  import type { MemberWithFile } from '../../../../types.js';

  type Props = {
    member: MemberWithFile;
    decision: 'keep' | 'delete' | 'none';
    onKeep: () => void;
    /** Key that presses Keep, shown on the button (e.g. '←'). */
    keepKey?: string;
    onDelete: () => void;
    isBest: boolean;
    badgeLabel: string;
    strategy: string;
    /** Matched stretches of this file, as [start, end] fractions of its length. */
    segments?: Array<[number, number]>;
    /** This copy is a mirror image of the group's first member. */
    mirrored?: boolean;
    /** Measured quality against the group's best copy. */
    metric?: string | null;
    /** The group's decision is being saved: Keep and Delete are locked. */
    disabled?: boolean;
    /** This card's Keep is the action being saved (exact groups save on Keep). */
    keepSaving?: boolean;
  };

  const { member, decision, onKeep, keepKey, onDelete, isBest, badgeLabel, strategy, segments = [], mirrored = false, metric = null, disabled = false, keepSaving = false }: Props = $props();

  const hashLabel: Record<string, string> = {
    exactHash: 'SHA-256',
    audioFingerprint: 'Chromaprint',
    perceptualVideo: 'Video pHash',
    perceptualImage: 'pHash',
    videoSequence: 'Keyframe pHashes',
    audioSequence: 'Chromaprint (full)',
    semanticVideo: 'CLIP SimHashes',
  };

  const formatSize = (bytes: number) =>
    bytes > 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${(bytes / 1000).toFixed(0)} KB`;

  const chips = $derived(videoChips(member.metadata));
  const details = $derived(infoRows(member.metadata));

  const isVideo = $derived(member.file.mimeType.startsWith('video/'));
  const src = $derived(mediaUrl(member.file.path));
  const pathParts = $derived(member.file.path.split('/').filter(Boolean));
  const shortPath = $derived(pathParts.slice(-3).join('/'));

  const truncate = (s: string, n = 64) => s.length > n ? s.slice(0, n) + '…' : s;
  const displayFingerprint = $derived(member.fingerprint ? truncate(member.fingerprint) : null);

  let infoOpen = $state(false);
  let infoWrapEl = $state<HTMLElement | null>(null);

  const toggleInfo = (e: MouseEvent) => { e.stopPropagation(); infoOpen = !infoOpen; };

  $effect(() => {
    if (!infoOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (infoWrapEl && !infoWrapEl.contains(e.target as Node)) infoOpen = false;
    };
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') infoOpen = false; };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('click', onDocClick); document.removeEventListener('keydown', onEsc); };
  });
</script>

<div class="card" class:keep={decision === 'keep'} class:delete={decision === 'delete'}>
  <div class="preview">
    {#if isVideo}
      <video {src} data-file-id={member.fileId} muted playsinline controls preload="metadata">
        <img {src} alt="thumbnail fallback" />
      </video>
    {:else}
      <img {src} alt={member.file.path} loading="lazy" />
    {/if}
  </div>

  <div class="details">
    <div class="details-header">
      {#if member.priorDecision === 'keep'}
        <span class="badge prior">Previously kept</span>
      {:else if badgeLabel}
        <span class="badge" class:best={isBest}>{badgeLabel}</span>
      {/if}
      {#if mirrored}
        <span class="badge mirrored" title="This copy is flipped left-to-right">Mirrored</span>
      {/if}
      <span class="info-wrap" bind:this={infoWrapEl}>
        <button class="info-icon" onclick={toggleInfo} aria-label="File info" aria-expanded={infoOpen}>ℹ</button>
        <div class="info-popup" class:open={infoOpen}>
          <div class="info-row"><span>Path</span><span>{member.file.path}</span></div>
          <div class="info-row"><span>Type</span><span>{member.file.mimeType}</span></div>
          {#if member.metadata?.width && member.metadata?.height}
            <div class="info-row"><span>Dimensions</span><span>{member.metadata.width}×{member.metadata.height}</span></div>
          {/if}
          {#each details as [label, value] (label)}
            <div class="info-row"><span>{label}</span><span>{value}</span></div>
          {/each}
          <div class="info-row"><span>Size</span><span>{formatSize(member.file.size)}</span></div>
          <div class="info-row"><span>Quality score</span><span>{member.qualityScore.toFixed(0)}</span></div>
          {#if displayFingerprint}
            <div class="info-row"><span>{hashLabel[strategy] ?? 'Hash'}</span><span class="mono" title={member.fingerprint}>{displayFingerprint}</span></div>
          {/if}
        </div>
      </span>
    </div>
    <a href={src} target="_blank" title={member.file.path} class="path">{shortPath}</a>
    <ul>
      <li>{formatSize(member.file.size)}</li>
      {#if member.metadata?.width && member.metadata?.height}
        <li>{member.metadata.width}×{member.metadata.height}</li>
      {/if}
      {#if member.metadata?.bitrate}
        <li>{Math.round(member.metadata.bitrate / 1000)} kbps</li>
      {/if}
      {#if member.metadata?.duration}
        <li>{formatDuration(member.metadata.duration)}</li>
      {/if}
    </ul>
    {#if segments.length}
      <div class="timeline" title="Matched stretches of this file">
        {#each segments as [start, end], i (i)}
          <span style="left: {start * 100}%; width: {Math.max(0.5, (end - start) * 100)}%"></span>
        {/each}
      </div>
    {/if}
    {#if metric}
      <div class="metric">{metric}</div>
    {/if}
    {#if chips.length}
      <ul class="chips">
        {#each chips as chip (chip)}<li>{chip}</li>{/each}
      </ul>
    {/if}
  </div>

  <div class="actions">
    <button class="keep-btn" class:active={decision === 'keep'} {disabled} onclick={onKeep}>
      {keepSaving ? 'Saving…' : `Keep${keepKey ? ` (${keepKey})` : ''}`}
    </button>
    <button class="del-btn" class:active={decision === 'delete'} {disabled} onclick={onDelete}>Delete</button>
  </div>
</div>

<style>
  .card { border: 2px solid #333; border-radius: 8px; transition: border-color 0.15s; }
  .card.keep { border-color: #2a2; }
  .card.delete { border-color: #e53; opacity: 0.6; }
  .preview { background: #111; aspect-ratio: 4/3; overflow: hidden; border-radius: 6px 6px 0 0; display: flex; align-items: center; justify-content: center; }
  .preview img, .preview video { max-width: 100%; max-height: 100%; object-fit: contain; }
  .details { padding: 0.75rem; font-size: 0.8rem; }
  .details-header { display: flex; align-items: center; gap: 0.4rem; margin-bottom: 0.2rem; }
  .badge { font-size: 0.7rem; padding: 2px 6px; border-radius: 4px; background: #333; }
  .badge.best { background: #2a6; }
  .badge.prior { background: #55a; }
  .info-wrap { position: relative; margin-left: auto; }
  .info-icon { font-size: 0.7rem; color: #666; cursor: pointer; user-select: none; background: none; border: none; padding: 0; line-height: 1; }
  .info-popup {
    display: none;
    position: absolute;
    right: 0;
    top: 1.4rem;
    background: #1a1a1a;
    border: 1px solid #444;
    border-radius: 6px;
    padding: 0.6rem 0.75rem;
    min-width: 260px;
    max-width: 360px;
    z-index: 10;
    font-size: 0.72rem;
    box-shadow: 0 4px 12px rgba(0,0,0,0.5);
  }
  .info-popup.open { display: block; }
  .info-row { display: flex; justify-content: space-between; gap: 1rem; padding: 0.2rem 0; border-bottom: 1px solid #2a2a2a; }
  .info-row:last-child { border-bottom: none; }
  .info-row span:first-child { color: #888; white-space: nowrap; }
  .info-row span:last-child { text-align: right; word-break: break-all; }
  .mono { font-family: monospace; }
  .path { display: block; margin: 0.4rem 0; color: #88aaff; text-decoration: none; word-break: break-all; }
  ul { list-style: none; display: flex; flex-wrap: wrap; gap: 0.4rem; opacity: 0.7; }
  ul.chips { margin-top: 0.3rem; opacity: 0.85; font-size: 0.8em; }
  .timeline { position: relative; height: 6px; margin-top: 0.4rem; background: #333; border-radius: 3px; overflow: hidden; }
  .timeline span { position: absolute; top: 0; bottom: 0; background: #2a6; }
  .metric { margin-top: 0.3rem; font-size: 0.8em; opacity: 0.85; }
  .badge.mirrored { background: #6a3fa0; color: #fff; margin-left: 0.3rem; }
  ul.chips li { border: 1px solid #444; border-radius: 3px; padding: 0 0.3rem; }
  .actions { display: flex; gap: 0.5rem; padding: 0.5rem 0.75rem; border-top: 1px solid #222; }
  .keep-btn, .del-btn { flex: 1; padding: 0.4rem; border: 1px solid #444; background: transparent; color: #ccc; border-radius: 4px; cursor: pointer; }
  .keep-btn.active { background: #2a6; border-color: #2a6; color: white; }
  .del-btn.active { background: #e53; border-color: #e53; color: white; }
  .keep-btn:disabled, .del-btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
