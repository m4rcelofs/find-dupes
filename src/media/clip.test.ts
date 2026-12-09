import { it, expect, describe } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simHash, toPixelValues, ensureClipModel, createClipEmbedder, defaultModelDir, CLIP_MODEL, CLIP_SIZE, EMBEDDING_DIM } from './clip.js';
import { hamming64 } from './frameHash.js';

const vec = (seed: number) => {
  let s = seed;
  return Float32Array.from({ length: EMBEDDING_DIM }, () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32) - 0.5);
};

describe('simHash', () => {
  it('keeps similar embeddings close and unrelated ones apart', () => {
    const a = vec(1);
    const near = Float32Array.from(a, (v, i) => v + (vec(2)[i]) * 0.15);
    const far = vec(3);
    const [ah, al] = simHash(a);
    const [nh, nl] = simHash(near);
    const [fh, fl] = simHash(far);
    expect(hamming64(ah, al, nh, nl)).toBeLessThan(12);
    expect(hamming64(ah, al, fh, fl)).toBeGreaterThan(20);
  });

  it('is scale-invariant', () => {
    const a = vec(4);
    expect(simHash(a)).toEqual(simHash(Float32Array.from(a, (v) => v * 3)));
  });
});

it('normalizes RGB frames into NCHW with CLIP mean and std', () => {
  const f = new Uint8Array(CLIP_SIZE * CLIP_SIZE * 3).fill(255);
  const t = toPixelValues([f]);
  expect(t.length).toBe(3 * CLIP_SIZE * CLIP_SIZE);
  expect(t[0]).toBeCloseTo((1 - 0.48145466) / 0.26862954, 4);
  expect(t[2 * CLIP_SIZE * CLIP_SIZE]).toBeCloseTo((1 - 0.40821073) / 0.27577711, 4);
});

describe('ensureClipModel', () => {
  it('rejects and deletes a download with the wrong checksum', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-model-'));
    const fakeFetch = (async () => new Response(new Uint8Array(CLIP_MODEL.bytes))) as unknown as typeof fetch;
    await expect(ensureClipModel(dir, fakeFetch)).rejects.toThrow(/checksum mismatch/);
    expect(existsSync(join(dir, CLIP_MODEL.name))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports HTTP failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-model-'));
    const failing = (async () => new Response('no', { status: 503 })) as unknown as typeof fetch;
    await expect(ensureClipModel(dir, failing)).rejects.toThrow(/HTTP 503/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('trusts a verified file of the right size without downloading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-model-'));
    const path = join(dir, CLIP_MODEL.name);
    writeFileSync(path, new Uint8Array(CLIP_MODEL.bytes));
    writeFileSync(`${path}.verified`, CLIP_MODEL.sha256);
    const noFetch = (async () => { throw new Error('should not fetch'); }) as unknown as typeof fetch;
    expect(await ensureClipModel(dir, noFetch)).toBe(path);
    rmSync(dir, { recursive: true, force: true });
  });
});

const modelPath = join(defaultModelDir(), CLIP_MODEL.name);
describe.skipIf(!existsSync(`${modelPath}.verified`))('CLIP model (installed)', () => {
  it('embeds a picture close to a recoloured copy and far from a different picture', async () => {
    const embed = createClipEmbedder(modelPath);
    const picture = (fn: (x: number, y: number) => [number, number, number]) => {
      const f = new Uint8Array(CLIP_SIZE * CLIP_SIZE * 3);
      for (let y = 0; y < CLIP_SIZE; y++) for (let x = 0; x < CLIP_SIZE; x++) f.set(fn(x, y), (y * CLIP_SIZE + x) * 3);
      return f;
    };
    const stripes = picture((x) => (Math.floor(x / 16) % 2 ? [220, 40, 40] : [30, 30, 200]));
    const stripesRecoloured = picture((x) => (Math.floor(x / 16) % 2 ? [200, 200, 40] : [20, 120, 60]));
    const disc = picture((x, y) => (Math.hypot(x - 112, y - 112) < 60 ? [250, 250, 250] : [10, 10, 10]));
    const [a, b, c] = (await embed([stripes, stripesRecoloured, disc])).map(simHash);
    expect(hamming64(a[0], a[1], b[0], b[1])).toBeLessThan(hamming64(a[0], a[1], c[0], c[1]));
  }, 60_000);
});
