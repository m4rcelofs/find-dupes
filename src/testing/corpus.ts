/**
 * A synthetic video library with known relations, for end-to-end tests and tuning.
 * Every file is generated from lavfi sources; see `media.ts`.
 *
 *   film.mp4            150 s, 640×360 (keyframe-sampled: over 2 minutes)
 *   film_720p.mp4       re-encode at 1280×720, sparse keyframes (GOP 250)   → duplicate
 *   film_hevc.mkv       HEVC re-encode                                      → duplicate
 *   film_letterbox.mp4  squeezed into 640×270 with black bars               → duplicate
 *   film_fake1080.mp4   upscaled to 1920×1080                               → duplicate, upscale flagged
 *   film_mirror.mp4     flipped left-to-right                               → duplicate, mirrored
 *   film_newaudio.mp4   same picture, different soundtrack                  → video duplicate only
 *   film_trim.mp4       12 s – 132 s of the film                            → contained in film
 *   clip_30s.mp4        60 s – 90 s                                         → contained in film
 *   clip_mirror.mp4     90 s – 110 s, mirrored                              → contained in film, mirrored
 *   clip_2s.mp4         40 s – 42 s                                         → contained in film
 *   other.mp4           unrelated 150 s film
 *   compilation.mp4     film 30–50 s + other 10–30 s                        → overlaps film and other
 *   episode_1..6.mp4    shared 20 s intro + unique 60 s each                → intro ignored, no relations
 *   episode_1_copy.mp4  re-encode of episode 1                              → duplicate of episode 1
 */
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { renderFilm, makeVariant, concatClips } from './media.js';

export type Expectation =
  | { kind: 'duplicate'; strategy: 'videoSequence' | 'audioSequence'; files: string[]; mirrored?: string[] }
  | { kind: 'contains'; strategy: 'sharedVideoParts' | 'sharedAudioParts'; container: string; part: string; atSeconds: number; mirrored?: boolean }
  | { kind: 'overlap'; strategy: 'sharedVideoParts' | 'sharedAudioParts'; files: [string, string] }
  | { kind: 'unrelated'; files: string[] }
  | { kind: 'upscaled'; file: string };

const SCENES = [14, 16, 12, 18, 15, 13, 17, 14, 16, 15];

export const EXPECTATIONS: Expectation[] = [
  {
    kind: 'duplicate', strategy: 'videoSequence',
    files: ['film.mp4', 'film_720p.mp4', 'film_hevc.mkv', 'film_letterbox.mp4', 'film_fake1080.mp4', 'film_mirror.mp4', 'film_newaudio.mp4'],
    mirrored: ['film_mirror.mp4'],
  },
  {
    kind: 'duplicate', strategy: 'audioSequence',
    files: ['film.mp4', 'film_720p.mp4', 'film_hevc.mkv', 'film_letterbox.mp4', 'film_fake1080.mp4', 'film_mirror.mp4'],
  },
  { kind: 'contains', strategy: 'sharedVideoParts', container: 'film', part: 'film_trim.mp4', atSeconds: 12 },
  { kind: 'contains', strategy: 'sharedVideoParts', container: 'film', part: 'clip_30s.mp4', atSeconds: 60 },
  { kind: 'contains', strategy: 'sharedVideoParts', container: 'film', part: 'clip_mirror.mp4', atSeconds: 90, mirrored: true },
  { kind: 'contains', strategy: 'sharedVideoParts', container: 'film', part: 'clip_2s.mp4', atSeconds: 40 },
  { kind: 'contains', strategy: 'sharedAudioParts', container: 'film', part: 'clip_30s.mp4', atSeconds: 60 },
  { kind: 'overlap', strategy: 'sharedVideoParts', files: ['compilation.mp4', 'film'] },
  { kind: 'overlap', strategy: 'sharedVideoParts', files: ['compilation.mp4', 'other.mp4'] },
  { kind: 'duplicate', strategy: 'videoSequence', files: ['episode_1.mp4', 'episode_1_copy.mp4'] },
  { kind: 'unrelated', files: ['episode_1.mp4', 'episode_2.mp4', 'episode_3.mp4', 'episode_4.mp4', 'episode_5.mp4', 'episode_6.mp4'] },
  { kind: 'unrelated', files: ['film.mp4', 'other.mp4'] },
  { kind: 'upscaled', file: 'film_fake1080.mp4' },
];

/** Generate the corpus into `dir` (skipping files that already exist). Returns the file names. */
export const generateCorpus = async (dir: string, log: (m: string) => void = () => {}): Promise<string[]> => {
  mkdirSync(dir, { recursive: true });
  const work = join(dir, '.work');
  mkdirSync(work, { recursive: true });
  const at = (name: string) => join(dir, name);
  const step = async (name: string, fn: () => Promise<void>) => {
    if (existsSync(at(name))) return;
    log(`  ${name}`);
    await fn();
  };

  await step('film.mp4', () => renderFilm(at('film.mp4'), work, { scenes: SCENES, seed: 1 }));
  await step('other.mp4', () => renderFilm(at('other.mp4'), work, { scenes: SCENES, seed: 2 }));
  const film = at('film.mp4');
  await step('film_720p.mp4', () => makeVariant(film, at('film_720p.mp4'), { vf: 'scale=1280:720', gop: 250 }));
  await step('film_hevc.mkv', () => makeVariant(film, at('film_hevc.mkv'), { codec: 'libx265', crf: 28 }));
  await step('film_letterbox.mp4', () => makeVariant(film, at('film_letterbox.mp4'), { vf: 'scale=640:270,pad=640:360:0:45' }));
  await step('film_fake1080.mp4', () => makeVariant(film, at('film_fake1080.mp4'), { vf: 'scale=1920:1080:flags=lanczos', crf: 18 }));
  await step('film_mirror.mp4', () => makeVariant(film, at('film_mirror.mp4'), { vf: 'hflip' }));
  await step('film_newaudio.mp4', async () => {
    await renderFilm(join(work, 'silent-donor.mp4'), work, { scenes: [150], seed: 77 });
    await makeVariant(film, at('film_newaudio.mp4'), { audio: join(work, 'silent-donor.mp4') });
  });
  await step('film_trim.mp4', () => makeVariant(film, at('film_trim.mp4'), { ss: 12, t: 120 }));
  await step('clip_30s.mp4', () => makeVariant(film, at('clip_30s.mp4'), { ss: 60, t: 30 }));
  await step('clip_mirror.mp4', () => makeVariant(film, at('clip_mirror.mp4'), { ss: 90, t: 20, vf: 'hflip' }));
  await step('clip_2s.mp4', () => makeVariant(film, at('clip_2s.mp4'), { ss: 40, t: 2 }));
  await step('compilation.mp4', async () => {
    await makeVariant(film, join(work, 'part1.mp4'), { ss: 30, t: 20 });
    await makeVariant(at('other.mp4'), join(work, 'part2.mp4'), { ss: 10, t: 20 });
    await concatClips([join(work, 'part1.mp4'), join(work, 'part2.mp4')], at('compilation.mp4'));
  });
  const intro = join(work, 'intro.mp4');
  if (!existsSync(intro)) await renderFilm(intro, work, { scenes: [7, 6, 7], seed: 50 });
  for (let i = 1; i <= 6; i++) {
    await step(`episode_${i}.mp4`, async () => {
      const body = join(work, `body_${i}.mp4`);
      await renderFilm(body, work, { scenes: [15, 15, 15, 15], seed: 100 + i });
      await concatClips([intro, body], at(`episode_${i}.mp4`));
    });
  }
  await step('episode_1_copy.mp4', () => makeVariant(at('episode_1.mp4'), at('episode_1_copy.mp4'), { vf: 'scale=854:480', crf: 26 }));

  return [
    'film.mp4', 'other.mp4', 'film_720p.mp4', 'film_hevc.mkv', 'film_letterbox.mp4', 'film_fake1080.mp4', 'film_mirror.mp4',
    'film_newaudio.mp4', 'film_trim.mp4', 'clip_30s.mp4', 'clip_mirror.mp4', 'clip_2s.mp4', 'compilation.mp4',
    ...[1, 2, 3, 4, 5, 6].map((i) => `episode_${i}.mp4`), 'episode_1_copy.mp4',
  ];
};
