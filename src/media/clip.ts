/**
 * CLIP image embeddings (ViT-B/32, quantized ONNX) for semantic video matching.
 *
 * Perceptual hashes only survive re-encoding, scaling and cropping. CLIP embeddings describe
 * what is in the picture, so they also survive colour grading, overlays and logos,
 * watermarks, mirroring, re-framing and moderate edits. Each embedding is reduced to a 64-bit
 * SimHash (signs of 64 fixed random projections): cosine-similar embeddings get hashes a few
 * bits apart, so semantic sequences use the same index and alignment as video pHashes.
 *
 * The model (~89 MB) is downloaded once into ~/.cache/find-dupes/models from a pinned
 * Hugging Face revision and checked against its SHA-256.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CLIP_MODEL = {
  name: 'clip-vit-base-patch32-vision-quantized.onnx',
  url: 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523/onnx/vision_model_quantized.onnx',
  sha256: '583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299',
  bytes: 89_117_001,
};

export const CLIP_SIZE = 224;
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
export const EMBEDDING_DIM = 512;

export const defaultModelDir = () => join(homedir(), '.cache', 'find-dupes', 'models');

const sha256File = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

/**
 * Path to the verified model file, downloading it first if needed. A `.verified` marker
 * records a successful checksum so later runs only compare the size.
 */
export const ensureClipModel = async (
  dir = defaultModelDir(),
  fetchImpl: typeof fetch = fetch,
  log: (msg: string) => void = () => {},
): Promise<string> => {
  const path = join(dir, CLIP_MODEL.name);
  const marker = `${path}.verified`;
  if (existsSync(path) && existsSync(marker) && statSync(path).size === CLIP_MODEL.bytes) return path;
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path) || statSync(path).size !== CLIP_MODEL.bytes) {
    log(`Downloading CLIP model (${Math.round(CLIP_MODEL.bytes / 1e6)} MB) to ${dir}…`);
    const res = await fetchImpl(CLIP_MODEL.url);
    if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
    const tmp = `${path}.part`;
    writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    renameSync(tmp, path);
  }
  const digest = await sha256File(path);
  if (digest !== CLIP_MODEL.sha256) {
    rmSync(path, { force: true });
    throw new Error(`model checksum mismatch (got ${digest}); deleted, will re-download next time`);
  }
  writeFileSync(marker, CLIP_MODEL.sha256);
  return path;
};

/** RGB24 frames (CLIP_SIZE × CLIP_SIZE) → normalized NCHW float tensor data. */
export const toPixelValues = (frames: Uint8Array[]): Float32Array => {
  const plane = CLIP_SIZE * CLIP_SIZE;
  const out = new Float32Array(frames.length * 3 * plane);
  frames.forEach((f, n) => {
    const base = n * 3 * plane;
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++) out[base + c * plane + i] = (f[i * 3 + c] / 255 - MEAN[c]) / STD[c];
    }
  });
  return out;
};

export type Embedder = (frames: Uint8Array[]) => Promise<Float32Array[]>;

/**
 * Embedder backed by onnxruntime. Runs are serialized: parallel scan jobs would otherwise
 * each spin up a full set of inference threads and fight over the CPU.
 */
export const createClipEmbedder = (modelPath: string, { batch = 16, threads = 4 } = {}): Embedder => {
  let sessionP: Promise<import('onnxruntime-node').InferenceSession> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const session = async () => {
    const ort = await import('onnxruntime-node');
    sessionP ??= ort.InferenceSession.create(modelPath, { intraOpNumThreads: threads, graphOptimizationLevel: 'all' });
    return { ort, s: await sessionP };
  };
  return async (frames) => {
    const run = async () => {
      const { ort, s } = await session();
      const out: Float32Array[] = [];
      for (let i = 0; i < frames.length; i += batch) {
        const chunk = frames.slice(i, i + batch);
        const input = new ort.Tensor('float32', toPixelValues(chunk), [chunk.length, 3, CLIP_SIZE, CLIP_SIZE]);
        const result = await s.run({ [s.inputNames[0]]: input });
        const emb = (result.image_embeds ?? result[s.outputNames[0]]).data as Float32Array;
        const dim = emb.length / chunk.length;
        for (let k = 0; k < chunk.length; k++) out.push(emb.slice(k * dim, (k + 1) * dim));
      }
      return out;
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  };
};

/** 64 fixed random unit-variance hyperplanes in R^512 (seeded, Box–Muller). */
const PLANES = (() => {
  let s = 0x0c11b;
  const u = () => (s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0) / 2 ** 32 + 1e-12;
  const p = new Float32Array(64 * EMBEDDING_DIM);
  for (let i = 0; i < p.length; i++) p[i] = Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
  return p;
})();

/** SimHash of an embedding: bit k = sign of its projection on plane k. Returns [hi, lo]. */
export const simHash = (embedding: Float32Array): [number, number] => {
  let hi = 0;
  let lo = 0;
  const dim = Math.min(EMBEDDING_DIM, embedding.length);
  for (let k = 0; k < 64; k++) {
    let dot = 0;
    const off = k * EMBEDDING_DIM;
    for (let i = 0; i < dim; i++) dot += PLANES[off + i] * embedding[i];
    if (dot > 0) {
      if (k < 32) lo |= 1 << k;
      else hi |= 1 << (k - 32);
    }
  }
  return [hi >>> 0, lo >>> 0];
};
