import { createReadStream, rmSync, unlinkSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, join } from 'node:path';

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
   * Space is reserved in call order, so call in the order the copies will be used.
   * Null when the file alone is bigger than the budget: read it in place instead.
   */
  stage: (srcPath: string, size: number) => Promise<StagedFile | null>;
  /** Removes the session folder and everything left in it. */
  close: () => Promise<void>;
  /** Synchronous `close`, for process exit handlers. */
  closeSync: () => void;
  /**
   * Bytes copied so far, and the time during which at least one copy was running: their
   * ratio is the copy speed, unaffected by time the copier spent waiting for room.
   */
  stats: () => { copiedBytes: number; copyingMs: number };
};

export type StagerOptions = {
  /** Parent folder for the session folder. Created if missing; its other contents are left alone. */
  dir: string;
  /** Most bytes staged at once. */
  maxBytes: number;
  /** Read size when hashing the local copy. */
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

/**
 * Copies with the system's own file copy (copyfile on macOS, CopyFileW on Windows,
 * copy_file_range on Linux), which keeps several reads in flight: as fast as `cp`, where
 * reading one chunk at a time from an SMB share ran at a tenth of the link speed. The local
 * copy is then hashed, at SSD speed.
 */
const copyAndHash = async (srcPath: string, dest: string, chunkBytes: number): Promise<string> => {
  await copyFile(srcPath, dest);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(dest, { highWaterMark: chunkBytes })) hash.update(chunk as Buffer);
  return hash.digest('hex');
};

/**
 * Network shares are slow to read the way the strategies read: ffmpeg and fpcalc each read
 * the whole file again, in small requests that each pay a network round trip. A stager copies
 * each file once to a local folder and hashes the copy, so `exactHash` needs no read of the
 * original at all. The strategies then run on the local copy.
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
  let copiedBytes = 0;
  let active = 0; // copies running, small ones included
  let copyingMs = 0;
  let busySince = 0;
  // Tickets make space reservations first come, first served.
  let nextTicket = 0;
  let serving = 0;
  const waiters: Array<() => void> = [];
  /** Wakes every waiter to re-check its condition; cheap at the handful of workers a scan runs. */
  const wake = () => waiters.splice(0).forEach((w) => w());
  const until = async (ready: () => boolean) => {
    while (!ready()) await new Promise<void>((r) => waiters.push(r));
  };

  const stage = async (srcPath: string, size: number): Promise<StagedFile | null> => {
    if (size > maxBytes) return null;
    // Reserve space in call order: a later file must not take space an earlier one is waiting
    // for. Then big files wait for a copy slot; small ones copy straight away.
    const ticket = nextTicket++;
    await until(() => serving === ticket && usedBytes + size <= maxBytes);
    usedBytes += size;
    serving++;
    wake();
    const queued = size > smallBytes;
    if (queued) {
      await until(() => copying < concurrentCopies);
      copying++;
    }
    const dest = join(sessionDir, `${++counter}${extname(srcPath).toLowerCase()}`);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { unlinkSync(dest); } catch { /* already gone */ }
      usedBytes -= size;
      wake();
    };
    if (active++ === 0) busySince = Date.now();
    try {
      const sha256 = await copy(srcPath, dest, chunkBytes);
      copiedBytes += size;
      return { path: dest, sha256, release };
    } catch (err) {
      release();
      throw err;
    } finally {
      if (--active === 0) copyingMs += Date.now() - busySince;
      if (queued) copying--;
      wake();
    }
  };

  return {
    sessionDir,
    stage,
    close: () => rm(sessionDir, { recursive: true, force: true }),
    closeSync: () => rmSync(sessionDir, { recursive: true, force: true }),
    stats: () => ({ copiedBytes, copyingMs: copyingMs + (active > 0 ? Date.now() - busySince : 0) }),
  };
};
