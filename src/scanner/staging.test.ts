import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { createStager, STAGING_PREFIX } from './staging.js';

let work: string;
let src: string;
let stageRoot: string;

const file = (name: string, bytes: number) => {
  const path = join(src, name);
  writeFileSync(path, Buffer.alloc(bytes, name));
  return path;
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'staging-test-'));
  src = join(work, 'src');
  stageRoot = join(work, 'stage');
  mkdirSync(src);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe('createStager', () => {
  it('copies a file locally, hashing it on the way, and deletes the copy on release', async () => {
    const original = file('film.mkv', 3_000_000);
    const stager = await createStager({ dir: stageRoot, maxBytes: 10_000_000, chunkBytes: 1_000_000 });
    const staged = await stager.stage(original, 3_000_000);
    expect(staged).not.toBeNull();
    expect(staged!.path.startsWith(stager.sessionDir)).toBe(true);
    expect(extname(staged!.path)).toBe('.mkv');
    expect(readFileSync(staged!.path).equals(readFileSync(original))).toBe(true);
    expect(staged!.sha256).toBe(createHash('sha256').update(readFileSync(original)).digest('hex'));
    staged!.release();
    expect(existsSync(staged!.path)).toBe(false);
    await stager.close();
  });

  it('leaves files bigger than the budget to be read in place', async () => {
    const original = file('huge.mp4', 2000);
    const stager = await createStager({ dir: stageRoot, maxBytes: 1000 });
    expect(await stager.stage(original, 2000)).toBeNull();
    await stager.close();
  });

  it('waits for space in the budget before copying more', async () => {
    const a = file('a.mp4', 600);
    const b = file('b.mp4', 600);
    const stager = await createStager({ dir: stageRoot, maxBytes: 1000 });
    const first = await stager.stage(a, 600);
    let secondDone = false;
    const second = stager.stage(b, 600).then((s) => { secondDone = true; return s; });
    await new Promise((r) => setTimeout(r, 30));
    expect(secondDone).toBe(false);
    first!.release();
    const s2 = await second;
    expect(s2).not.toBeNull();
    s2!.release();
    await stager.close();
  });

  it('removes its own folder on close, and leftovers of killed scans on start, but nothing else', async () => {
    mkdirSync(join(stageRoot, `${STAGING_PREFIX}stale`), { recursive: true });
    writeFileSync(join(stageRoot, `${STAGING_PREFIX}stale`, 'x.mp4'), 'x');
    mkdirSync(join(stageRoot, 'my-stuff'));
    writeFileSync(join(stageRoot, 'keep.txt'), 'mine');

    const stager = await createStager({ dir: stageRoot, maxBytes: 1000 });
    expect(readdirSync(stageRoot).sort()).toEqual(['keep.txt', 'my-stuff', stager.sessionDir.split('/').pop()!].sort());
    await stager.stage(file('a.mp4', 10), 10);
    await stager.close();
    expect(readdirSync(stageRoot).sort()).toEqual(['keep.txt', 'my-stuff']);
  });

  it('rejects a copy that fails, freeing its share of the budget', async () => {
    const stager = await createStager({ dir: stageRoot, maxBytes: 1000 });
    await expect(stager.stage(join(src, 'missing.mp4'), 900)).rejects.toThrow();
    const ok = await stager.stage(file('a.mp4', 900), 900);
    expect(ok).not.toBeNull();
    ok!.release();
    await stager.close();
  });
});

describe('small files', () => {
  it('copy without waiting behind big copies', async () => {
    let finishBig!: () => void;
    const copy = async (srcPath: string, dest: string) => {
      if (srcPath.endsWith('big.mkv')) await new Promise<void>((r) => { finishBig = r; });
      writeFileSync(dest, 'x');
      return 'hash';
    };
    const stager = await createStager({ dir: stageRoot, maxBytes: 10_000_000_000, concurrentCopies: 1, smallBytes: 1_000_000, copy });
    const big = stager.stage(join(src, 'big.mkv'), 5_000_000_000);
    const small = await stager.stage(join(src, 'photo.jpg'), 300_000);
    expect(small).not.toBeNull();
    small!.release();
    // A second big file still waits for the slot.
    let secondBigDone = false;
    const big2 = stager.stage(join(src, 'big2.mkv'), 2_000_000_000).then((s) => { secondBigDone = true; return s; });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondBigDone).toBe(false);
    finishBig();
    (await big)!.release();
    (await big2)!.release();
    await stager.close();
  });
});

describe('ordering', () => {
  it('reserves space in request order, so a later file cannot take space an earlier one waits for', async () => {
    const order: string[] = [];
    const copy = async (srcPath: string, dest: string) => { order.push(srcPath.split('/').pop()!); writeFileSync(dest, 'x'); return 'h'; };
    const stager = await createStager({ dir: stageRoot, maxBytes: 1000, smallBytes: 100, copy });
    const first = await stager.stage(join(src, 'held.mkv'), 800);
    const big = stager.stage(join(src, 'big.mkv'), 900); // must wait for `first`
    const small = stager.stage(join(src, 'small.jpg'), 50); // fits now, but is behind `big`
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['held.mkv']);
    first!.release();
    (await big)!.release();
    (await small)!.release();
    expect(order).toEqual(['held.mkv', 'big.mkv', 'small.jpg']);
    await stager.close();
  });
});

describe('stats', () => {
  it('counts bytes copied and only the time spent copying', async () => {
    const copy = async (_src: string, dest: string) => { await new Promise((r) => setTimeout(r, 40)); writeFileSync(dest, 'x'); return 'h'; };
    const stager = await createStager({ dir: stageRoot, maxBytes: 10_000, copy });
    expect(stager.stats()).toEqual({ copiedBytes: 0, copyingMs: 0 });
    const [a, b] = await Promise.all([stager.stage(join(src, 'a.mp4'), 300), stager.stage(join(src, 'b.mp4'), 200)]);
    await new Promise((r) => setTimeout(r, 60)); // idle: not counted
    const { copiedBytes, copyingMs } = stager.stats();
    expect(copiedBytes).toBe(500);
    // The two copies overlapped: about 40 ms of copying, not 80, and not the idle 60.
    expect(copyingMs).toBeGreaterThanOrEqual(35);
    expect(copyingMs).toBeLessThan(75);
    a!.release();
    b!.release();
    await stager.close();
  });
});
