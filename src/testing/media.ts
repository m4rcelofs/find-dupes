/**
 * Synthetic test media, generated with the bundled ffmpeg. Used by integration tests and by
 * `scripts/generateVideoCorpus.mjs`. Nothing here touches real user files.
 *
 * A "film" is a run of scenes, each from a different lavfi generator (fractal zooms, cellular
 * automata, gradients, test patterns), so frames differ between scenes and stay similar
 * within one, like real footage. The soundtrack is a seeded random melody: tonal audio
 * gives Chromaprint stable features, unlike noise.
 */
import { writeFileSync } from 'node:fs';
import { FFMPEG } from '../media/tools.js';
import { runProcess } from '../util/process.js';

const rng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0) / 2 ** 32);
};

/** Mono 16-bit WAV with a random melody of short chords. */
export const writeMelodyWav = (path: string, seconds: number, seed: number, sampleRate = 22050): void => {
  const r = rng(seed);
  const n = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(n * 2);
  let t = 0;
  while (t < n) {
    const len = Math.round((0.18 + r() * 0.45) * sampleRate);
    const base = 110 * 2 ** (Math.floor(r() * 36) / 12);
    const freqs = [base, base * 2 ** (Math.floor(r() * 7 + 3) / 12), base * 2 ** (Math.floor(r() * 5 + 8) / 12)];
    const amp = 0.15 + r() * 0.15;
    for (let i = 0; i < len && t + i < n; i++) {
      const env = Math.min(1, i / 200, (len - i) / 200);
      let v = 0;
      for (const f of freqs) v += Math.sin((2 * Math.PI * f * (t + i)) / sampleRate);
      v = (v / freqs.length) * amp * env + (r() - 0.5) * 0.01;
      data.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), (t + i) * 2);
    }
    t += len;
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
};

/**
 * lavfi source expression for scene `i` of a film seeded with `seed`.
 *
 * Most scenes are a slow camera move (pan, or pan plus zoom) across a still picture made by
 * one of lavfi's generators, because that is how real shots behave: the picture drifts a few
 * pixels per frame rather than changing completely. One scene in nine is `testsrc2`, whose
 * moving patterns change much faster than real footage, as a high-motion stress case.
 */
export const sceneSource = (i: number, seed: number, w: number, h: number, rate: number, seconds: number): string => {
  const r = rng(seed * 1000 + i);
  // Eight kinds in nine are camera moves over a still; the ninth is high-motion testsrc2.
  const roll = Math.floor(r() * 9);
  const kind = roll === 8 ? 4 : roll % 4;
  // The still is larger than the frame so the camera has room to move.
  const W = Math.round(w * 1.6 / 2) * 2;
  const H = Math.round(h * 1.4 / 2) * 2;
  const color = () => Math.floor(r() * 0xffffff).toString(16).padStart(6, '0');
  let still: string;
  switch (kind) {
    case 0:
      still = `mandelbrot=size=${W}x${H}:rate=1:start_x=${(-0.75 + r() * 0.3).toFixed(4)}:start_y=${(0.1 + r() * 0.2).toFixed(4)}:start_scale=${(0.3 + r() * 1.5).toFixed(2)}`;
      break;
    case 1:
      // Rendered tiny and blown up: large shapes, like real objects, not pixel noise.
      still = `life=size=32x20:rate=1:seed=${Math.floor(r() * 1e6)}:ratio=0.35:life_color=#${color()}:death_color=#${color()},scale=${W}:${H}:flags=neighbor`;
      break;
    case 2:
      still = `cellauto=size=40x25:rate=1:rule=${[18, 30, 90, 110, 150][Math.floor(r() * 5)]}:seed=${Math.floor(r() * 1e6)}:scroll=0,scale=${W}:${H}:flags=neighbor`;
      break;
    case 3:
      still = `gradients=size=${W}x${H}:rate=1:seed=${Math.floor(r() * 1e6)}:speed=0.00001:nb_colors=${3 + Math.floor(r() * 4)}`;
      break;
    default:
      return `testsrc2=size=${w}x${h}:rate=${rate},format=yuv420p,hue=h=${Math.floor(r() * 360)}:s=${(0.6 + r() * 0.8).toFixed(2)},setsar=1`;
  }
  // Pan from one part of the still to another over the scene; sometimes push in as well.
  const [x0, x1, y0, y1] = [r(), r(), r(), r()];
  const frames = Math.round(seconds * rate);
  const z = r() < 0.4 ? `1+0.5*on/${frames}` : '1';
  const pos = (a: number, b: number, size: string) => `(${size}-${size}/zoom)*(${a.toFixed(3)}+(${(b - a).toFixed(3)})*on/${frames})`;
  // zoompan's own output is a fixed w/zoom window of the still: always 1.6x/1.4x the frame
  // at zoom 1, so the camera moves across the picture, scaled to the frame size.
  const pan = `zoompan=z='${z}':x='${pos(x0, x1, 'iw')}':y='${pos(y0, y1, 'ih')}':d=1:s=${w}x${h}:fps=${rate}`;
  return `${still},trim=end_frame=1,loop=loop=-1:size=1,setpts=N/${rate}/TB,format=yuv420p,`
    + `hue=h=${Math.floor(r() * 360)}:s=${(0.6 + r() * 0.8).toFixed(2)},${pan},setsar=1`;
};

export type FilmOptions = {
  scenes: number[];
  seed: number;
  width?: number;
  height?: number;
  rate?: number;
  /** Separate seed for the soundtrack; defaults to `seed`. */
  audioSeed?: number;
  /** Omit the soundtrack entirely. */
  silent?: boolean;
};

/** Render a multi-scene film with a melodic soundtrack (lossless-ish intermediate, all-keyframe x264). */
export const renderFilm = async (out: string, wavDir: string, o: FilmOptions): Promise<void> => {
  const { width = 640, height = 360, rate = 24 } = o;
  const total = o.scenes.reduce((a, b) => a + b, 0);
  const inputs: string[] = [];
  o.scenes.forEach((sec, i) => inputs.push('-f', 'lavfi', '-t', String(sec), '-i', sceneSource(i, o.seed, width, height, rate, sec)));
  const wav = `${wavDir}/melody-${o.audioSeed ?? o.seed}-${total}.wav`;
  if (!o.silent) {
    writeMelodyWav(wav, total, o.audioSeed ?? o.seed);
    inputs.push('-i', wav);
  }
  const concat = `${o.scenes.map((_, i) => `[${i}:v]`).join('')}concat=n=${o.scenes.length}:v=1:a=0[v]`;
  await runProcess(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y', ...inputs,
    '-filter_complex', concat, '-map', '[v]',
    ...(o.silent ? [] : ['-map', `${o.scenes.length}:a`, '-c:a', 'aac', '-b:a', '192k']),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-g', String(rate * 2), '-pix_fmt', 'yuv420p',
    '-t', String(total), out,
  ], { timeoutMs: 20 * 60_000 });
};

export type VariantOptions = {
  /** Video filter chain, e.g. "scale=1280:720" or "hflip". */
  vf?: string;
  /** Start offset (seconds) and length, to cut a part out. */
  ss?: number;
  t?: number;
  codec?: 'libx264' | 'libx265' | 'libvpx-vp9';
  crf?: number;
  /** Keyframe interval in frames; also enables scene-cut keyframes for x264. */
  gop?: number;
  /** Replace the soundtrack with this audio file, or drop it. */
  audio?: string | 'none';
};

/** Re-encode (part of) a video the way a copy found in the wild might have been made. */
export const makeVariant = async (input: string, out: string, v: VariantOptions = {}): Promise<void> => {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (v.ss !== undefined) args.push('-ss', String(v.ss));
  args.push('-i', input);
  if (v.audio && v.audio !== 'none') args.push('-i', v.audio);
  if (v.t !== undefined) args.push('-t', String(v.t));
  args.push('-map', '0:v:0');
  if (v.audio === 'none') args.push('-an');
  else if (v.audio) args.push('-map', '1:a:0', '-shortest');
  else args.push('-map', '0:a?');
  if (v.vf) args.push('-vf', v.vf);
  const codec = v.codec ?? 'libx264';
  args.push('-c:v', codec, '-crf', String(v.crf ?? 23), '-pix_fmt', 'yuv420p');
  if (codec === 'libx264') args.push('-preset', 'veryfast');
  if (codec === 'libx265') args.push('-preset', 'ultrafast', '-tag:v', 'hvc1', '-x265-params', 'log-level=error');
  if (codec === 'libvpx-vp9') args.push('-b:v', '0', '-deadline', 'realtime', '-cpu-used', '8');
  if (v.gop) args.push('-g', String(v.gop));
  args.push('-c:a', codec === 'libvpx-vp9' ? 'libopus' : 'aac', out);
  await runProcess(FFMPEG, args, { timeoutMs: 30 * 60_000 });
};

/** Join clips end to end (re-encoding, so inputs may differ in size or codec). */
export const concatClips = async (inputs: string[], out: string, width = 640, height = 360): Promise<void> => {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const i of inputs) args.push('-i', i);
  const parts = inputs.map((_, i) => `[${i}:v]scale=${width}:${height},setsar=1,fps=24[v${i}];[${i}:a]aresample=44100[a${i}]`).join(';');
  const joined = inputs.map((_, i) => `[v${i}][a${i}]`).join('');
  args.push('-filter_complex', `${parts};${joined}concat=n=${inputs.length}:v=1:a=1[v][a]`, '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out);
  await runProcess(FFMPEG, args, { timeoutMs: 30 * 60_000 });
};
