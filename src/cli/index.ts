#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import { join, relative, resolve } from 'node:path';
import { createCacheStore, readStoredRoot } from '../cache/cacheStore.js';
import { createExactHashStrategy } from '../strategies/exactHash.js';
import { createMetadataStrategy } from '../strategies/metadata.js';
import { createPerceptualImageStrategy } from '../strategies/perceptualImage.js';
import { createPerceptualVideoStrategy } from '../strategies/perceptualVideo.js';
import { createAudioSequenceStrategy } from '../strategies/audioSequence.js';
import { createVideoSequenceStrategy } from '../strategies/videoSequence.js';
import { createVideoQualityStrategy } from '../strategies/videoQuality.js';
import { createSemanticVideoStrategy } from '../strategies/semanticVideo.js';
import { cpus, tmpdir } from 'node:os';
import { mkdirSync, statfsSync } from 'node:fs';
import { runScan } from '../scanner/scanner.js';
import { walkDirectory } from '../scanner/fileWalker.js';
import { createReportServer, createMediaServer } from '../reporter/reportServer.js';
import type { Strategy, ScanProgressEvent } from '../types.js';
import { formatBytes, formatRate, formatElapsed, formatBar, quotePath } from './format.js';
import { drawFrame } from './statusArea.js';
import { describeVolume } from '../scanner/volume.js';
import { createStager, type Stager } from '../scanner/staging.js';

const intIn = (min: number, max: number) => (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new InvalidArgumentError(`Must be an integer between ${min} and ${max}.`);
  return n;
};

const floatIn = (min: number, max: number) => (v: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new InvalidArgumentError(`Must be a number between ${min} and ${max}.`);
  return n;
};

const program = new Command();

program.name('find-dupes').version('0.1.0');

const ALL_STRATEGIES = ['exact', 'perceptual', 'metadata', 'audio', 'sequence', 'quality', 'semantic'] as const;

/** What each whole-file grouping strategy looks for, for the scan's status line. */
const GROUPING_LABELS: Record<string, string> = {
  exactHash: 'identical files',
  perceptualImage: 'similar images',
  perceptualVideo: 'similar videos',
  // Sequence strategies: their groups cover full copies and shared parts.
  videoSequence: 'video matches',
  audioSequence: 'audio matches',
  semanticVideo: 'scene matches',
};

/** "3 measured, 40 cached", plus failures when there are any. Counts are copy pairs, not groups. */
const compareCounts = (e: { measured?: number; cached?: number; failed?: number }): string =>
  `${e.measured ?? 0} measured, ${e.cached ?? 0} cached${e.failed ? `, ${e.failed} failed` : ''}`;

const buildStrategies = (selection: string, program: Command): Strategy[] => {
  const selected = selection.split(',').flatMap((s) => (s.trim() === 'all' ? [...ALL_STRATEGIES] : [s.trim()]));
  const unknown = selected.filter((s) => !(ALL_STRATEGIES as readonly string[]).includes(s));
  if (unknown.length > 0) {
    program.error(`Unknown strategy: ${unknown.join(', ')}. Valid: ${ALL_STRATEGIES.join(', ')}`);
  }
  const strategies: Strategy[] = [];
  if (selected.includes('exact')) strategies.push(createExactHashStrategy());
  if (selected.includes('metadata')) strategies.push(createMetadataStrategy());
  if (selected.includes('perceptual')) {
    strategies.push(createPerceptualImageStrategy());
    strategies.push(createPerceptualVideoStrategy());
  }
  if (selected.includes('audio')) {
    strategies.push(createAudioSequenceStrategy());
  }
  if (selected.includes('sequence')) strategies.push(createVideoSequenceStrategy());
  if (selected.includes('quality')) strategies.push(createVideoQualityStrategy());
  if (selected.includes('semantic')) strategies.push(createSemanticVideoStrategy());
  return strategies;
};

program
  .command('scan <root-dir>')
  .description('Fingerprint files and group duplicates')
  .option('--strategies <list>', 'Comma-separated: exact,perceptual,metadata,audio,sequence,quality,semantic or "all"', 'all')
  .option('--image-threshold <n>', 'Hamming distance threshold for perceptual images (0-64)', (v) => {
    const n = parseInt(v, 10);
    if (isNaN(n) || n < 0 || n > 64) throw new InvalidArgumentError('Must be an integer between 0 and 64.');
    return n;
  }, 10)
  .option('--video-threshold <n>', 'Hamming distance threshold for perceptual video (0-256)', (v) => {
    const n = parseInt(v, 10);
    if (isNaN(n) || n < 0 || n > 256) throw new InvalidArgumentError('Must be an integer between 0 and 256.');
    return n;
  }, 10)
  .option('--sequence-distance <n>', 'Video sequences: frame hash distance counted as the same frame (0-64)', intIn(0, 64), 14)
  .option('--semantic-distance <n>', 'Semantic sequences: SimHash distance counted as the same scene (0-64)', intIn(0, 64), 9)
  .option('--audio-error-rate <x>', 'Audio sequences: bit error rate counted as the same audio (0-1)', floatIn(0, 1), 0.35)
  .option('--common-min-files <n>', 'Files sharing one stretch (intro, credits) before it is ignored as boilerplate', intIn(2, 10_000), 3)
  .option('--overlap-min <seconds>', 'Shortest partial overlap reported between two files', intIn(1, 100_000), 30)
  .option('--compare-budget <minutes>', 'Time spent measuring SSIM/VMAF between aligned copies (quality strategy)', intIn(0, 100_000), 60)
  .option('--no-vmaf', 'Measure SSIM only (faster) when comparing copies')
  .option('--jobs <n>', 'Files analyzed in parallel', intIn(1, 256), Math.max(2, Math.floor(cpus().length / 2)))
  .option('--stage', 'Copy each file from a network share to a local folder once, and analyse the copy (default on a network share)')
  .option('--no-stage', 'Read files in place, even on a network share')
  .option('--stage-dir <path>', 'Where --stage puts its copies (a find-dupes-staging-* folder inside it, removed afterwards)', join(tmpdir(), 'find-dupes'))
  .option('--stage-max <GB>', 'Most data --stage keeps copied at once; bigger files are read in place', floatIn(0.1, 100_000), 20)
  .option('--db <path>', 'SQLite database path (default: <root-dir>/.find-dupes.db)')
  .option('--force', 'Ignore cached fingerprints and re-run all strategies on every file', false)
  .option('--verbose', 'Print details for each fingerprint error', false)
  .action(async (rootDir: string, opts: {
    strategies: string; imageThreshold: number; videoThreshold: number; db?: string; force: boolean; verbose: boolean;
    sequenceDistance: number; semanticDistance: number; audioErrorRate: number; commonMinFiles: number; overlapMin: number;
    compareBudget: number; vmaf: boolean; jobs: number; stage?: boolean; stageDir: string; stageMax: number;
  }) => {
    const absRoot = resolve(rootDir);
    const dbPath = opts.db ?? `${absRoot}/.find-dupes.db`;

    const store = createCacheStore(dbPath, absRoot);
    const strategies = buildStrategies(opts.strategies, program);

    const thresholds: Record<string, number> = {
      perceptualImage: opts.imageThreshold,
      perceptualVideo: opts.videoThreshold,
    };

    const isTTY = process.stdout.isTTY ?? false;

    const startedAt = Date.now();
    // The status block at the bottom of the terminal, redrawn every second so a long file or
    // a matching stage visibly isn't stuck, and rebuilt each time so its figures stay current.
    // Its first line starts with the time since the scan began. While files are analysed:
    //
    //   1m 05s 231 MB/s (copy) · 206 MB/s (scan)
    //   ██████████████▌░░░░░░░░░░░░░░░ 48%
    //   12 GB of 25 GB · 1m 10s left
    //   [3/40] /Volumes/Movies/film.mkv
    //
    // Logs (not a terminal) get one plain line per update instead.
    let status: (() => string[]) | undefined;
    let drawn = 0;

    // Bytes analysed of the bytes this run has to analyse (cached files left out).
    let plan: { bytes: number; at: number } | undefined;
    let doneBytes = 0;
    /** The bar with its percentage, then size done and time left. */
    const barLines = (): string[] => {
      if (!plan) return [];
      const pct = plan.bytes > 0 ? Math.floor((doneBytes / plan.bytes) * 100) : 100;
      const elapsed = Date.now() - plan.at;
      // Remaining time at the average speed so far; unknown until a file has finished.
      const eta = doneBytes > 0 && doneBytes < plan.bytes
        ? ` · ${formatElapsed(((plan.bytes - doneBytes) / doneBytes) * elapsed)} left`
        : '';
      return [`${formatBar(doneBytes, plan.bytes, 30)} ${pct}%`, `${formatBytes(doneBytes)} of ${formatBytes(plan.bytes)}${eta}`];
    };

    const width = () => process.stdout.columns || 80;
    /** Clears the status block, so a permanent line can be printed in its place. */
    const clearLines = () => {
      if (!isTTY || drawn === 0) return;
      process.stdout.write(drawFrame([], drawn, width()));
      drawn = 0;
    };
    const render = () => {
      const [first = '', ...rest] = status?.() ?? [];
      const lines = [`${formatElapsed(Date.now() - startedAt)} ${first}`, ...rest];
      if (!isTTY) {
        process.stdout.write(`${lines.join('  ')}\n`);
        return;
      }
      process.stdout.write(drawFrame(lines, drawn, width()));
      drawn = lines.length;
    };
    const writeLine = (line: string | (() => string[])) => {
      status = typeof line === 'string' ? () => [line] : line;
      render();
    };
    const ticker = isTTY ? setInterval(() => { if (status) render(); }, 1000) : undefined;
    ticker?.unref();

    // Redraws park the cursor at the start of the status line, where it would show as a block
    // before the timer: hide it while the scan draws, and bring it back however we exit.
    const showCursor = () => { if (isTTY) process.stdout.write('\x1b[?25h'); };
    if (isTTY) {
      process.stdout.write('\x1b[?25l');
      // Also clear the status block: after Ctrl-C the prompt would be drawn over its first
      // line and leave the rest (the progress bar) showing below it.
      process.once('exit', () => { clearLines(); showCursor(); });
    }
    // What the scan has got through, for the summary printed if it is interrupted.
    const tally = {
      folder: undefined as { files: number; bytes: number } | undefined,
      planned: undefined as { files: number; bytes: number } | undefined,
      analysed: { files: 0, bytes: 0 },
      grouping: false,
      done: false,
    };
    /** The stats lines, then how much was left, for a scan stopped with Ctrl-C. */
    const printInterrupted = () => {
      if (tally.done) return;
      clearInterval(ticker);
      clearLines();
      const { folder, planned, analysed } = tally;
      if (planned) {
        const elapsed = Date.now() - startedAt;
        const rate = formatRate(analysed.bytes, elapsed);
        const total = folder ? ` Folder total: ${folder.files} file(s), ${formatBytes(folder.bytes)}.` : '';
        console.log(`Scanned ${analysed.files} file(s), ${formatBytes(analysed.bytes)} in ${formatElapsed(elapsed)}${rate ? `, ${rate}` : ''}.${total}`);
      }
      try {
        // `stager` is declared further down: Ctrl-C before that line throws here.
        if (stager) {
          const { copiedBytes, copyingMs } = stager.stats();
          if (copiedBytes > 0) console.log(`Copied ${formatBytes(copiedBytes)} from the share at ${copyRate()} (${formatElapsed(copyingMs)} spent copying).`);
        }
      } catch { /* not staging yet */ }
      if (tally.grouping) {
        console.log('Interrupted while grouping: every file was scanned, run the scan again to group them.');
      } else if (planned) {
        const files = planned.files - analysed.files;
        console.log(`Interrupted - ${files} file(s) (${formatBytes(Math.max(0, planned.bytes - analysed.bytes))}) left.`);
      } else {
        console.log('Interrupted before scanning started.');
      }
    };
    // Ctrl-C: Node's default exits without running 'exit' handlers, so handle it, printing
    // the summary and running every cleanup (--stage registers one) before exiting.
    const onInterrupt: Array<() => void> = [];
    process.once('SIGINT', () => {
      try { printInterrupted(); } catch { /* exiting anyway */ }
      for (const cleanup of onInterrupt) {
        try { cleanup(); } catch { /* exiting anyway */ }
      }
      process.exit(130);
    });

    /** Copy speed while copying (time the copier spent waiting for room doesn't count). */
    const copyRate = () => {
      if (!stager) return '';
      const { copiedBytes, copyingMs } = stager.stats();
      return formatRate(copiedBytes, copyingMs);
    };

    let printVolume = (_bytes: number) => {};
    const onProgress = (event: ScanProgressEvent) => {
      if (event.type === 'file') {
        const { current, total, path, scannedBytes } = event;
        doneBytes = scannedBytes;
        writeLine(() => {
          // Average over the run so far; it settles once a few files have finished.
          const scan = `${formatRate(scannedBytes, Date.now() - startedAt) || '–'} (scan)`;
          const speeds = stager ? `${copyRate() || '–'} (copy) · ${scan}` : scan;
          return [speeds, ...(isTTY ? barLines() : []), `[${current}/${total}] ${path}`];
        });
      } else if (event.type === 'analysed') {
        tally.analysed = { files: event.files, bytes: event.bytes };
        doneBytes = event.bytes;
      } else if (event.type === 'planned') {
        tally.planned = { files: event.files, bytes: event.bytes };
        if (event.files > 0) plan = { bytes: event.bytes, at: Date.now() };
      } else if (event.type === 'grouping') {
        tally.grouping = true;
        plan = undefined; // every file is done: the bar goes
        const label = event.strategy ? (GROUPING_LABELS[event.strategy] ?? event.strategy) : '';
        writeLine(event.strategy && event.total
          ? `Grouping ${label}: ${(event.done ?? 0).toLocaleString('en-US')}/${event.total.toLocaleString('en-US')} files`
          : 'Grouping…');
      } else if (event.type === 'saving') {
        const label = GROUPING_LABELS[event.strategy] ?? event.strategy;
        writeLine(`Saving ${label}: ${event.done.toLocaleString('en-US')}/${event.total.toLocaleString('en-US')} groups`);
      } else if (event.type === 'matching') {
        const what = `Matching ${event.kind} sequences`;
        if (event.stage === 'indexing') writeLine(`${what}: indexing…`);
        else if (event.stage === 'candidates') writeLine(`${what}: ${event.files} files, ${event.candidates} candidate pairs`);
        else if (event.stage === 'aligning') writeLine(`${what}: verifying ${event.done}/${event.candidates} pairs`);
        else if (event.stage === 'comparing') writeLine(`Comparing copies' quality: group ${event.done}/${event.candidates} (pairs: ${compareCounts(event)})`);
        else if (event.stage === 'compared') writeLine(`Compared quality (pairs): ${compareCounts(event)}, ${event.relations ?? 0} skipped`);
        else writeLine(`${what}: ${event.relations} relation(s) found`);
      } else if (event.type === 'walked') {
        tally.folder = { files: event.files, bytes: event.bytes };
        clearLines();
        printVolume(event.bytes);
      } else if (event.type === 'preparing') {
        if (event.step === 'import') writeLine(`Reading earlier scan: ${event.path}`);
        else if (event.step === 'deleted') writeLine('Noting removed files…');
        else writeLine('Checking the cache…');
      } else if (event.type === 'cacheImport') {
        // Subfolders by their path from the scan root; parent folders in full.
        const name = (root: string) => {
          const rel = relative(absRoot, root);
          return rel.startsWith('..') ? root : rel;
        };
        const total = event.sources.reduce((sum, s) => sum + s.files, 0);
        const from = event.sources.map((s) => `${name(s.root)} (${s.files.toLocaleString('en-US')})`).join(', ');
        clearLines();
        console.log(`Reused cached results for ${total.toLocaleString('en-US')} file(s) from earlier scans of: ${from}`);
      } else if (event.type === 'error') {
        if (opts.verbose) {
          clearLines();
          process.stderr.write(`Error [${event.strategy}] ${event.path}: ${event.message}\n`);
          if (status) render();
        }
      } else {
        tally.done = true;
        clearInterval(ticker);
        clearLines();
        const dupeWord = event.fileCount === 1 ? 'file' : 'files';
        const scanned = event.totalFiles - event.skipped;
        const cacheNote = event.skipped > 0 ? ` (${event.skipped} from cache)` : '';
        const elapsed = Date.now() - startedAt;
        const rate = formatRate(event.scannedBytes, elapsed);
        const timing = ` in ${formatElapsed(elapsed)}${rate ? `, ${rate}` : ''}`;
        console.log(`Scanned ${scanned} file(s), ${formatBytes(event.scannedBytes)}${cacheNote}${timing}. Folder total: ${event.totalFiles} file(s), ${formatBytes(event.totalBytes)}.`);
        if (stager) {
          const { copiedBytes, copyingMs } = stager.stats();
          if (copiedBytes > 0) console.log(`Copied ${formatBytes(copiedBytes)} from the share at ${copyRate()} (${formatElapsed(copyingMs)} spent copying).`);
        }
        console.log(`Found ${event.count} duplicate group(s) containing ${event.fileCount} ${dupeWord}.`);
        if (event.errors > 0) {
          console.log(`Fingerprint errors: ${event.errors} (corrupt files or missing tools).`);
        }
        if (event.ignoredDirs > 0) {
          console.log(`Ignored ${event.ignoredDirs} dir(s) containing ${event.ignoredFiles} file(s) (.scanignore).`);
        }
        const reportCmd = opts.db ? `find-dupes report --db ${quotePath(dbPath)}` : `find-dupes report ${quotePath(absRoot)}`;
        console.log(`To review: ${reportCmd}`);
      }
    };

    const volume = await describeVolume(absRoot);

    // --stage: copy each file locally once. On by default on a network share, off elsewhere;
    // --stage / --no-stage override. Pointless on a local disk; when the volume type is
    // unknown, trust the flag. What it does is reported with the volume, once the folder
    // has been listed and its size is known.
    const autoStage = opts.stage === undefined && !!volume?.network;
    let stager: Stager | undefined;
    let stageNote = '';
    if (opts.stage && volume && !volume.network) {
      stageNote = `--stage ignored: ${absRoot} is on a local disk.`;
    } else if (opts.stage || autoStage) {
      const stageDir = resolve(opts.stageDir);
      mkdirSync(stageDir, { recursive: true });
      // Keep 2 GB free on the staging disk whatever the budget says.
      const { bavail, bsize } = statfsSync(stageDir);
      const maxBytes = Math.min(opts.stageMax * 1e9, Number(bavail) * Number(bsize) - 2e9);
      if (maxBytes <= 0 && !autoStage) {
        program.error(`Not enough free space in ${stageDir} for --stage.`);
      }
      if (maxBytes <= 0) {
        stageNote = `Not staging: not enough free space in ${stageDir}; reading files in place.`;
      } else {
        stager = await createStager({ dir: stageDir, maxBytes });
        // Ctrl-C skips the finally below: remove the copies on the way out.
        const s = stager;
        onInterrupt.push(() => s.closeSync());
        const why = autoStage ? ' (on by default for a network share; --no-stage reads in place)' : '';
        stageNote = `Stage dir (up to ${formatBytes(maxBytes)}): ${stager.sessionDir}${why}`;
      }
    }

    /** "Scanning a network share (smbfs, //nas/Movies, 1.2 TB)." and what --stage does there. */
    printVolume = (bytes: number) => {
      const size = formatBytes(bytes);
      if (volume?.network) {
        console.log(`Scanning a network share (${volume.type}${volume.source ? `, ${volume.source}` : ''}, ${size}).`);
      } else if (volume) {
        console.log(`Scanning a local folder (${volume.type}, ${size}).`);
      } else {
        console.log(`Scanning ${absRoot} (${size}).`);
      }
      if (stageNote) console.log(stageNote);
    };

    writeLine('Listing files…');
    try {
      const quality = strategies.some((s) => s.name === 'videoQuality');
      await runScan({
        rootDir: absRoot, store, strategies, thresholds, force: opts.force, onProgress, jobs: opts.jobs,
        matchTuning: {
          videoMaxDistance: opts.sequenceDistance,
          semanticMaxDistance: opts.semanticDistance,
          audioMaxBitErrorRate: opts.audioErrorRate,
          commonMinFiles: opts.commonMinFiles,
          overlapMinSeconds: opts.overlapMin,
        },
        compare: quality && opts.compareBudget > 0 ? { vmaf: opts.vmaf, budgetMinutes: opts.compareBudget } : undefined,
        stager,
      });
    } finally {
      await stager?.close();
      clearInterval(ticker);
      showCursor();
      store.close();
    }
  });

program
  .command('unsupported <root-dir>')
  .description('List files that will be skipped by scan (unsupported format), grouped by extension')
  .action(async (rootDir: string) => {
    const absRoot = resolve(rootDir);
    const counts = new Map<string, { mime: string | false; count: number }>();

    await walkDirectory(absRoot, () => {}, ({ path, mimeType }) => {
      const ext = path.includes('.') ? `.${path.split('.').pop()!.toLowerCase()}` : '(no extension)';
      const existing = counts.get(ext);
      if (existing) {
        existing.count++;
      } else {
        counts.set(ext, { mime: mimeType, count: 1 });
      }
    });

    if (counts.size === 0) {
      console.log('No unsupported files found.');
      return;
    }

    const total = [...counts.values()].reduce((s, e) => s + e.count, 0);
    console.log(`Unsupported files: ${total} across ${counts.size} extension(s)\n`);

    const sorted = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
    for (const [ext, { mime, count }] of sorted) {
      const mimeLabel = mime ? mime : 'unknown type';
      console.log(`  ${ext.padEnd(12)} ${String(count).padStart(6)}  (${mimeLabel})`);
    }
  });

const parsePort = (v: string): number => {
  const n = parseInt(v, 10);
  if (isNaN(n) || n < 1 || n > 65535) throw new InvalidArgumentError('Must be an integer between 1 and 65535.');
  return n;
};

program
  .command('report [root-dir]')
  .description('Launch web UI to review and delete duplicates')
  .option('--port <n>', 'Port to listen on', parsePort, 3000)
  .option('--media-port <n>', 'Port that streams pictures and videos to the page (default: --port + 1)', parsePort)
  .option('--db <path>', 'SQLite database path (default: <root-dir>/.find-dupes.db)')
  .option('--dry-run', 'Log files that would be trashed without moving them', false)
  .option('--force', 'Clear all saved review decisions and start over', false)
  .option('--no-trash-fallback', 'Error out instead of using .find-dupes-trash/ on volumes without a system trash (e.g. NAS shares)')
  .action(async (rootDir: string | undefined, opts: { port: number; mediaPort?: number; db?: string; dryRun: boolean; force: boolean; trashFallback: boolean }) => {
    // Without a root argument, use the root the scan recorded in the database (paths are
    // stored relative to it), falling back to the current directory for older databases.
    const dbPath = resolve(opts.db ?? `${rootDir ? resolve(rootDir) : process.cwd()}/.find-dupes.db`);
    const absRoot = rootDir ? resolve(rootDir) : readStoredRoot(dbPath) ?? process.cwd();
    const store = createCacheStore(dbPath, absRoot);
    if (opts.force) store.clearReportActions();
    // Media gets a port of its own: a browser opens at most six connections per host:port,
    // and videos streaming from a slow share would hold them all, queueing the page's saves.
    const mediaPort = opts.mediaPort ?? opts.port + 1;
    if (mediaPort === opts.port) program.error('--media-port must differ from --port.');
    createMediaServer({ store }).listen(mediaPort);
    const server = createReportServer({ store, dryRun: opts.dryRun, trashFallback: opts.trashFallback, trashRoot: absRoot, mediaPort });
    server.listen(opts.port, () => {
      console.log(`Report server running at http://localhost:${opts.port}`);
      console.log('Open your browser to review duplicates.');
    });
  });

program.parse();
