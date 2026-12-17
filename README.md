# find-dupes

Find duplicate and similar images and videos across a directory tree, then review and delete them through a web UI.

## How it works

1. **Scan** — walks a directory, fingerprints every image/video with one or more strategies, and caches results in a local SQLite database. Re-running a scan is fast: unchanged files reuse cached fingerprints.
2. **Report** — launches a local web server where you can review duplicate groups side-by-side, decide what to keep or delete, and commit the deletions.

## Requirements

- Node.js 20+
- `fpcalc` on `$PATH` — only for the `audio` strategy (part of [Chromaprint](https://acoustid.org/chromaprint)). Optional: if not installed, the strategy is silently skipped.

`ffmpeg` and `ffprobe` are bundled via npm (`ffmpeg-static`, `@ffprobe-installer/ffprobe`) — no separate installation needed.

## Installation

```bash
npm install
npm run build
```

Then either run directly:

```bash
node dist/cli/index.js <command>
```

Or link globally:

```bash
npm link
find-dupes <command>
```

## Commands

### `scan <root-dir>`

Walks `<root-dir>` recursively, fingerprints all images and videos, and saves results to SQLite.

```bash
find-dupes scan /Volumes/Photos
```

**Options:**

| Flag | Default | Description |
|---|---|---|
| `--strategies <list>` | `all` | Comma-separated strategies to run: `exact`, `perceptual`, `metadata`, `audio`, `sequence`, `quality`, `semantic`. `all` runs every strategy, including `semantic` |
| `--image-threshold <n>` | `10` | Hamming distance threshold for perceptual image matching (0–64) |
| `--video-threshold <n>` | `10` | Hamming distance threshold for perceptual video matching (0–256) |
| `--sequence-distance <n>` | `14` | Video sequences: frame hash distance (0–64) counted as the same frame |
| `--semantic-distance <n>` | `9` | Semantic sequences: SimHash distance (0–64) counted as the same scene |
| `--audio-error-rate <x>` | `0.35` | Audio sequences: bit error rate (0–1) counted as the same audio; unrelated audio is ~0.5 |
| `--common-min-files <n>` | `3` | A stretch matched at the same place in this many otherwise-different files (series intros, credits, idents) is ignored |
| `--overlap-min <seconds>` | `30` | Shortest partial overlap reported (shorter ones still count if they are at least 40% of the shorter file) |
| `--compare-budget <minutes>` | `60` | Time spent measuring SSIM/VMAF between aligned copies (`quality` strategy). `0` disables |
| `--no-vmaf` | off | Measure SSIM only when comparing copies (faster) |
| `--jobs <n>` | half the CPU cores | Files analyzed in parallel |
| `--stage` / `--no-stage` | on for a network share, off otherwise | Copy each file from a network share to a local folder once, then analyse the copy (see below); `--no-stage` reads files in place |
| `--stage-dir <path>` | `<system temp>/find-dupes` | Where `--stage` puts its copies |
| `--stage-max <GB>` | `20` | Most data `--stage` keeps copied at once; bigger files are read in place |
| `--db <path>` | `<root-dir>/.find-dupes.db` | Path to the SQLite database |

**Examples:**

```bash
# Only exact duplicates, custom DB location
find-dupes scan ~/Photos --strategies exact --db ~/Photos/dupes.db

# Perceptual + exact, stricter image threshold
find-dupes scan ~/Photos --strategies exact,perceptual --image-threshold 5

# All strategies
find-dupes scan ~/Photos --strategies all

# Looser audio matching (more tolerant of re-encodes)
find-dupes scan ~/Videos --strategies audio --audio-error-rate 0.4

# Everything (including AI scene matching), 8 files at a time
find-dupes scan /Volumes/Movies --jobs 8

# Everything except the slow CLIP scene matching
find-dupes scan /Volumes/Movies --strategies exact,perceptual,metadata,audio,sequence,quality
```

**Strategies:**

| Name | What it finds |
|---|---|
| `exact` | Byte-for-byte identical files (same SHA-256) |
| `perceptual` | Visually similar images or videos (dHash algorithm) |
| `metadata` | Enrichment only: dimensions, duration, bitrate, codec/profile, fps, bit depth, HDR (PQ/HLG), interlacing, audio tracks and subtitle languages |
| `audio` | Videos sharing audio (Chromaprint/fpcalc): the whole track as a time series, so it finds the same audio at any offset, as well as clips and partial overlaps |
| `sequence` | Videos sharing content anywhere in their timeline: re-encodes, trimmed copies, clips cut from longer videos, partial overlaps, letterboxed and **mirrored** copies |
| `quality` | Enrichment and comparison: picture area without black bars, suspected upscales ("fake 4K"), and measured SSIM/VMAF between aligned copies |
| `semantic` | Copies that look different pixel-for-pixel but show the same scenes (colour grading, overlays, watermarks, re-framing), via CLIP image embeddings. Downloads an 89 MB model on first use. CLIP says "looks alike", so a match must also hold only at its own time offset and over several samples; footage that is all alike (one room, one kind of scene) can still produce false matches, so trust `sequence` and `audio` first |

### How video matching works

Whole-file fingerprints can only say "same or not". The `sequence`, `audio` and `semantic`
strategies instead keep a fingerprint **per moment of the video** and look for stretches of
time that line up between files:

1. **Sampling.** One ffmpeg pass per file decodes keyframes only (long files) or every
   frame at a fixed interval (files under 2 minutes, or with very sparse keyframes). Frames
   are cropped to the picture area (black bars removed) and hashed with a 64-bit DCT pHash,
   plus the hash of the mirrored frame. Audio uses Chromaprint over the whole track; the
   semantic strategy uses CLIP embeddings reduced to 64-bit SimHashes.
2. **Candidates.** Hashes are indexed (locality-sensitive keys, radix sort); matching keys
   vote for a (file pair, time offset). This never compares every file with every other.
3. **Alignment.** Each candidate pair is verified along the shorter file's timeline,
   giving the exact matched segments and offset.
4. **Relations.** `duplicate` (both ≥ 90% covered), `contains` (the shorter ≥ 80% inside
   the longer), or `overlap` (shared stretch). Stretches shared at the same place by many
   otherwise-different files — series intros, end credits — are ignored.

Duplicates are grouped as **Same video / Same audio / Same scenes**; contains/overlap pairs
as **Shared video parts / Shared audio parts / Shared scenes**. The report shows where the
files match on a timeline under each video, and **Play All** lines the copies up at their
offsets.

The `quality` strategy also measures copies against the best one (SSIM, and VMAF unless
`--no-vmaf`). If a smaller copy scores VMAF ≥ 95 against it, the two look the same and the
smaller one is recommended. That is how a fake 4K upscale loses to the 1080p file it came from.

Measurements are cached until either file changes, failed ones included, so a rescan measures
only what is new. When a group gains a copy, the copy an earlier scan measured the rest against
stays the reference, and only the newcomer is measured. `--force` retries failed measurements.

**Speed.** Measured on an Apple M4 Pro (12 cores), synthetic 1080p H.264:

| Per file | 8 min, 1.5 Mbit/s | 56 min, 3 Mbit/s |
|---|---|---|
| `metadata` | 0.03 s | 0.04 s |
| `exact` (SHA-256, from SSD) | 0.06 s | 0.8 s |
| `perceptual` (video) | 0.19 s | 0.33 s |
| `audio` (fingerprint + sequence, shared fpcalc run) | 0.14 s | 0.9 s |
| `sequence` | 0.6 s | 6.5 s |
| `quality` | 0.24 s | 0.37 s |
| all of the above, one file at a time | 1.2 s | 8.8 s |
| `semantic` (CLIP) | 1.6 s | 15.4 s |

Without `semantic`, `--jobs 6` scans twelve 56-minute files in 35 s including matching and
SSIM comparison: about **3 s per hour of video**. Hashing for `exact` reads every byte, so on a
NAS or spinning disk it is bound by the read speed instead. `semantic` runs one CLIP
inference at a time (it already uses all cores), so it adds roughly 15 s per hour of video
and dominates a default `all` scan; leave it out of `--strategies` for a faster pass.

**Testing.** `npm run test:e2e` builds a synthetic library with ffmpeg (copies at other
resolutions and codecs, letterboxed, upscaled, mirrored, with a different soundtrack,
trims, clips, a compilation, episodes sharing an intro) and checks every expected relation,
in about 40 s. `npm run generate:video-corpus -- <dir>` writes the same library to a folder,
to try the scan and report by hand.

**Threshold → similarity %**

Each threshold is a maximum Hamming distance. To convert to a minimum similarity percentage:

| Strategy | Fingerprint size | Formula | Default threshold | Default min similarity |
|---|---|---|---|---|
| `perceptualImage` | 64 bits | `(64 − t) / 64 × 100` | 10 | ≥ 84.4% |
| `perceptualVideo` | 256 bits | `(256 − t) / 256 × 100` | 10 | ≥ 96.1% |

A threshold of `0` means only exact matches; the maximum threshold for each strategy is its fingerprint size in bits.

### `unsupported <root-dir>`

Lists files in a directory that will be skipped by `scan` because their format is not recognised, grouped by extension and sorted by count.

```bash
find-dupes unsupported /Volumes/Photos
```

Example output:

```
Unsupported files: 142 across 3 extension(s)

  .flv            89  (video/x-flv)
  .doc            41  (application/msword)
  .txt            12  (text/plain)
```

Useful for auditing a directory before scanning, or for identifying formats worth adding to the MIME remaps.

### `report`

Starts a local web server to review duplicate groups and commit deletions.

```bash
find-dupes report /Volumes/Photos
```

**Options:**

| Flag | Default | Description |
|---|---|---|
| `--db <path>` | `<root-dir>/.find-dupes.db` | Path to the SQLite database from a previous scan. Without `<root-dir>`, the root recorded by the scan is used |
| `--port <n>` | `3000` | Port to listen on |
| `--media-port <n>` | `--port` + 1 | Port that streams pictures and videos. Kept apart so videos loading from a slow share never hold up saving decisions (browsers open at most six connections per port) |
| `--dry-run` | off | Log what would be trashed without moving anything |
| `--no-trash-fallback` | off | Report an error instead of using `.find-dupes-trash/` on volumes with no system trash |

Then open [http://localhost:3000](http://localhost:3000) in your browser.

## Workflow

```
scan → review in browser → commit deletes
```

When the folder is on a network share (SMB, NFS, AFP or WebDAV on macOS; CIFS, NFS or SSHFS on Linux; a UNC path or mapped network drive on Windows), `scan` says so when it starts.

On a network share, every tool reads each file on its own: hashing, keyframe sampling and the audio fingerprint each read the whole file, in small requests that each wait on the network. `--stage` copies each file once instead, with the system's file copy (as fast as `cp`), into a local folder, and the tools then read the copy. A copier stays a few files ahead of the analysis, so the network keeps copying while the CPU works; big files copy two at a time, small ones straight away. Copies are deleted as soon as a file is done, and the staging folder (a `find-dupes-staging-*` folder inside `--stage-dir`) is removed when the scan ends or is interrupted. Files whose strategies are all cached are not copied. Every byte scanned is written once to the staging disk, so for a large library consider pointing `--stage-dir` at an external SSD. `--stage` is on by default when the folder is on a network share (`--no-stage` turns it off); if the staging disk is short of space it falls back to reading in place. `scan` ignores `--stage` when the folder is on a local disk.

The scan is incremental: if you add files to a directory and re-scan, only the new files are fingerprinted. If you add a new strategy (e.g. you install `fpcalc` later), it will run the new strategy on all files without re-running existing ones.

Scans also reuse each other's caches. Scanning a folder picks up the results of earlier scans of its subfolders (their `.find-dupes.db`) and of the folders above it, for every file that hasn't changed since; the scan says how many files it reused and from where. The other databases are only read, never changed.

The report shows the groups that free the most space first: the size of every copy except the one recommended to keep. Groups with no recommended copy (files that only share parts) rank by their total size, and ties go to the closer match.

Decisions made in the report UI are saved to the database immediately. The `Commit Deletes` button performs the actual file deletions (or prints a dry-run summary with `--dry-run`).

### Network volumes (NAS)

Mounted network shares (SMB/AFP/NFS) have no system trash, so macOS refuses to trash files on them. For files on such a volume, commit moves them to `.find-dupes-trash/` at the root of that volume instead, keeping their path below the volume root so they stay recoverable — delete that directory yourself once you're happy with the result. Pass `--no-trash-fallback` to have commit report an error for those files instead.

## Further reading

| File | Description |
|---|---|
| [src/cache/cacheStore.md](src/cache/cacheStore.md) | Why SQLite, WAL mode, and the re-cluster-on-scan design |
| [src/reporter/ui/README.md](src/reporter/ui/README.md) | Svelte 5 UI structure and dev workflow |
