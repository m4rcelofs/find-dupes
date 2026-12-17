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

// Held so the browser doesn't drop the requests before they finish.
let preloaded: Array<HTMLImageElement | HTMLVideoElement> = [];

/** Start loading the next group's pictures and video headers, so it appears at once. */
export const preloadGroup = (group: GroupWithMembers | undefined): void => {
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
  `/api/media?path=${encodeURIComponent(filePath)}`;
