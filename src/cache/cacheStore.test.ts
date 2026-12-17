import { describe, it, expect, beforeEach } from 'vitest';
import { createCacheStore, readStoredRoot } from './cacheStore.js';
import type { FileMetadata, Sequence } from '../types.js';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let store: ReturnType<typeof createCacheStore>;

beforeEach(() => {
  store = createCacheStore(':memory:');
});

describe('files', () => {
  it('upserts and retrieves a file by path', () => {
    const id = store.upsertFile({ path: '/a/b.jpg', size: 1000, mtime: 1000, mimeType: 'image/jpeg' });
    const file = store.getFileByPath('/a/b.jpg');
    expect(file).toBeDefined();
    expect(file!.id).toBe(id);
    expect(file!.path).toBe('/a/b.jpg');
    expect(file!.deleted).toBe(false);
  });

  it('updates mtime/size on re-upsert', () => {
    store.upsertFile({ path: '/a/b.jpg', size: 1000, mtime: 1000, mimeType: 'image/jpeg' });
    store.upsertFile({ path: '/a/b.jpg', size: 2000, mtime: 2000, mimeType: 'image/jpeg' });
    const file = store.getFileByPath('/a/b.jpg');
    expect(file!.size).toBe(2000);
    expect(file!.mtime).toBe(2000);
  });

  it('marks files as deleted when not in live paths', () => {
    store.upsertFile({ path: '/a/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    store.upsertFile({ path: '/a/c.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    store.markDeletedExcept(new Set(['/a/b.jpg']));
    expect(store.getFileByPath('/a/c.jpg')!.deleted).toBe(true);
    expect(store.getFileByPath('/a/b.jpg')!.deleted).toBe(false);
  });

  it('invalidates strategy results for a file', () => {
    const id = store.upsertFile({ path: '/a/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    store.upsertStrategyResult(id, 'exactHash', 'abc123', {});
    store.invalidateFile(id);
    expect(store.getStrategyResult(id, 'exactHash')).toBeUndefined();
  });

  it('retrieves a file by id', () => {
    const id = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const file = store.getFileById(id);
    expect(file?.path).toBe('/a.jpg');
  });
});

describe('strategy results', () => {
  it('stores and retrieves a strategy result', () => {
    const id = store.upsertFile({ path: '/a/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const meta: FileMetadata = { width: 1920, height: 1080 };
    store.upsertStrategyResult(id, 'exactHash', 'deadbeef', meta);
    const result = store.getStrategyResult(id, 'exactHash');
    expect(result).toBeDefined();
    expect(result!.fingerprint).toBe('deadbeef');
    expect(result!.metadata.width).toBe(1920);
  });

  it('lists all results for a strategy', () => {
    const id1 = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const id2 = store.upsertFile({ path: '/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    store.upsertStrategyResult(id1, 'exactHash', 'aaa', {});
    store.upsertStrategyResult(id2, 'exactHash', 'bbb', {});
    const results = store.getAllStrategyResults('exactHash');
    expect(results).toHaveLength(2);
  });
});

describe('match groups', () => {
  it('inserts groups and members, clears by strategy', () => {
    const fileId = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, fileId, 500);
    const groups = store.getGroupsWithMembers();
    expect(groups).toHaveLength(1);
    expect(groups[0].members).toHaveLength(1);

    store.clearMatchGroupsForStrategy('exactHash');
    expect(store.getGroupsWithMembers()).toHaveLength(0);
  });

  it('returns undecided groups only when undecidedOnly=true', () => {
    const fileId = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, fileId, 500);
    store.saveReportAction(groupId, { [String(fileId)]: 'keep' });
    expect(store.getGroupsWithMembers(true)).toHaveLength(0);
    expect(store.getGroupsWithMembers(false)).toHaveLength(1);
  });

  it('returns member id as match_group_members.id, not file id', () => {
    // Insert a spare file first so fileId > 1, ensuring mgm.id (which starts at 1) differs from fileId
    store.upsertFile({ path: '/spare.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const fileId = store.upsertFile({ path: '/x.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, fileId, 500);
    const groups = store.getGroupsWithMembers();
    const member = groups[0].members[0];
    expect(member.id).not.toBe(fileId); // mgm.id (=1) != file.id (=2)
    expect(member.fileId).toBe(fileId);
  });
});

describe('relative path storage (rootDir)', () => {
  const root = '/mnt/photos';

  it('stores a relative path and returns the absolute path from getFileByPath', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/a/b.jpg`;
    s.upsertFile({ path: abs, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const file = s.getFileByPath(abs);
    expect(file).toBeDefined();
    expect(file!.path).toBe(abs);
  });

  it('getAllFiles returns absolute paths', () => {
    const s = createCacheStore(':memory:', root);
    s.upsertFile({ path: `${root}/img.jpg`, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const files = s.getAllFiles();
    expect(files[0].path).toBe(`${root}/img.jpg`);
  });

  it('markDeletedExcept accepts absolute paths and resolves correctly', () => {
    const s = createCacheStore(':memory:', root);
    s.upsertFile({ path: `${root}/a.jpg`, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    s.upsertFile({ path: `${root}/b.jpg`, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    s.markDeletedExcept(new Set([`${root}/a.jpg`]));
    expect(s.getFileByPath(`${root}/a.jpg`)!.deleted).toBe(false);
    expect(s.getFileByPath(`${root}/b.jpg`)!.deleted).toBe(true);
  });

  it('getPendingDeletes returns absolute paths', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/img.jpg`;
    const id = s.upsertFile({ path: abs, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const gid = s.insertMatchGroup('exactHash', 'abc', 100);
    s.insertMatchGroupMember(gid, id, 500);
    s.saveReportAction(gid, { [String(id)]: 'delete' });
    expect(s.getPendingDeletes()).toContain(abs);
  });

  it('markFileDeletedByPath accepts an absolute path', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/img.jpg`;
    s.upsertFile({ path: abs, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    s.markFileDeletedByPath(abs);
    expect(s.getFileByPath(abs)!.deleted).toBe(true);
  });

  it('counts files moved to the trash until they come back to disk', () => {
    const s = createCacheStore(':memory:', root);
    s.upsertFile({ path: `${root}/a.jpg`, size: 300, mtime: 1, mimeType: 'image/jpeg' });
    s.upsertFile({ path: `${root}/b.jpg`, size: 700, mtime: 1, mimeType: 'image/jpeg' });
    s.upsertFile({ path: `${root}/gone.jpg`, size: 50, mtime: 1, mimeType: 'image/jpeg' });
    s.markDeletedExcept(new Set([`${root}/a.jpg`, `${root}/b.jpg`])); // vanished, not trashed
    expect(s.getTrashedSummary()).toEqual({ count: 0, bytes: 0 });

    s.markFileDeletedByPath(`${root}/a.jpg`);
    s.markFileDeletedByPath(`${root}/b.jpg`);
    expect(s.getTrashedSummary()).toEqual({ count: 2, bytes: 1000 });

    s.upsertFile({ path: `${root}/a.jpg`, size: 300, mtime: 1, mimeType: 'image/jpeg' }); // restored
    expect(s.getTrashedSummary()).toEqual({ count: 1, bytes: 700 });
  });

  it('markTrashed recovers trashed files only for paths already gone from disk', () => {
    const s = createCacheStore(':memory:', root);
    s.upsertFile({ path: `${root}/gone.jpg`, size: 300, mtime: 1, mimeType: 'image/jpeg' });
    s.upsertFile({ path: `${root}/here.jpg`, size: 700, mtime: 1, mimeType: 'image/jpeg' });
    s.markDeletedExcept(new Set([`${root}/here.jpg`]));

    expect(s.markTrashed([`${root}/gone.jpg`, `${root}/here.jpg`, `${root}/unknown.jpg`])).toBe(1);
    expect(s.getTrashedSummary()).toEqual({ count: 1, bytes: 300 });
    expect(s.markTrashed([`${root}/gone.jpg`])).toBe(0); // already counted
  });

  it('getFileById returns absolute path', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/img.jpg`;
    const id = s.upsertFile({ path: abs, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    expect(s.getFileById(id)!.path).toBe(abs);
  });

  it('getGroupsWithMembers returns absolute paths in member files', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/img.jpg`;
    const id = s.upsertFile({ path: abs, size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const gid = s.insertMatchGroup('exactHash', 'abc', 100);
    s.insertMatchGroupMember(gid, id, 500);
    const groups = s.getGroupsWithMembers();
    expect(groups[0].members[0].file.path).toBe(abs);
  });

  it('re-upsert and lookup both work under the same rootDir', () => {
    const s = createCacheStore(':memory:', root);
    const abs = `${root}/sub/img.jpg`;
    s.upsertFile({ path: abs, size: 100, mtime: 1, mimeType: 'image/jpeg' });
    s.upsertFile({ path: abs, size: 200, mtime: 2, mimeType: 'image/jpeg' });
    const file = s.getFileByPath(abs);
    expect(file!.size).toBe(200);
    expect(file!.path).toBe(abs);
  });
});

describe('report actions', () => {
  it('saves decisions and returns pending deletes', () => {
    const id = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, id, 500);
    store.saveReportAction(groupId, { [String(id)]: 'delete' });
    const deletes = store.getPendingDeletes();
    expect(deletes).toContain('/a.jpg');
  });

  it('does not return paths marked as keep', () => {
    const id = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, id, 500);
    store.saveReportAction(groupId, { [String(id)]: 'keep' });
    expect(store.getPendingDeletes()).not.toContain('/a.jpg');
  });

  it('updates decision when saveReportAction is called twice on the same group', () => {
    const id = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, id, 500);
    store.saveReportAction(groupId, { [String(id)]: 'keep' });
    store.saveReportAction(groupId, { [String(id)]: 'delete' }); // second call updates
    const deletes = store.getPendingDeletes();
    expect(deletes).toContain('/a.jpg');
  });

  it('delete in any group overrides keep in another — last explicit decision wins', () => {
    // Group1: A=keep, B=delete. Group2 (B hidden by UI): A=delete, C=keep.
    // A was "Previously kept" but user explicitly deleted it in group2 → A is deleted.
    // B is only in group1 as delete → B is deleted.
    // C is only in group2 as keep → C is not deleted.
    const idA = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const idB = store.upsertFile({ path: '/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const idC = store.upsertFile({ path: '/c.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });

    const g1 = store.insertMatchGroup('exactHash', 'fp1', 100);
    store.insertMatchGroupMember(g1, idA, 500);
    store.insertMatchGroupMember(g1, idB, 400);
    store.saveReportAction(g1, { [String(idA)]: 'keep', [String(idB)]: 'delete' });

    const g2 = store.insertMatchGroup('perceptualImage', 'fp2', 90);
    store.insertMatchGroupMember(g2, idA, 500);
    store.insertMatchGroupMember(g2, idC, 300);
    store.saveReportAction(g2, { [String(idA)]: 'delete', [String(idC)]: 'keep' });

    const deletes = store.getPendingDeletes();
    expect(deletes).toContain('/a.jpg');
    expect(deletes).toContain('/b.jpg');
    expect(deletes).not.toContain('/c.jpg');
  });

  it('summarizes pending deletes, counting a file marked in two groups once', () => {
    const idA = store.upsertFile({ path: '/a.jpg', size: 1000, mtime: 1, mimeType: 'image/jpeg' });
    const idB = store.upsertFile({ path: '/b.jpg', size: 250, mtime: 1, mimeType: 'image/jpeg' });
    const idC = store.upsertFile({ path: '/c.jpg', size: 4000, mtime: 1, mimeType: 'image/jpeg' });

    const g1 = store.insertMatchGroup('exactHash', 'fp1', 100);
    store.insertMatchGroupMember(g1, idA, 500);
    store.insertMatchGroupMember(g1, idB, 400);
    store.saveReportAction(g1, { [String(idA)]: 'delete', [String(idB)]: 'delete' });

    const g2 = store.insertMatchGroup('perceptualImage', 'fp2', 90);
    store.insertMatchGroupMember(g2, idA, 500);
    store.insertMatchGroupMember(g2, idC, 300);
    store.saveReportAction(g2, { [String(idA)]: 'delete', [String(idC)]: 'keep' });

    expect(store.getPendingDeleteSummary()).toEqual({ count: 2, bytes: 1250 });
    expect(store.getPendingDeletes()).toHaveLength(2);
  });

  it('does not return paths where file is marked deleted', () => {
    const id = store.upsertFile({ path: '/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const groupId = store.insertMatchGroup('exactHash', 'abc', 100);
    store.insertMatchGroupMember(groupId, id, 500);
    store.saveReportAction(groupId, { [String(id)]: 'delete' });
    store.markDeletedExcept(new Set()); // mark all files deleted
    expect(store.getPendingDeletes()).not.toContain('/a.jpg');
  });
});

describe('strategy versions', () => {
  it('stores and returns the strategy version, defaulting to 1', () => {
    const id = store.upsertFile({ path: '/v.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertStrategyResult(id, 'a', 'fp', {});
    store.upsertStrategyResult(id, 'b', 'fp', {}, 3);
    expect(store.getStrategyResult(id, 'a')!.version).toBe(1);
    expect(store.getStrategyResult(id, 'b')!.version).toBe(3);
  });

  it('adds missing columns to a database created by an older release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-migrate-'));
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE strategy_results (id INTEGER PRIMARY KEY, file_id INTEGER, strategy TEXT,
      fingerprint TEXT, metadata_json TEXT, computed_at INTEGER, UNIQUE(file_id, strategy));
      CREATE TABLE match_groups (id INTEGER PRIMARY KEY, strategy TEXT, representative_fingerprint TEXT,
      similarity_score REAL, created_at INTEGER);`);
    old.close();
    const migrated = createCacheStore(path);
    const id = migrated.upsertFile({ path: '/x.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    migrated.upsertStrategyResult(id, 'a', 'fp', {}, 2);
    expect(migrated.getStrategyResult(id, 'a')!.version).toBe(2);
    migrated.insertMatchGroup('a', 'fp', 90, { mirrored: true });
    migrated.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('sequences', () => {
  const seq = (): Sequence => ({
    kind: 'video',
    wordsPerSample: 2,
    durationMs: 3000,
    times: new Uint32Array([0, 1000, 2000]),
    hashes: new Uint32Array([1, 2, 3, 4, 5, 0xffffffff]),
    flags: new Uint8Array([0, 1, 0]),
    extra: { crop: [0, 0, 10, 10] },
  });

  it('round-trips a sequence', () => {
    const id = store.upsertFile({ path: '/s.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertSequence(id, seq());
    const got = store.getSequence(id, 'video')!;
    expect([...got.times]).toEqual([0, 1000, 2000]);
    expect([...got.hashes]).toEqual([1, 2, 3, 4, 5, 0xffffffff]);
    expect([...got.flags]).toEqual([0, 1, 0]);
    expect(got.wordsPerSample).toBe(2);
    expect(got.durationMs).toBe(3000);
    expect(got.extra).toEqual({ crop: [0, 0, 10, 10] });
    expect(store.getSequence(id, 'audio')).toBeUndefined();
  });

  it('iterates sequences of live files only', () => {
    const a = store.upsertFile({ path: '/a.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    const b = store.upsertFile({ path: '/b.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertSequence(a, seq());
    store.upsertSequence(b, seq());
    store.markDeletedExcept(new Set(['/a.mp4']));
    expect([...store.iterateSequences('video')].map((s) => s.fileId)).toEqual([a]);
  });

  it('drops sequences when a file is invalidated', () => {
    const id = store.upsertFile({ path: '/s.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertSequence(id, seq());
    store.invalidateFile(id);
    expect(store.getSequence(id, 'video')).toBeUndefined();
  });
});

describe('pair metrics', () => {
  it('returns cached metrics only while both files are unchanged', () => {
    const a = store.upsertFile({ path: '/a.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    const b = store.upsertFile({ path: '/b.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertPairMetrics({ referenceFileId: a, fileId: b, ssim: 0.97 });
    expect(store.getPairMetrics(a, b)?.ssim).toBe(0.97);
    store.upsertFile({ path: '/b.mp4', size: 2, mtime: 2, mimeType: 'video/mp4' });
    expect(store.getPairMetrics(a, b)).toBeUndefined();
  });

  it('loads every still-valid measurement at once, failures included', () => {
    const a = store.upsertFile({ path: '/a.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    const b = store.upsertFile({ path: '/b.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    const c = store.upsertFile({ path: '/c.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertPairMetrics({ referenceFileId: a, fileId: b, ssim: 0.97 });
    store.upsertPairMetrics({ referenceFileId: a, fileId: c, failed: true });
    expect(store.getAllPairMetrics()).toEqual(new Map([
      [`${a}:${b}`, { referenceFileId: a, fileId: b, ssim: 0.97 }],
      [`${a}:${c}`, { referenceFileId: a, fileId: c, failed: true }],
    ]));
    store.upsertFile({ path: '/c.mp4', size: 2, mtime: 2, mimeType: 'video/mp4' });
    expect([...store.getAllPairMetrics().keys()]).toEqual([`${a}:${b}`]);
  });
});

describe('group details and member metadata', () => {
  it('returns group details and member metadata from the metadata strategy', () => {
    const a = store.upsertFile({ path: '/a.mp4', size: 1, mtime: 1, mimeType: 'video/mp4' });
    store.upsertStrategyResult(a, 'metadata', 'm', { width: 1920, height: 1080 });
    store.upsertStrategyResult(a, 'exactHash', 'h', {});
    const g = store.insertMatchGroup('exactHash', 'h', 100, { offsets: { [String(a)]: 1500 } });
    store.insertMatchGroupMember(g, a, 1);
    const [group] = store.getGroupsWithMembers();
    expect(group.details).toEqual({ offsets: { [String(a)]: 1500 } });
    expect(group.members[0].metadata).toEqual({ width: 1920, height: 1080 });
    expect(group.members[0].fingerprint).toBe('h');
  });
});

describe('stored root', () => {
  it('records the scan root so a report can find files from the database alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-root-'));
    const path = join(dir, 'x.db');
    const reportOnly = createCacheStore(path, '/elsewhere');
    reportOnly.close();
    expect(readStoredRoot(path)).toBeUndefined();
    const scan = createCacheStore(path, '/Volumes/Media');
    scan.recordRoot();
    scan.close();
    expect(readStoredRoot(path)).toBe('/Volumes/Media');
    expect(readStoredRoot(join(dir, 'missing.db'))).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('importFrom', () => {
  const seq = (): Sequence => ({
    kind: 'video', wordsPerSample: 2, durationMs: 3000,
    times: new Uint32Array([0, 1000]), hashes: new Uint32Array([1, 2, 3, 4]), flags: new Uint8Array([0, 0]), extra: { crop: 'x' },
  });

  it('brings in results of files the scan found unchanged, under this root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'find-dupes-import-'));
    try {
      const childRoot = join(dir, 'Movies', 'TV');
      const child = createCacheStore(join(dir, 'child.db'), childRoot);
      const a = child.upsertFile({ path: join(childRoot, 'a.mkv'), size: 10, mtime: 100, mimeType: 'video/x-matroska' });
      const b = child.upsertFile({ path: join(childRoot, 'sub', 'b.mkv'), size: 20, mtime: 200, mimeType: 'video/x-matroska' });
      const gone = child.upsertFile({ path: join(childRoot, 'gone.mkv'), size: 30, mtime: 300, mimeType: 'video/x-matroska' });
      const changed = child.upsertFile({ path: join(childRoot, 'changed.mkv'), size: 40, mtime: 400, mimeType: 'video/x-matroska' });
      for (const id of [a, b, gone, changed]) child.upsertStrategyResult(id, 'exactHash', `hash${id}`, {}, 1);
      child.upsertStrategyResult(a, 'metadata', 'm', { width: 1920 }, 2);
      child.upsertSequence(a, seq());
      child.upsertPairMetrics({ referenceFileId: a, fileId: b, ssim: 0.97 });
      child.close();

      const parentRoot = join(dir, 'Movies');
      const parent = createCacheStore(join(dir, 'parent.db'), parentRoot);
      // The parent already knows b: its own result is kept.
      const ownB = parent.upsertFile({ path: join(childRoot, 'sub', 'b.mkv'), size: 20, mtime: 200, mimeType: 'video/x-matroska' });
      parent.upsertStrategyResult(ownB, 'exactHash', 'own', {}, 1);

      const live = new Map([
        [join(childRoot, 'a.mkv'), { size: 10, mtime: 100 }],
        [join(childRoot, 'sub', 'b.mkv'), { size: 20, mtime: 200 }],
        [join(childRoot, 'changed.mkv'), { size: 41, mtime: 401 }],
      ]);
      expect(parent.importFrom(join(dir, 'child.db'), childRoot, live)).toBe(1);

      const ia = parent.getFileByPath(join(childRoot, 'a.mkv'))!;
      expect(parent.getStrategyResult(ia.id, 'exactHash')?.fingerprint).toBe(`hash${a}`);
      expect(parent.getStrategyResult(ia.id, 'metadata')).toMatchObject({ metadata: { width: 1920 }, version: 2 });
      expect(parent.getSequence(ia.id, 'video')).toMatchObject({ durationMs: 3000, extra: { crop: 'x' } });
      expect([...parent.getSequence(ia.id, 'video')!.hashes]).toEqual([1, 2, 3, 4]);
      expect(parent.getStrategyResult(ownB, 'exactHash')?.fingerprint).toBe('own');
      // Measurements between imported and already-known files carry over, with this database's ids.
      expect(parent.getPairMetrics(ia.id, ownB)).toEqual({ referenceFileId: ia.id, fileId: ownB, ssim: 0.97 });
      expect(parent.getFileByPath(join(childRoot, 'gone.mkv'))).toBeUndefined();
      expect(parent.getFileByPath(join(childRoot, 'changed.mkv'))).toBeUndefined();
      // Paths are stored relative to this database's root.
      parent.close();
      const raw = new Database(join(dir, 'parent.db'), { readonly: true });
      expect((raw.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map((r) => r.path)).toEqual(['TV/a.mkv', 'TV/sub/b.mkv']);
      raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 0 for a database it cannot read', () => {
    expect(store.importFrom('/nonexistent/x.db', '/nonexistent', new Map())).toBe(0);
  });
});

describe('getCacheIndex', () => {
  it('returns every file with its cached strategy versions, by path', () => {
    const a = store.upsertFile({ path: '/r/a.mkv', size: 1, mtime: 2, mimeType: 'video/x-matroska' });
    store.upsertFile({ path: '/r/b.mkv', size: 3, mtime: 4, mimeType: 'video/x-matroska' });
    store.upsertStrategyResult(a, 'exactHash', 'h', {}, 1);
    store.upsertStrategyResult(a, 'metadata', 'm', {}, 2);
    const index = store.getCacheIndex();
    expect(index.get('/r/a.mkv')).toEqual({ id: a, size: 1, mtime: 2, versions: new Map([['exactHash', 1], ['metadata', 2]]) });
    expect(index.get('/r/b.mkv')?.versions.size).toBe(0);
    expect(index.get('/r/c.mkv')).toBeUndefined();
  });
});

describe('transaction and countGroups', () => {
  it('commits everything written inside a transaction at once, and counts groups and members', () => {
    const a = store.upsertFile({ path: '/r/a.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const b = store.upsertFile({ path: '/r/b.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    const c = store.upsertFile({ path: '/r/c.jpg', size: 1, mtime: 1, mimeType: 'image/jpeg' });
    store.transaction(() => {
      const g1 = store.insertMatchGroup('exactHash', 'h', 100);
      store.insertMatchGroupMember(g1, a, 1);
      store.insertMatchGroupMember(g1, b, 1);
      const g2 = store.insertMatchGroup('perceptualImage', 'p', 90);
      store.insertMatchGroupMember(g2, a, 1);
      store.insertMatchGroupMember(g2, c, 1);
    });
    expect(store.countGroups()).toEqual({ groups: 2, members: 4 });
  });

  it('rolls back when the function throws', () => {
    expect(() => store.transaction(() => {
      store.insertMatchGroup('exactHash', 'h', 100);
      throw new Error('boom');
    })).toThrow('boom');
    expect(store.countGroups()).toEqual({ groups: 0, members: 0 });
  });
});
