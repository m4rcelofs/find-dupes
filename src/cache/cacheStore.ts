import Database from 'better-sqlite3';
import { relative, join } from 'node:path';
import type { FileInfo, FileMetadata, GroupWithMembers, Decision, Sequence, GroupDetails, PairMetrics } from '../types.js';

const MIGRATIONS = `
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT UNIQUE NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    scanned_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0  -- soft delete: 1 = no longer on disk
  );

  CREATE TABLE IF NOT EXISTS strategy_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    strategy TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    computed_at INTEGER NOT NULL,
    UNIQUE(file_id, strategy)  -- safe upserts; re-running a strategy overwrites the old result
  );

  CREATE TABLE IF NOT EXISTS match_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    strategy TEXT NOT NULL,
    representative_fingerprint TEXT NOT NULL,
    similarity_score REAL NOT NULL,
    created_at INTEGER NOT NULL
    -- rebuilt from scratch on every scan; not persisted incrementally
  );

  CREATE TABLE IF NOT EXISTS match_group_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL REFERENCES match_groups(id) ON DELETE CASCADE,
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    quality_score REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS report_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL UNIQUE REFERENCES match_groups(id) ON DELETE CASCADE,
    decisions_json TEXT NOT NULL,  -- Record<string, Decision>, keys are string file IDs
    decided_at INTEGER NOT NULL
    -- UNIQUE(group_id): re-deciding a group uses ON CONFLICT DO UPDATE
  );

  -- Time series fingerprints (see Sequence in types.ts). Kept out of strategy_results because
  -- they are large binary blobs; strategy_results holds a short summary for cache checks.
  CREATE TABLE IF NOT EXISTS sequences (
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    words_per_sample INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    times BLOB NOT NULL,
    hashes BLOB NOT NULL,
    flags BLOB NOT NULL,
    extra_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (file_id, kind)
  );

  -- Key/value facts about the database itself, e.g. the scan root that stored paths are relative to.
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Measured quality of one copy against a reference copy (SSIM/VMAF). Keyed by both files'
  -- size+mtime so a changed file invalidates the measurement.
  CREATE TABLE IF NOT EXISTS pair_metrics (
    reference_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    stamp TEXT NOT NULL,
    metrics_json TEXT NOT NULL,
    PRIMARY KEY (reference_file_id, file_id)
  );
`;

/** Columns added after the first release. Applied with ALTER TABLE when missing. */
const COLUMN_MIGRATIONS: Array<{ table: string; column: string; ddl: string }> = [
  { table: 'strategy_results', column: 'version', ddl: 'INTEGER NOT NULL DEFAULT 1' },
  { table: 'match_groups', column: 'details_json', ddl: "TEXT NOT NULL DEFAULT '{}'" },
  // When Commit moved the file to the trash; NULL for files that are on disk or merely gone.
  { table: 'files', column: 'trashed_at', ddl: 'INTEGER' },
];

const toBlob = (a: Uint32Array | Uint8Array): Buffer => Buffer.from(a.buffer, a.byteOffset, a.byteLength);

const toUint32 = (b: Buffer): Uint32Array => {
  // Copy into a fresh, aligned buffer: SQLite blobs are not guaranteed 4-byte aligned.
  const out = new Uint32Array(b.byteLength / 4);
  new Uint8Array(out.buffer).set(b);
  return out;
};

/**
 * The scan root recorded in an existing database, if any. Opened read-only, so it is safe
 * to call before deciding which root to open the store with.
 */
export const readStoredRoot = (dbPath: string): string | undefined => {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'root'").get() as { value: string } | undefined;
      return row?.value;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
};

/** Name of the database a scan keeps in the folder it scans, unless told otherwise with `--db`. */
export const DEFAULT_DB_NAME = '.find-dupes.db';

/** Structural type of the cache store — derived automatically from the factory return. */
export type CacheStore = ReturnType<typeof createCacheStore>;

export const createCacheStore = (dbPath: string, rootDir?: string) => {
  const db = new Database(dbPath);

  /**
   * Convert an absolute path to a root-relative path for storage.
   * Stored with forward slashes so the DB is portable across platforms.
   */
  const toRel = (abs: string): string =>
    rootDir ? relative(rootDir, abs).replace(/\\/g, '/') : abs;

  /** Reconstruct an absolute path from a stored relative path. */
  const toAbs = (rel: string): string =>
    rootDir ? join(rootDir, rel) : rel;
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(MIGRATIONS);
  for (const { table, column, ddl } of COLUMN_MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }

  const now = () => Date.now();

  /**
   * Atomically insert or update a file record and return its row ID.
   * Uses a single `INSERT ... ON CONFLICT DO UPDATE ... RETURNING id` — no separate SELECT.
   */
  const upsertFile = (file: { path: string; size: number; mtime: number; mimeType: string }): number => {
    const row = db.prepare(`
      INSERT INTO files (path, size, mtime, mime_type, scanned_at, deleted)
      VALUES (@path, @size, @mtime, @mimeType, @scannedAt, 0)
      ON CONFLICT(path) DO UPDATE SET
        size = excluded.size,
        mtime = excluded.mtime,
        scanned_at = excluded.scanned_at,
        deleted = 0,
        trashed_at = NULL -- back on disk: restored from the trash, or a new file at that path
      RETURNING id
    `).get({ ...file, path: toRel(file.path), scannedAt: now() }) as { id: number };
    return row.id;
  };

  const rowToFileInfo = (row: Record<string, unknown>): FileInfo => ({
    id: row.id as number,
    path: toAbs(row.path as string),
    size: row.size as number,
    mtime: row.mtime as number,
    mimeType: row.mime_type as string,
    scannedAt: row.scanned_at as number,
    deleted: (row.deleted as number) === 1,
  });

  const getFileByPath = (path: string): FileInfo | undefined => {
    const row = db.prepare('SELECT * FROM files WHERE path = ?').get(toRel(path)) as Record<string, unknown> | undefined;
    return row ? rowToFileInfo(row) : undefined;
  };

  const getFileById = (id: number): FileInfo | undefined => {
    const row = db.prepare('SELECT * FROM files WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToFileInfo(row) : undefined;
  };

  const getAllFiles = (): FileInfo[] =>
    (db.prepare('SELECT * FROM files').all() as Record<string, unknown>[]).map(rowToFileInfo);

  /**
   * Every file record with the version of each cached strategy result, keyed by absolute
   * path. Two queries for the whole library: the scan's cache check would otherwise run one
   * per file and strategy, and on a database stored on a network share each of those waits
   * on the network for its lock.
   */
  const getCacheIndex = (): Map<string, { id: number; size: number; mtime: number; versions: Map<string, number> }> => {
    const index = new Map<string, { id: number; size: number; mtime: number; versions: Map<string, number> }>();
    const byId = new Map<number, Map<string, number>>();
    db.transaction(() => {
      for (const r of db.prepare('SELECT id, path, size, mtime FROM files').iterate() as IterableIterator<{ id: number; path: string; size: number; mtime: number }>) {
        const versions = new Map<string, number>();
        byId.set(r.id, versions);
        index.set(toAbs(r.path), { id: r.id, size: r.size, mtime: r.mtime, versions });
      }
      for (const r of db.prepare('SELECT file_id, strategy, version FROM strategy_results').iterate() as IterableIterator<{ file_id: number; strategy: string; version: number }>) {
        byId.get(r.file_id)?.set(r.strategy, r.version);
      }
    })();
    return index;
  };

  /** Deletes all strategy_results for a file. Called when size/mtime changed — cached fingerprints are stale. */
  const invalidateFile = (fileId: number): void => {
    db.prepare('DELETE FROM strategy_results WHERE file_id = ?').run(fileId);
    db.prepare('DELETE FROM sequences WHERE file_id = ?').run(fileId);
    db.prepare('DELETE FROM pair_metrics WHERE file_id = ? OR reference_file_id = ?').run(fileId, fileId);
  };

  /**
   * Marks files as deleted if their path is not in `livePaths`.
   * Called at scan start with the set of paths currently on disk.
   * Runs in a transaction to keep the batch update atomic.
   */
  const markDeletedExcept = (livePaths: Set<string>): void => {
    const liveRelPaths = new Set([...livePaths].map(toRel));
    const allFiles = db.prepare('SELECT id, path FROM files WHERE deleted = 0').all() as { id: number; path: string }[];
    const stmt = db.prepare('UPDATE files SET deleted = 1 WHERE id = ?');
    const markDeleted = db.transaction(() => {
      for (const file of allFiles) {
        if (!liveRelPaths.has(file.path)) stmt.run(file.id);
      }
    });
    markDeleted();
  };

  const upsertStrategyResult = (
    fileId: number,
    strategy: string,
    fingerprint: string,
    metadata: FileMetadata,
    version = 1,
  ): void => {
    db.prepare(`
      INSERT INTO strategy_results (file_id, strategy, fingerprint, metadata_json, computed_at, version)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_id, strategy) DO UPDATE SET
        fingerprint = excluded.fingerprint,
        metadata_json = excluded.metadata_json,
        computed_at = excluded.computed_at,
        version = excluded.version
    `).run(fileId, strategy, fingerprint, JSON.stringify(metadata), now(), version);
  };

  const upsertSequence = (fileId: number, seq: Sequence): void => {
    db.prepare(`
      INSERT INTO sequences (file_id, kind, words_per_sample, duration_ms, times, hashes, flags, extra_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_id, kind) DO UPDATE SET
        words_per_sample = excluded.words_per_sample,
        duration_ms = excluded.duration_ms,
        times = excluded.times,
        hashes = excluded.hashes,
        flags = excluded.flags,
        extra_json = excluded.extra_json
    `).run(fileId, seq.kind, seq.wordsPerSample, Math.round(seq.durationMs), toBlob(seq.times), toBlob(seq.hashes),
      toBlob(seq.flags), JSON.stringify(seq.extra ?? {}));
  };

  type SequenceRow = {
    file_id: number; kind: string; words_per_sample: number; duration_ms: number;
    times: Buffer; hashes: Buffer; flags: Buffer; extra_json: string;
  };

  const rowToSequence = (r: SequenceRow): Sequence => ({
    kind: r.kind as Sequence['kind'],
    wordsPerSample: r.words_per_sample,
    durationMs: r.duration_ms,
    times: toUint32(r.times),
    hashes: toUint32(r.hashes),
    flags: new Uint8Array(r.flags),
    extra: JSON.parse(r.extra_json) as Record<string, unknown>,
  });

  const getSequence = (fileId: number, kind: Sequence['kind']): Sequence | undefined => {
    const row = db.prepare('SELECT * FROM sequences WHERE file_id = ? AND kind = ?').get(fileId, kind) as SequenceRow | undefined;
    return row ? rowToSequence(row) : undefined;
  };

  /**
   * Streams every stored sequence of one kind for live files. Iterates rather than returning
   * an array: a large library's audio sequences do not fit comfortably in memory at once.
   */
  function* iterateSequences(kind: Sequence['kind']): Generator<{ fileId: number; sequence: Sequence }> {
    const stmt = db.prepare(`
      SELECT s.* FROM sequences s JOIN files f ON f.id = s.file_id
      WHERE s.kind = ? AND f.deleted = 0 ORDER BY s.file_id`);
    for (const row of stmt.iterate(kind) as IterableIterator<SequenceRow>) {
      yield { fileId: row.file_id, sequence: rowToSequence(row) };
    }
  }

  const fileStamp = (fileId: number): string | undefined => {
    const row = db.prepare('SELECT size, mtime FROM files WHERE id = ?').get(fileId) as { size: number; mtime: number } | undefined;
    return row ? `${row.size}:${row.mtime}` : undefined;
  };

  const pairStamp = (referenceFileId: number, fileId: number): string =>
    `${fileStamp(referenceFileId)}|${fileStamp(fileId)}`;

  /** Cached quality measurement of `fileId` against `referenceFileId`, if both files are unchanged since. */
  const getPairMetrics = (referenceFileId: number, fileId: number): PairMetrics | undefined => {
    const row = db.prepare('SELECT stamp, metrics_json FROM pair_metrics WHERE reference_file_id = ? AND file_id = ?')
      .get(referenceFileId, fileId) as { stamp: string; metrics_json: string } | undefined;
    if (!row || row.stamp !== pairStamp(referenceFileId, fileId)) return undefined;
    return JSON.parse(row.metrics_json) as PairMetrics;
  };

  /**
   * Every cached quality measurement whose two files are unchanged since, keyed
   * `"<reference id>:<file id>"`. One query, so a scan doesn't ask per pair.
   */
  const getAllPairMetrics = (): Map<string, PairMetrics> => {
    const rows = db.prepare(`
      SELECT p.reference_file_id AS r, p.file_id AS f, p.stamp, p.metrics_json,
             fr.size AS rs, fr.mtime AS rm, ff.size AS fs, ff.mtime AS fm
      FROM pair_metrics p
      JOIN files fr ON fr.id = p.reference_file_id
      JOIN files ff ON ff.id = p.file_id
    `).all() as Array<{ r: number; f: number; stamp: string; metrics_json: string; rs: number; rm: number; fs: number; fm: number }>;
    const out = new Map<string, PairMetrics>();
    for (const row of rows) {
      if (row.stamp !== `${row.rs}:${row.rm}|${row.fs}:${row.fm}`) continue;
      out.set(`${row.r}:${row.f}`, JSON.parse(row.metrics_json) as PairMetrics);
    }
    return out;
  };

  const upsertPairMetrics = (m: PairMetrics): void => {
    db.prepare(`
      INSERT INTO pair_metrics (reference_file_id, file_id, stamp, metrics_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(reference_file_id, file_id) DO UPDATE SET stamp = excluded.stamp, metrics_json = excluded.metrics_json
    `).run(m.referenceFileId, m.fileId, pairStamp(m.referenceFileId, m.fileId), JSON.stringify(m));
  };

  const getStrategyResult = (
    fileId: number,
    strategy: string,
  ): { fingerprint: string; metadata: FileMetadata; version: number } | undefined => {
    const row = db.prepare(
      'SELECT fingerprint, metadata_json, version FROM strategy_results WHERE file_id = ? AND strategy = ?',
    ).get(fileId, strategy) as { fingerprint: string; metadata_json: string; version: number } | undefined;
    if (!row) return undefined;
    return { fingerprint: row.fingerprint, metadata: JSON.parse(row.metadata_json) as FileMetadata, version: row.version };
  };

  const getAllStrategyResults = (strategy: string): Array<{
    fileId: number;
    fingerprint: string;
    metadata: FileMetadata;
    computedAt: number;
  }> => {
    const rows = db.prepare(
      'SELECT file_id, fingerprint, metadata_json, computed_at FROM strategy_results WHERE strategy = ?',
    ).all(strategy) as Array<{ file_id: number; fingerprint: string; metadata_json: string; computed_at: number }>;
    return rows.map((r) => ({
      fileId: r.file_id,
      fingerprint: r.fingerprint,
      metadata: JSON.parse(r.metadata_json) as FileMetadata,
      computedAt: r.computed_at,
    }));
  };

  /**
   * Runs `fn` as one transaction: one commit for everything it writes, instead of one per
   * statement. On a database on a network share every commit waits on the network.
   */
  const transaction = <T>(fn: () => T): T => db.transaction(fn)();

  /** Number of groups, and of group members (a file in two groups counts twice). */
  const countGroups = (): { groups: number; members: number } => ({
    groups: (db.prepare('SELECT COUNT(*) AS n FROM match_groups').get() as { n: number }).n,
    members: (db.prepare('SELECT COUNT(*) AS n FROM match_group_members').get() as { n: number }).n,
  });

  const clearMatchGroupsForStrategy = (strategy: string): void => {
    db.prepare('DELETE FROM match_groups WHERE strategy = ?').run(strategy);
  };

  const insertMatchGroup = (strategy: string, fingerprint: string, similarityScore: number, details: GroupDetails = {}): number => {
    const result = db.prepare(`
      INSERT INTO match_groups (strategy, representative_fingerprint, similarity_score, created_at, details_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(strategy, fingerprint, similarityScore, now(), JSON.stringify(details));
    return result.lastInsertRowid as number;
  };

  const insertMatchGroupMember = (groupId: number, fileId: number, qualityScore: number): void => {
    db.prepare(
      'INSERT INTO match_group_members (group_id, file_id, quality_score) VALUES (?, ?, ?)',
    ).run(groupId, fileId, qualityScore);
  };

  /**
   * Returns groups with all their members, file info, and metadata joined in.
   * Members are ordered by quality_score DESC (best copy first).
   *
   * @param undecidedOnly When true (default for the UI review queue), excludes groups
   *   that already have a report_actions record.
   */
  const getGroupsWithMembers = (undecidedOnly = false): GroupWithMembers[] => {
    // Build effective prior decision per file across all decided groups. 'keep' beats 'delete'.
    const allActions = db.prepare('SELECT decisions_json FROM report_actions').all() as Array<{ decisions_json: string }>;
    const priorByFileId = new Map<number, 'keep' | 'delete'>();
    for (const { decisions_json } of allActions) {
      for (const [fileIdStr, dec] of Object.entries(JSON.parse(decisions_json) as Record<string, Decision>)) {
        if (dec !== 'keep' && dec !== 'delete') continue;
        const fid = Number(fileIdStr);
        if (dec === 'keep' || !priorByFileId.has(fid)) priorByFileId.set(fid, dec);
      }
    }

    // Two queries in all, not one per group: with thousands of groups, and the database
    // on a network share, per-group queries took seconds.
    const undecided = undecidedOnly ? 'WHERE mg.id NOT IN (SELECT group_id FROM report_actions)' : '';
    const groups = db.prepare(`
      SELECT mg.*, COALESCE(t.total_size, 0) AS total_size
      FROM match_groups mg
      LEFT JOIN (
        SELECT mgm.group_id, SUM(f.size) AS total_size
        FROM match_group_members mgm JOIN files f ON f.id = mgm.file_id
        GROUP BY mgm.group_id
      ) t ON t.group_id = mg.id
      ${undecided}
      ORDER BY mg.similarity_score DESC, total_size DESC
    `).all() as Array<{
      id: number; strategy: string; representative_fingerprint: string;
      similarity_score: number; created_at: number; details_json: string;
    }>;

    const membersByGroup = new Map<number, Array<Record<string, unknown> & { mgm_id: number }>>();
    const memberRows = db.prepare(`
      SELECT mgm.id as mgm_id, mgm.group_id, mgm.file_id, mgm.quality_score,
             f.path, f.size, f.mtime, f.mime_type, f.scanned_at, f.deleted,
             md.metadata_json, vq.metadata_json AS quality_json, sr.fingerprint
      FROM match_group_members mgm
      JOIN match_groups mg ON mg.id = mgm.group_id
      JOIN files f ON f.id = mgm.file_id
      LEFT JOIN strategy_results sr ON sr.file_id = mgm.file_id AND sr.strategy = mg.strategy
      LEFT JOIN strategy_results md ON md.file_id = mgm.file_id AND md.strategy = 'metadata'
      LEFT JOIN strategy_results vq ON vq.file_id = mgm.file_id AND vq.strategy = 'videoQuality'
      ${undecided}
      ORDER BY mgm.group_id, mgm.quality_score DESC
    `).all() as Array<Record<string, unknown> & { mgm_id: number; group_id: number }>;
    for (const row of memberRows) {
      const list = membersByGroup.get(row.group_id);
      if (list) list.push(row);
      else membersByGroup.set(row.group_id, [row]);
    }

    return groups.map((g) => {
      const members = membersByGroup.get(g.id) ?? [];

      return {
        id: g.id,
        strategy: g.strategy,
        representativeFingerprint: g.representative_fingerprint,
        similarityScore: g.similarity_score,
        createdAt: g.created_at,
        details: JSON.parse(g.details_json || '{}') as GroupDetails,
        members: members.map((m) => ({
          id: m.mgm_id as number,
          groupId: g.id,
          fileId: m.file_id as number,
          qualityScore: m.quality_score as number,
          file: {
            id: m.file_id as number,
            path: toAbs(m.path as string),
            size: m.size as number,
            mtime: m.mtime as number,
            mimeType: m.mime_type as string,
            scannedAt: m.scanned_at as number,
            deleted: (m.deleted as number) === 1,
          },
          metadata: m.metadata_json || m.quality_json
            ? { ...JSON.parse((m.metadata_json as string) || '{}'), ...JSON.parse((m.quality_json as string) || '{}') } as FileMetadata
            : undefined,
          fingerprint: m.fingerprint as string | undefined,
          priorDecision: priorByFileId.get(m.file_id as number),
        })),
      };
    });
  };

  /** Saves (or overwrites) a user's decision for a group. */
  const saveReportAction = (groupId: number, decisions: Record<string, Decision>): void => {
    db.prepare(`
      INSERT INTO report_actions (group_id, decisions_json, decided_at)
      VALUES (?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        decisions_json = excluded.decisions_json,
        decided_at = excluded.decided_at
    `).run(groupId, JSON.stringify(decisions), now());
  };

  /**
   * Returns paths of all non-deleted files marked 'delete' in any decided group.
   * The UI hides already-deleted files and tags already-kept ones, so an explicit
   * delete after seeing the "Previously kept" badge is an informed override.
   */
  /** Files marked 'delete' and still on disk, once each even when several groups mark them. */
  const pendingDeleteRows = (): Array<{ path: string; size: number }> => {
    const rows = db.prepare(`
      SELECT DISTINCT f.path, f.size, f.id as file_id, ra.decisions_json
      FROM report_actions ra
      JOIN match_group_members mgm ON mgm.group_id = ra.group_id
      JOIN files f ON f.id = mgm.file_id
      WHERE f.deleted = 0
    `).all() as Array<{ path: string; size: number; file_id: number; decisions_json: string }>;

    const byPath = new Map<string, number>();
    for (const row of rows) {
      const decisions = JSON.parse(row.decisions_json) as Record<string, Decision>;
      if (decisions[String(row.file_id)] === 'delete') byPath.set(row.path, row.size);
    }
    return [...byPath].map(([path, size]) => ({ path, size }));
  };

  const getPendingDeletes = (): string[] => pendingDeleteRows().map((row) => toAbs(row.path));

  /** How many files Commit would trash and their total size, from the sizes recorded at scan time. */
  const getPendingDeleteSummary = (): { count: number; bytes: number } => {
    const rows = pendingDeleteRows();
    return { count: rows.length, bytes: rows.reduce((sum, row) => sum + row.size, 0) };
  };

  /** Marks a file as deleted by path. Called after successfully moving it to the system trash. */
  const markFileDeletedByPath = (path: string): void => {
    db.prepare('UPDATE files SET deleted = 1, trashed_at = ? WHERE path = ?').run(now(), toRel(path));
  };

  /**
   * Records files found in a trash folder as trashed, for those the database already knows
   * are gone from disk. Recovers commits made before trashed_at existed. Returns how many
   * rows changed.
   */
  const markTrashed = (paths: readonly string[]): number => {
    const stmt = db.prepare('UPDATE files SET trashed_at = ? WHERE path = ? AND deleted = 1 AND trashed_at IS NULL');
    const at = now();
    let changed = 0;
    db.transaction(() => {
      for (const path of paths) changed += stmt.run(at, toRel(path)).changes;
    })();
    return changed;
  };

  /** Files Commit has moved to the trash and their total size, as recorded at scan time. */
  const getTrashedSummary = (): { count: number; bytes: number } => {
    const row = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM files WHERE trashed_at IS NOT NULL')
      .get() as { count: number; bytes: number };
    return { count: row.count, bytes: row.bytes };
  };

  /** Deletes all saved review decisions, returning every group to the undecided queue. */
  const clearReportActions = (): void => {
    db.prepare('DELETE FROM report_actions').run();
  };

  /**
   * Record the root stored paths are relative to, so `report --db <path>` finds the files
   * without being told the root again. Called by scans only.
   */
  const recordRoot = (): void => {
    if (rootDir) db.prepare("INSERT INTO meta (key, value) VALUES ('root', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(rootDir);
  };

  /**
   * Copies cached results from another find-dupes database (an earlier scan of a subfolder or
   * of a parent folder) for files this scan found. `otherRoot` is the root the other
   * database's paths are relative to; `live` maps the absolute paths the walk found to their
   * size and mtime. Only files whose size and mtime still match are taken, and only when this
   * database has no up-to-date record of its own. Returns how many files were imported.
   * Strategy versions come along, so outdated results still re-run.
   */
  const importFrom = (otherDbPath: string, otherRoot: string, live: Map<string, { size: number; mtime: number }>): number => {
    let other: Database.Database;
    try {
      other = new Database(otherDbPath, { readonly: true, fileMustExist: true });
    } catch {
      return 0;
    }
    try {
      const tables = new Set((other.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
      if (!tables.has('files') || !tables.has('strategy_results')) return 0;
      const hasVersion = (other.prepare('PRAGMA table_info(strategy_results)').all() as Array<{ name: string }>).some((c) => c.name === 'version');

      const resultsOf = other.prepare(`SELECT strategy, fingerprint, metadata_json, computed_at, ${hasVersion ? 'version' : '1 AS version'} FROM strategy_results WHERE file_id = ?`);
      const sequencesOf = tables.has('sequences') ? other.prepare('SELECT * FROM sequences WHERE file_id = ?') : undefined;
      const insertResult = db.prepare(`
        INSERT INTO strategy_results (file_id, strategy, fingerprint, metadata_json, computed_at, version)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(file_id, strategy) DO NOTHING`);
      const insertSequence = db.prepare(`
        INSERT INTO sequences (file_id, kind, words_per_sample, duration_ms, times, hashes, flags, extra_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(file_id, kind) DO NOTHING`);

      // Other database's file id → this database's, for files both know in their current state.
      const idMap = new Map<number, number>();
      let imported = 0;
      // One read transaction on the other database: on a network share each statement
      // outside one would take, and wait for, its own lock.
      other.prepare('BEGIN').run();
      const run = db.transaction(() => {
        for (const row of other.prepare('SELECT id, path, size, mtime, mime_type FROM files WHERE deleted = 0').iterate() as IterableIterator<{ id: number; path: string; size: number; mtime: number; mime_type: string }>) {
          const abs = join(otherRoot, row.path);
          const now = live.get(abs);
          if (!now || now.size !== row.size || now.mtime !== row.mtime) continue;
          const own = getFileByPath(abs);
          if (own && own.size === row.size && own.mtime === row.mtime && !own.deleted) {
            idMap.set(row.id, own.id); // up to date here already: ours wins
            continue;
          }
          if (own) invalidateFile(own.id);
          const id = upsertFile({ path: abs, size: row.size, mtime: row.mtime, mimeType: row.mime_type });
          idMap.set(row.id, id);
          for (const r of resultsOf.iterate(row.id) as IterableIterator<{ strategy: string; fingerprint: string; metadata_json: string; computed_at: number; version: number }>) {
            insertResult.run(id, r.strategy, r.fingerprint, r.metadata_json, r.computed_at, r.version);
          }
          for (const s of (sequencesOf?.iterate(row.id) ?? []) as Iterable<SequenceRow>) {
            insertSequence.run(id, s.kind, s.words_per_sample, s.duration_ms, s.times, s.hashes, s.flags, s.extra_json);
          }
          imported++;
        }
        if (tables.has('pair_metrics') && imported > 0) {
          const insertPair = db.prepare(`
            INSERT INTO pair_metrics (reference_file_id, file_id, stamp, metrics_json) VALUES (?, ?, ?, ?)
            ON CONFLICT(reference_file_id, file_id) DO NOTHING`);
          for (const p of other.prepare('SELECT * FROM pair_metrics').iterate() as IterableIterator<{ reference_file_id: number; file_id: number; stamp: string; metrics_json: string }>) {
            const ref = idMap.get(p.reference_file_id);
            const fid = idMap.get(p.file_id);
            if (ref === undefined || fid === undefined) continue;
            // The measurement names its files by id: rewrite them to this database's.
            const metrics = { ...(JSON.parse(p.metrics_json) as PairMetrics), referenceFileId: ref, fileId: fid };
            insertPair.run(ref, fid, p.stamp, JSON.stringify(metrics));
          }
        }
      });
      run();
      return imported;
    } finally {
      if (other.inTransaction) other.prepare('COMMIT').run();
      other.close();
    }
  };

  const close = () => db.close();

  return {
    upsertFile, getFileByPath, getFileById, getAllFiles, invalidateFile, markDeletedExcept,
    upsertStrategyResult, getStrategyResult, getAllStrategyResults,
    upsertSequence, getSequence, iterateSequences, getPairMetrics, getAllPairMetrics, upsertPairMetrics,
    clearMatchGroupsForStrategy, insertMatchGroup, insertMatchGroupMember,
    getGroupsWithMembers, saveReportAction, getPendingDeletes, getPendingDeleteSummary, getTrashedSummary, markTrashed, markFileDeletedByPath, clearReportActions, recordRoot, importFrom, getCacheIndex, transaction, countGroups, close,
    dbPath,
  };
};
