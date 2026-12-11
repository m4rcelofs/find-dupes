import type { MediaContext } from './media/context.js';

export type FileInfo = {
  id: number;
  path: string;
  size: number;
  /** Milliseconds since epoch, from fs.lstat */
  mtime: number;
  mimeType: string;
  scannedAt: number;
  /** Soft-delete flag — set when a file disappears between scans, preserving cached fingerprints */
  deleted: boolean;
};

/** Optional enrichment from the metadata strategy. All fields are optional — not all files have all properties. */
export type FileMetadata = {
  width?: number;
  height?: number;
  bitrate?: number;
  duration?: number;
  exifDate?: string;
  // --- Video details (metadata strategy v2, from ffprobe) ---
  container?: string;
  videoCodec?: string;
  videoProfile?: string;
  /** Bitrate of the video stream alone, when the container reports it. */
  videoBitrate?: number;
  fps?: number;
  pixFmt?: string;
  bitDepth?: number;
  /** High dynamic range transfer: PQ (HDR10/Dolby Vision) or HLG. Absent for SDR. */
  hdr?: 'PQ' | 'HLG';
  colorPrimaries?: string;
  interlaced?: boolean;
  audioTracks?: Array<{ codec?: string; channels?: number; lang?: string }>;
  subtitleLangs?: string[];
  // --- Picture analysis (videoQuality strategy) ---
  /** Picture size once black bars are cropped away. */
  effectiveWidth?: number;
  effectiveHeight?: number;
  /** Set when the picture looks upscaled: the height it was most likely upscaled from. */
  nativeHeightEstimate?: number;
};

/**
 * A time series of per-sample fingerprints, for matching parts of files against each other.
 *
 * `hashes` holds `wordsPerSample` 32-bit words per sample, sample-major. `flags` marks samples
 * that carry no information (black or uniform frames, silence) and must not be indexed.
 */
export type Sequence = {
  kind: 'video' | 'audio' | 'semantic';
  times: Uint32Array;
  hashes: Uint32Array;
  wordsPerSample: number;
  flags: Uint8Array;
  durationMs: number;
  extra?: Record<string, unknown>;
};

/** Bit set in `Sequence.flags` for samples excluded from matching. */
export const SAMPLE_SKIP = 1;

export type StrategyResult = {
  fingerprint: string;
  metadata?: FileMetadata;
  /** Strategies that fingerprint over time return the full series here; it is stored separately. */
  sequence?: Sequence;
};

/**
 * Plugin interface for fingerprinting strategies.
 *
 * `supportedMimeTypes` accepts exact types (`image/jpeg`) and wildcard patterns (`image/*`, `video/*`).
 * `analyze` returns a fingerprint string (format is strategy-specific) and optionally metadata
 * used for quality scoring and display — not for grouping.
 */
export type Strategy = {
  name: string;
  /**
   * Bump when the algorithm or its output changes. Cached results with a different version
   * are recomputed on the next scan. Absent means 1.
   */
  version?: number;
  supportedMimeTypes: string[];
  /**
   * True when analysis reads the whole file (hashing, full decode). When the scan stages
   * files locally, a file is copied only if one of these is about to run.
   */
  readsWholeFile?: boolean;
  analyze: (file: Pick<FileInfo, 'path' | 'mimeType'>, ctx?: MediaContext) => Promise<StrategyResult>;
};

/**
 * A cluster of files identified as duplicates or near-duplicates by one strategy.
 * Uses a cluster model — all matching files are in one group, not pairwise pairs.
 */
export type MatchGroup = {
  id: number;
  strategy: string;
  representativeFingerprint: string;
  /** 0–100, where 100 = identical (exact hash match) */
  similarityScore: number;
  createdAt: number;
  /** Extra facts about the match: relation kind, matched segments, quality comparisons. */
  details?: GroupDetails;
};

/** A stretch of time matched between two files, in milliseconds. */
export type MatchedSegment = { aStart: number; aEnd: number; bStart: number; bEnd: number };

export type RelationKind = 'duplicate' | 'contains' | 'overlap';

/**
 * How the two members of a pair relate. "A" is `fileA`, "B" is `fileB`.
 * For `contains`, A is the longer file and B lies (mostly) inside it.
 */
export type PairRelation = {
  kind: RelationKind;
  fileA: number;
  fileB: number;
  /** B's time + offsetMs = A's time, for the dominant alignment. */
  offsetMs: number;
  segments: MatchedSegment[];
  coverageA: number;
  coverageB: number;
  sharedMs: number;
  /** One copy is a horizontal mirror image of the other. */
  mirrored?: boolean;
};

export type PairMetrics = {
  /** Reference (best) copy the other was measured against. */
  referenceFileId: number;
  fileId: number;
  ssim?: number;
  vmaf?: number;
  psnr?: number;
  /** The measurement failed (unreadable stretch, decoder error); not retried until a file changes. */
  failed?: boolean;
};

export type GroupDetails = {
  relation?: PairRelation;
  /** Per-file offsets (ms) that line the copies up for synced playback, keyed by file id. */
  offsets?: Record<string, number>;
  mirrored?: boolean;
  /** Members that are mirror images relative to the first member's orientation. */
  mirroredFileIds?: number[];
  /**
   * Other files that relate to fileB the same way as fileA does — fileA's duplicates. The
   * relation is reported once, against the best-matching copy, and these are listed.
   */
  alsoIn?: number[];
  metrics?: PairMetrics[];
};

export type MatchGroupMember = {
  id: number;
  groupId: number;
  fileId: number;
  qualityScore: number;
};

export type MemberWithFile = MatchGroupMember & {
  file: FileInfo;
  metadata?: FileMetadata;
  fingerprint?: string;
  /** Effective decision for this file from a previously decided group. 'keep' wins over 'delete'. */
  priorDecision?: 'keep' | 'delete';
};

export type GroupWithMembers = MatchGroup & {
  members: MemberWithFile[];
};

/** `skip` means "I saw this group but chose not to act on it" — it won't reappear in the undecided queue. */
export type Decision = 'keep' | 'delete' | 'skip';

export type ReportAction = {
  id?: number;
  groupId: number;
  /** Keys are string-encoded file IDs (e.g. String(fileId)) */
  decisions: Record<string, Decision>;
  decidedAt: number;
};

export type ScanProgressEvent =
  /** The folder has been listed: supported files found and their total size. */
  | { type: 'walked'; files: number; bytes: number }
  /** Work before analysis starts: reusing other scans' caches, noting removed files, checking the cache. */
  | { type: 'preparing'; step: 'import' | 'deleted' | 'cache'; path?: string }
  /** Cache checked: files this run will analyse (cached ones left out) and their total size. */
  | { type: 'planned'; files: number; bytes: number }
  /** Results reused from earlier scans of subfolders or parent folders, per database root. */
  | { type: 'cacheImport'; sources: Array<{ root: string; files: number }> }
  | {
      type: 'file'; path: string; current: number; total?: number;
      /** Bytes of files analysed so far this run, counted when each one finishes (cached files excluded). */
      scannedBytes: number;
    }
  /** A file has finished analysing: files and bytes analysed so far this run (cached files excluded). */
  | { type: 'analysed'; files: number; bytes: number }
  /** Writing a strategy's groups to the database, in batches. */
  | { type: 'saving'; strategy: string; done: number; total: number }
  /** Grouping files by whole-file fingerprints; per strategy, with progress for the slow ones. */
  | { type: 'grouping'; strategy?: string; done?: number; total?: number }
  | { type: 'matching'; kind: string; stage: string; files?: number; candidates?: number; done?: number; relations?: number; measured?: number; cached?: number; failed?: number }
  | { type: 'error'; path: string; strategy: string; message: string }
  | {
      type: 'groups'; count: number; fileCount: number; totalFiles: number; skipped: number; errors: number; ignoredDirs: number; ignoredFiles: number;
      /** Bytes of the files analysed this run (new, changed, or missing a strategy result). */
      scannedBytes: number;
      /** Bytes of every supported file under the root, cached or not. */
      totalBytes: number;
    };
