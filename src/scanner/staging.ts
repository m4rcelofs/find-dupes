import { createReadStream, createWriteStream, rmSync, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Every scan stages into its own `<dir>/find-dupes-staging-XXXXXX`; only these are ever removed. */
export const STAGING_PREFIX = 'find-dupes-staging-';

export type StagedFile = {
  /** The local copy to analyse. */
  path: string;
  /** SHA-256 of the content, computed during the copy. */
  sha256: string;
  /** Deletes the copy and frees its share of the budget. Safe to call twice. */
  release: () => void;
};

export type Stager = {
  sessionDir: string;
  /**
   * Copies `srcPath` into the session folder, waiting until `size` fits in the budget.
   * Null when the file alone is bigger than the budget: read it in place instead.
   */
  stage: (srcPath: string, size: number) => Promise<StagedFile | null>;
  /** Removes the session folder and everything left in it. */
  close: () => Promise<void>;
  /** Synchronous `close`, for process exit handlers. */
  closeSync: () => void;
};

export type StagerOptions = {
  /** Parent folder for the session folder. Created if missing; its other contents are left alone. */
  dir: string;
  /** Most bytes staged at once. */
  maxBytes: number;
  /** Read size. Large sequential reads are what network shares serve fastest. */
  chunkBytes?: number;
  /** Copies of big files running at once. A couple keeps the link busy without making the NAS seek between many files. */
  concurrentCopies?: number;
  /**
   * Files up to this size skip the copy queue (they still count against `maxBytes`): a photo
   * takes a moment to copy and must not wait minutes behind two multi-GB videos.
   */
  smallBytes?: number;
  /** Copies `srcPath` to `dest` and returns its SHA-256. Test seam. */
  copy?: (srcPath: string, dest: string, chunkBytes: number) => Promise<string>;
};

/** Reads `srcPath` sequentially in `chunkBytes` reads, writing it to `dest` and hashing it on the way. */
const copyAndHash = async (srcPath: string, dest: string, chunkBytes: number): Promise<string> => {
  const hash = createHash('sha256');
  await pipeline(
    createReadStream(srcPath, { highWaterMark: chunkBytes }),
    new Transform({ transform(chunk: Buffer, _enc, cb) { hash.update(chunk); cb(null, chunk); } }),
    createWriteStream(dest),
  );
  return hash.digest('hex');
};

/**
 * Network shares are slow to read the way the strategies read: ffmpeg and fpcalc each read
 * the whole file again, in small requests that each pay a network round trip. A stager reads
 * each file once, in large sequential chunks, to a local folder, and hashes it on the way so
 * `exactHash` needs no read at all. The strategies then run on the local copy.
 */
export const createStager = async ({
  dir, maxBytes, chunkBytes = 8 * 1024 * 1024, concurrentCopies = 2, smallBytes = 64 * 1024 * 1024, copy = copyAndHash,
}: StagerOptions): Promise<Stager> => {
  await mkdir(dir, { recursive: true });
  // Leftovers of scans that were killed before they could clean up.
  for (const name of await readdir(dir)) {
    if (name.startsWith(STAGING_PREFIX)) await rm(join(dir, name), { recursive: true, force: true });
  }
  const sessionDir = await mkdtemp(join(dir, STAGING_PREFIX));

  let usedBytes = 0;
  let copying = 0;
  let counter = 0;
  const waiters: Array<() => void> = [];
  /** Wakes every waiter to re-check its condition; cheap at the handful of workers a scan runs. */
  const wake = () => waiters.splice(0).forEach((w) => w());
  const until = async (ready: () => boolean) => {
    while (!ready()) await new Promise<void>((r) => waiters.push(r));
  };

  const stage = async (srcPath: string, size: number): Promise<StagedFile | null> => {
    if (size > maxBytes) return null;
    const queued = size > smallBytes;
    await until(() => usedBytes + size <= maxBytes && (!queued || copying < concurrentCopies));
    usedBytes += size;
    if (queued) copying++;
    const dest = join(sessionDir, `${++counter}${extname(srcPath).toLowerCase()}`);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { unlinkSync(dest); } catch { /* already gone */ }
      usedBytes -= size;
      wake();
    };
    try {
      return { path: dest, sha256: await copy(srcPath, dest, chunkBytes), release };
    } catch (err) {
      release();
      throw err;
    } finally {
      if (queued) copying--;
      wake();
    }
  };

  return {
    sessionDir,
    stage,
    close: () => rm(sessionDir, { recursive: true, force: true }),
    closeSync: () => rmSync(sessionDir, { recursive: true, force: true }),
  };
};
