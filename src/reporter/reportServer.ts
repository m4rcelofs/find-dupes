import express, { type Express } from 'express';
import { safeTrash, FALLBACK_TRASH_DIR, fallbackTrashSummary } from './safeTrash.js';
import { existsSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CacheStore } from '../cache/cacheStore.js';
import type { Decision } from '../types.js';
import { createReviewQueue } from './reviewQueue.js';

const UI_DIST = join(dirname(fileURLToPath(import.meta.url)), 'ui/dist');

type ReportServerOptions = {
  store: CacheStore;
  dryRun: boolean;
  /** Move files to `.find-dupes-trash/` on their own volume when it has no system trash. */
  trashFallback?: boolean;
  /** Override the system trash call. Test seam. */
  trashImpl?: (path: string) => Promise<unknown>;
  /** The scan root: its volume's `.find-dupes-trash/` is what the header counts as in the trash. */
  trashRoot?: string;
  /** Port of the media server (createMediaServer) the page should load pictures and videos from. */
  mediaPort?: number;
};

/**
 * Serves a file for `<img>`/`<video>` preview. Only paths known to the database (arbitrary
 * paths return 404; non-absolute paths return 400).
 */
const serveMedia = (store: CacheStore): express.RequestHandler => (req, res) => {
  const filePath = req.query.path as string;
  if (!filePath || !isAbsolute(filePath)) {
    res.status(400).send('Absolute path required');
    return;
  }
  const file = store.getFileByPath(filePath);
  if (!file) {
    res.status(404).send('Not found');
    return;
  }
  // A file moved or deleted since the scan is an ordinary 404, not a server error with a
  // stack trace in the log.
  res.sendFile(filePath, (err) => {
    if (!err || res.headersSent) return;
    const code = (err as NodeJS.ErrnoException).code;
    res.status(code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500).send(code === 'ENOENT' ? 'File not found on disk' : 'Could not read file');
  });
};

/**
 * A server with only `GET /api/media`, listening on its own port. Browsers open at most six
 * connections to one host:port, and every playing or preloading video holds one while it
 * streams from a slow share; on the UI's port those would queue the page's own requests
 * (saving a decision, loading the next group) behind them.
 */
export const createMediaServer = ({ store }: { store: CacheStore }): Express => {
  const app = express();
  app.get('/api/media', serveMedia(store));
  return app;
};

/**
 * Creates the Express report server.
 *
 * Routes:
 * - `GET  /api/review?strategies=a,b&count=2` — the next groups to review, most space freed
 *   first, with groups left in total and per strategy. Omit `strategies` for all of them;
 *   an empty value selects none. This is what the review page uses.
 * - `POST /api/review/cleanup-exact` — in every undecided exact-match group, keep one copy
 *   and mark the rest for deletion. Never touches other match types. Returns
 *   `{ groups, files, bytes, missing }`: groups with no copy left on disk are skipped and
 *   counted in `missing`. Files are only marked; Commit moves them to the trash.
 * - `GET  /api/groups`         — undecided groups with members, ordered by quality score DESC.
 * - `GET  /api/groups/all`     — all groups including already-decided ones.
 * - `POST /api/groups/:id/action` — save `{ decisions: Record<string, Decision> }` for a group.
 *   Overwrites any previous decision. Returns 400 for invalid group ID or missing body.
 * - `POST /api/commit`         — move all files marked 'delete' to the system trash.
 *   In dry-run mode returns `{ dryRun: true, wouldDelete: string[] }` without touching disk.
 *   In live mode returns
 *   `{ dryRun: false, deleted: string[], fallback: { path, destination }[], errors: { path, error }[] }`;
 *   failures are per-file, not batch-aborting. Files on volumes with no system trash (network
 *   shares) go to `.find-dupes-trash/` on that volume unless `trashFallback` is false.
 * - `GET  /api/media?path=...` — serve a file for `<img>`/`<video>` preview. Only serves paths
 *   known to the database (arbitrary paths return 404; non-absolute paths return 400). The
 *   page uses createMediaServer's copy on its own port when `mediaPort` is set.
 * - `GET  /api/config`         — `{ mediaPort }`: the port to load media from, or null.
 *
 * Serves the built Svelte UI from `ui/dist/` as static files if the directory exists.
 *
 * Security: intended for local use only. `/api/media` is restricted to DB-known paths,
 * but the server has no authentication. Do not expose on a public network interface.
 */
export const createReportServer = ({
  store,
  dryRun,
  trashFallback = true,
  trashImpl,
  trashRoot,
  mediaPort,
}: ReportServerOptions): Express => {
  // Read from the folder at startup and after each commit, not tracked file by file.
  const countTrash = () => (trashRoot ? fallbackTrashSummary(trashRoot) : { count: 0, bytes: 0 });
  let trashed = countTrash();

  const app = express();
  app.use(express.json());

  // Serve built Svelte UI if available
  if (existsSync(UI_DIST)) {
    app.use(express.static(UI_DIST));
  }

  // Loaded on first request, then updated in memory as decisions come in.
  const queue = createReviewQueue(() => store.getGroupsWithMembers(true));

  app.get('/api/review', (req, res) => {
    const raw = req.query.strategies;
    const strategies = raw === undefined ? null : String(raw).split(',').filter(Boolean);
    const count = Math.min(10, Math.max(1, parseInt(String(req.query.count ?? '2'), 10) || 2));
    res.json(queue.next(strategies, count));
  });

  app.post('/api/review/cleanup-exact', (_req, res) => {
    res.json(queue.cleanupExact((entries) => store.transaction(() => {
      for (const [groupId, decisions] of entries) store.saveReportAction(groupId, decisions);
    }), existsSync));
  });

  app.get('/api/groups', (_req, res) => {
    res.json(store.getGroupsWithMembers(true));
  });

  app.get('/api/groups/all', (_req, res) => {
    res.json(store.getGroupsWithMembers(false));
  });

  app.post('/api/groups/:id/action', (req, res) => {
    const groupId = parseInt(req.params.id, 10);
    if (isNaN(groupId)) {
      res.status(400).json({ error: 'invalid group id' });
      return;
    }
    const { decisions } = req.body as { decisions: Record<string, Decision> };
    if (!decisions || typeof decisions !== 'object') {
      res.status(400).json({ error: 'decisions required' });
      return;
    }
    store.saveReportAction(groupId, decisions);
    queue.decide(groupId, decisions);
    res.json({ ok: true });
  });

  // Where the page loads media from. Null: from this server (same origin).
  app.get('/api/config', (_req, res) => {
    res.json({ mediaPort: mediaPort ?? null });
  });

  app.get('/api/pending-count', (_req, res) => {
    res.json({ ...store.getPendingDeleteSummary(), trashed });
  });

  app.post('/api/commit', async (_req, res) => {
    const pending = store.getPendingDeletes();
    if (dryRun) {
      res.json({ dryRun: true, wouldDelete: pending });
      return;
    }
    const deleted: string[] = [];
    const fallback: Array<{ path: string; destination: string }> = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const filePath of pending) {
      try {
        const result = await safeTrash(filePath, { fallback: trashFallback, trashImpl });
        store.markFileDeletedByPath(filePath);
        deleted.push(filePath);
        if (result.method === 'fallback' && result.destination) {
          fallback.push({ path: filePath, destination: result.destination });
        }
      } catch (e) {
        errors.push({ path: filePath, error: e instanceof Error ? e.message : String(e) });
      }
    }
    queue.reset();
    trashed = countTrash();
    res.json({ dryRun: false, deleted, fallback, fallbackDir: FALLBACK_TRASH_DIR, errors });
  });

  app.get('/api/media', serveMedia(store));

  return app;
};
