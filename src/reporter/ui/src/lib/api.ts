import type { GroupWithMembers, Decision } from '../../../../types.js';
import type { ReviewPage } from '../../../reviewQueue.js';

export type { ReviewPage };

/**
 * The next groups to review, picked by the server. `strategies` null means every strategy;
 * an empty list selects none.
 */
export const fetchReview = async (strategies: readonly string[] | null): Promise<ReviewPage> => {
  const query = strategies === null ? '' : `&strategies=${encodeURIComponent(strategies.join(','))}`;
  const res = await fetch(`/api/review?count=2${query}`);
  if (!res.ok) throw new Error('Failed to fetch groups');
  return res.json() as Promise<ReviewPage>;
};

// Origin media loads from. Empty: this page's own origin.
let mediaBase = '';

/**
 * Asks the server where media is served. Call before anything renders a mediaUrl: the
 * server streams media from its own port, so videos never use up the connections the page
 * needs for its own requests. Falls back to this origin.
 */
export const loadConfig = async (): Promise<void> => {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return;
    const { mediaPort } = await res.json() as { mediaPort: number | null };
    if (mediaPort) mediaBase = `${location.protocol}//${location.hostname}:${mediaPort}`;
  } catch { /* same origin */ }
};

/**
 * Stops a video downloading. Pausing alone keeps its connection open while it buffers, and
 * an element dropped from the page keeps loading until it is garbage collected.
 */
export const releaseVideo = (video: HTMLVideoElement): void => {
  video.pause();
  video.removeAttribute('src');
  video.load();
};

// Held so the browser doesn't drop the requests before they finish.
let preloaded: Array<HTMLImageElement | HTMLVideoElement> = [];

/** Start loading the next group's pictures and video headers, so it appears at once. */
export const preloadGroup = (group: GroupWithMembers | undefined): void => {
  for (const el of preloaded) if (el instanceof HTMLVideoElement) releaseVideo(el);
  preloaded = (group?.members ?? []).flatMap((m) => {
    const src = mediaUrl(m.file.path);
    if (m.file.mimeType.startsWith('image/')) {
      const img = new Image();
      img.src = src;
      return [img];
    }
    if (m.file.mimeType.startsWith('video/')) {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.muted = true;
      video.src = src;
      return [video];
    }
    return [];
  });
};

export const fetchGroups = async (): Promise<GroupWithMembers[]> => {
  const res = await fetch('/api/groups');
  if (!res.ok) throw new Error('Failed to fetch groups');
  return res.json() as Promise<GroupWithMembers[]>;
};

export const saveAction = async (
  groupId: number,
  decisions: Record<string, Decision>,
): Promise<void> => {
  const res = await fetch(`/api/groups/${groupId}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decisions }),
  });
  if (!res.ok) throw new Error('Failed to save action');
};

/** Keep one copy in every undecided exact-match group and mark the rest for deletion. */
export const cleanupExact = async (): Promise<{ groups: number; files: number; bytes: number; missing: number }> => {
  const res = await fetch('/api/review/cleanup-exact', { method: 'POST' });
  if (!res.ok) throw new Error('Failed to clean up exact matches');
  return res.json();
};

export type FileTally = { count: number; bytes: number };

/**
 * Files marked for deletion and their total size (as recorded at scan time), plus what sits
 * in the volume's .find-dupes-trash/ folder (read from disk at startup and after each commit).
 */
export const fetchPendingCount = async (): Promise<FileTally & { trashed: FileTally }> => {
  const res = await fetch('/api/pending-count');
  if (!res.ok) throw new Error('Failed to fetch pending count');
  return res.json();
};

export type CommitResult = {
  dryRun: boolean;
  deleted?: string[];
  wouldDelete?: string[];
  /** Files moved to the on-volume trash dir because their volume has no system trash. */
  fallback?: Array<{ path: string; destination: string }>;
  fallbackDir?: string;
  errors?: Array<{ path: string; error: string }>;
};

export const commitDeletes = async (): Promise<CommitResult> => {
  const res = await fetch('/api/commit', { method: 'POST' });
  if (!res.ok) throw new Error('Failed to commit');
  return res.json();
};

export const mediaUrl = (filePath: string): string =>
  `${mediaBase}/api/media?path=${encodeURIComponent(filePath)}`;
