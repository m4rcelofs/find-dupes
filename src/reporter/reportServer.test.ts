import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createCacheStore } from '../cache/cacheStore.js';
import { createReportServer, createMediaServer } from './reportServer.js';
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let store: ReturnType<typeof createCacheStore>;
let app: ReturnType<typeof createReportServer>;

beforeEach(() => {
  store = createCacheStore(':memory:');
  app = createReportServer({ store, dryRun: true });
});

afterEach(() => store.close());

const seedGroup = () => {
  const id1 = store.upsertFile({ path: '/a.jpg', size: 1000, mtime: 1, mimeType: 'image/jpeg' });
  const id2 = store.upsertFile({ path: '/b.jpg', size: 800, mtime: 1, mimeType: 'image/jpeg' });
  const groupId = store.insertMatchGroup('exactHash', 'abc123', 100);
  store.insertMatchGroupMember(groupId, id1, 1000);
  store.insertMatchGroupMember(groupId, id2, 800);
  return { id1, id2, groupId };
};

describe('GET /api/groups', () => {
  it('returns undecided groups with members', async () => {
    const { groupId } = seedGroup();
    const res = await request(app).get('/api/groups');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].id).toBe(groupId);
    expect(res.body[0].members).toHaveLength(2);
  });

  it('excludes decided groups', async () => {
    const { groupId, id1, id2 } = seedGroup();
    store.saveReportAction(groupId, { [id1]: 'keep', [id2]: 'delete' });
    const res = await request(app).get('/api/groups');
    expect(res.body).toHaveLength(0);
  });
});

describe('GET /api/review', () => {
  it('returns the next group and counts, and moves on after a decision', async () => {
    const { groupId, id1, id2 } = seedGroup();
    const first = await request(app).get('/api/review');
    expect(first.status).toBe(200);
    expect(first.body.groups.map((g: { id: number }) => g.id)).toEqual([groupId]);
    expect(first.body).toMatchObject({ remaining: 1, strategies: [{ strategy: 'exactHash', count: 1, bytes: 800 }] });

    await request(app).post(`/api/groups/${groupId}/action`).send({ decisions: { [id1]: 'keep', [id2]: 'delete' } });
    const after = await request(app).get('/api/review');
    expect(after.body).toEqual({ groups: [], remaining: 0, strategies: [] });
  });

  it('filters by strategy; an empty list selects none', async () => {
    seedGroup();
    expect((await request(app).get('/api/review?strategies=perceptualImage')).body.remaining).toBe(0);
    expect((await request(app).get('/api/review?strategies=')).body.remaining).toBe(0);
    expect((await request(app).get('/api/review?strategies=exactHash,perceptualImage')).body.remaining).toBe(1);
  });
});

describe('POST /api/review/cleanup-exact', () => {
  const dir = join(tmpdir(), `find-dupes-cleanup-${process.pid}`);
  const onDisk = (name: string, size: number) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, 'x'.repeat(size));
    return store.upsertFile({ path, size, mtime: 1, mimeType: 'video/mp4' });
  };
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps one copy per exact group and marks the rest, leaving other matches alone', async () => {
    const a = onDisk('a.mp4', 10);
    const b = onDisk('b.mp4', 10);
    const exact = store.insertMatchGroup('exactHash', 'h', 100);
    store.insertMatchGroupMember(exact, a, 2);
    store.insertMatchGroupMember(exact, b, 1);
    const c = onDisk('c.mp4', 5);
    const d = onDisk('d.mp4', 4);
    const similar = store.insertMatchGroup('videoSequence', 'x', 99);
    store.insertMatchGroupMember(similar, c, 2);
    store.insertMatchGroupMember(similar, d, 1);

    const res = await request(app).post('/api/review/cleanup-exact');
    expect(res.body).toEqual({ groups: 1, files: 1, bytes: 10, missing: 0 });
    expect(store.getPendingDeletes()).toEqual([join(dir, 'b.mp4')]);
    const left = await request(app).get('/api/review');
    expect(left.body.groups.map((g: { id: number }) => g.id)).toEqual([similar]);
  });

  it('skips groups with no copy left on disk', async () => {
    seedGroup(); // /a.jpg and /b.jpg don't exist
    const res = await request(app).post('/api/review/cleanup-exact');
    expect(res.body).toEqual({ groups: 0, files: 0, bytes: 0, missing: 1 });
    expect(store.getPendingDeletes()).toEqual([]);
  });
});

describe('POST /api/groups/:id/action', () => {
  it('saves decisions and returns 200', async () => {
    const { groupId, id1, id2 } = seedGroup();
    const res = await request(app)
      .post(`/api/groups/${groupId}/action`)
      .send({ decisions: { [id1]: 'keep', [id2]: 'delete' } });
    expect(res.status).toBe(200);
    const groups = await request(app).get('/api/groups');
    expect(groups.body).toHaveLength(0);
  });

  it('returns 400 for non-numeric group id', async () => {
    const res = await request(app).post('/api/groups/abc/action').send({ decisions: {} });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/groups/all', () => {
  it('includes decided groups', async () => {
    const { groupId, id1, id2 } = seedGroup();
    store.saveReportAction(groupId, { [String(id1)]: 'keep', [String(id2)]: 'delete' });
    const undecided = await request(app).get('/api/groups');
    expect(undecided.body).toHaveLength(0);
    const all = await request(app).get('/api/groups/all');
    expect(all.body).toHaveLength(1);
  });
});

describe('GET /api/pending-count', () => {
  it('returns the count and total size of files marked for deletion', async () => {
    const { groupId, id1, id2 } = seedGroup();
    store.saveReportAction(groupId, { [String(id1)]: 'keep', [String(id2)]: 'delete' });
    const res = await request(app).get('/api/pending-count');
    expect(res.body).toEqual({ count: 1, bytes: 800, trashed: { count: 0, bytes: 0 } });
  });
});

describe('POST /api/commit', () => {
  it('returns dry-run list of files to delete', async () => {
    const { groupId, id1, id2 } = seedGroup();
    store.saveReportAction(groupId, { [String(id1)]: 'keep', [String(id2)]: 'delete' });
    const res = await request(app).post('/api/commit');
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.wouldDelete).toContain('/b.jpg');
  });

  it('actually deletes files when dryRun is false', async () => {
    const tmpDir = '/tmp/find-dupes-commit-test';
    mkdirSync(tmpDir, { recursive: true });
    const fileToDelete = join(tmpDir, 'to-delete.jpg');
    writeFileSync(fileToDelete, 'fake image content');

    const liveStore = createCacheStore(':memory:');
    const liveApp = createReportServer({ store: liveStore, dryRun: false });
    const id1 = liveStore.upsertFile({ path: join(tmpDir, 'keep.jpg'), size: 1000, mtime: 1, mimeType: 'image/jpeg' });
    const id2 = liveStore.upsertFile({ path: fileToDelete, size: 800, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = liveStore.insertMatchGroup('exactHash', 'abc123', 100);
    liveStore.insertMatchGroupMember(groupId, id1, 1000);
    liveStore.insertMatchGroupMember(groupId, id2, 800);
    liveStore.saveReportAction(groupId, { [String(id1)]: 'keep', [String(id2)]: 'delete' });

    const res = await request(liveApp).post('/api/commit');
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(false);
    expect(res.body.deleted).toContain(fileToDelete);
    expect(res.body.errors).toEqual([]);
    liveStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports per-file errors and keeps failed files pending', async () => {
    // Reproduces a NAS share: the system trash refuses the file (no trash on that volume).
    const tmpDir = '/tmp/find-dupes-commit-error-test';
    mkdirSync(tmpDir, { recursive: true });
    const fileToDelete = join(tmpDir, 'to-delete.jpg');
    writeFileSync(fileToDelete, 'fake image content');

    const liveStore = createCacheStore(':memory:');
    const liveApp = createReportServer({
      store: liveStore,
      dryRun: false,
      trashFallback: false,
      trashImpl: async () => {
        throw new Error('the volume “NAS” doesn’t have one.');
      },
    });
    const id1 = liveStore.upsertFile({ path: join(tmpDir, 'keep.jpg'), size: 1000, mtime: 1, mimeType: 'image/jpeg' });
    const id2 = liveStore.upsertFile({ path: fileToDelete, size: 800, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = liveStore.insertMatchGroup('exactHash', 'abc123', 100);
    liveStore.insertMatchGroupMember(groupId, id1, 1000);
    liveStore.insertMatchGroupMember(groupId, id2, 800);
    liveStore.saveReportAction(groupId, { [String(id1)]: 'keep', [String(id2)]: 'delete' });

    const res = await request(liveApp).post('/api/commit');
    expect(res.status).toBe(200);
    expect(res.body.deleted).toEqual([]);
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0].path).toBe(fileToDelete);
    expect(res.body.errors[0].error).toMatch(/doesn’t have one/);
    // Nothing was trashed, so the file must still show up as pending.
    expect(liveStore.getPendingDeletes()).toContain(fileToDelete);
    expect(existsSync(fileToDelete)).toBe(true);
    liveStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('GET /api/config', () => {
  it('tells the page which port serves media', async () => {
    const withMedia = createReportServer({ store, dryRun: true, mediaPort: 3001 });
    expect((await request(withMedia).get('/api/config')).body).toEqual({ mediaPort: 3001 });
  });

  it('says null when media comes from the same server', async () => {
    expect((await request(app).get('/api/config')).body).toEqual({ mediaPort: null });
  });
});

describe('createMediaServer', () => {
  it('serves known files and nothing else', async () => {
    const dir = join(tmpdir(), 'find-dupes-media-server-test');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'clip.mp4');
    writeFileSync(file, 'fake video bytes');
    store.upsertFile({ path: file, size: 16, mtime: 1, mimeType: 'video/mp4' });
    const media = createMediaServer({ store });

    const res = await request(media).get(`/api/media?path=${encodeURIComponent(file)}`).set('Range', 'bytes=5-9');
    expect(res.status).toBe(206); // range requests work, so videos can seek
    expect(await request(media).get('/api/media?path=/nonexistent/file.mp4').then((r) => r.status)).toBe(404);
    expect(await request(media).get('/api/review').then((r) => r.status)).toBe(404);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('GET /api/media', () => {
  it('returns 400 when no path provided', async () => {
    const res = await request(app).get('/api/media');
    expect(res.status).toBe(400);
  });

  it('returns 400 when path is not absolute', async () => {
    const res = await request(app).get('/api/media?path=relative/path.jpg');
    expect(res.status).toBe(400);
  });

  it('returns 404 when file not in store', async () => {
    const res = await request(app).get('/api/media?path=/nonexistent/file.jpg');
    expect(res.status).toBe(404);
  });

  it('serves file when found in store', async () => {
    const tmpDir = '/tmp/find-dupes-media-test';
    mkdirSync(tmpDir, { recursive: true });
    const testFile = join(tmpDir, 'test.jpg');
    writeFileSync(testFile, 'fake image bytes');
    store.upsertFile({ path: testFile, size: 16, mtime: 1, mimeType: 'image/jpeg' });
    const res = await request(app).get(`/api/media?path=${encodeURIComponent(testFile)}`);
    expect(res.status).toBe(200);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 404 for a known file that is gone from disk', async () => {
    store.upsertFile({ path: '/gone/away.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    const res = await request(app).get(`/api/media?path=${encodeURIComponent('/gone/away.mp4')}`);
    expect(res.status).toBe(404);
  });
});
