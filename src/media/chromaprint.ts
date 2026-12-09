import { runProcess, mediaTimeoutMs } from '../util/process.js';

/** Seconds between consecutive Chromaprint values (4096-sample frames, 2/3 overlap, at 11025 Hz). */
export const CHROMAPRINT_STEP_SECONDS = 1365.333 / 11025;

/** Full-length raw Chromaprint fingerprint as unsigned 32-bit values. */
export type RawChromaprint = Uint32Array;

export type FpcalcFn = (path: string, durationSec?: number) => Promise<RawChromaprint>;

/** Parse `fpcalc -raw` output. Values may be signed or unsigned; both map to the same uint32. */
export const parseFpcalcRaw = (stdout: string, path = ''): RawChromaprint => {
  const match = stdout.match(/^FINGERPRINT=(.*)$/m);
  if (!match) throw new Error(`fpcalc produced unexpected output for ${path}`);
  const body = match[1].trim();
  if (!body) return new Uint32Array(0);
  return Uint32Array.from(body.split(','), (s) => Number.parseInt(s, 10) >>> 0);
};

/**
 * Fingerprints the whole audio track (`-length 0`; fpcalc's default stops at 120 s).
 * Shared through the media context so `audioFingerprint` and `audioSequence` decode once.
 */
export const runFpcalcFull: FpcalcFn = async (path, durationSec) => {
  const { stdout } = await runProcess('fpcalc', ['-raw', '-length', '0', path], {
    timeoutMs: mediaTimeoutMs(durationSec, 40),
  });
  return parseFpcalcRaw(stdout.toString('utf8'), path);
};
