import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';

/** What a path is stored on. */
export type VolumeInfo = {
  network: boolean;
  /** Filesystem or drive type: `smbfs`, `nfs`, `cifs`, `apfs`, `network drive`, `UNC path`… */
  type: string;
  /** Where a network volume comes from, e.g. `//user@nas/Movies` or `\\nas\Movies`. */
  source?: string;
  mountPoint: string;
};

/** Filesystem types that are network mounts, on macOS and Linux. */
const NETWORK_TYPES = new Set([
  'smbfs', 'afpfs', 'nfs', 'nfs4', 'webdav', 'cifs', 'smb3', 'ncpfs', 'davfs', '9p',
  'fuse.sshfs', 'sshfs', 'fuse.rclone', 'ftp',
]);

type Mount = { source: string; mountPoint: string; type: string };

/** The mount containing `path`: the longest mount point that is `path` or one of its parents. */
const containing = (mounts: Mount[], path: string): Mount | undefined =>
  mounts
    .filter((m) => m.mountPoint === '/' || path === m.mountPoint || path.startsWith(`${m.mountPoint}/`))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];

const toInfo = (m: Mount | undefined): VolumeInfo | null => {
  if (!m) return null;
  const network = NETWORK_TYPES.has(m.type);
  return network
    ? { network, type: m.type, source: m.source, mountPoint: m.mountPoint }
    : { network, type: m.type, mountPoint: m.mountPoint };
};

/** Parses macOS `mount` output: `<source> on <mount point> (<type>, <flags>…)`. */
export const parseMacMount = (output: string, path: string): VolumeInfo | null => {
  const mounts: Mount[] = [];
  for (const line of output.split('\n')) {
    const m = /^(.+?) on (.+) \(([^,)]+)[^)]*\)$/.exec(line.trim());
    if (m) mounts.push({ source: m[1], mountPoint: m[2], type: m[3] });
  }
  return toInfo(containing(mounts, path));
};

/** Parses Linux `/proc/mounts`; fields are space-separated with spaces escaped as `\040`. */
export const parseProcMounts = (text: string, path: string): VolumeInfo | null => {
  const unescape = (s: string) => s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  const mounts: Mount[] = [];
  for (const line of text.split('\n')) {
    const [source, mountPoint, type] = line.trim().split(/\s+/);
    if (source && mountPoint && type) mounts.push({ source: unescape(source), mountPoint: unescape(mountPoint), type });
  }
  return toInfo(containing(mounts, path));
};

/** Win32_LogicalDisk drive types worth naming; 4 is a mapped network drive. */
const WINDOWS_DRIVE_TYPES: Record<number, string> = { 2: 'removable disk', 3: 'local disk', 4: 'network drive', 5: 'optical disc', 6: 'RAM disk' };

/** Parses `Get-CimInstance Win32_LogicalDisk | ConvertTo-Json` for one drive. */
export const parseWindowsDisk = (json: string, drive: string): VolumeInfo | null => {
  let disk: { DriveType?: number; ProviderName?: string | null };
  try {
    disk = JSON.parse(json) as typeof disk;
  } catch {
    return null;
  }
  if (typeof disk?.DriveType !== 'number') return null;
  const type = WINDOWS_DRIVE_TYPES[disk.DriveType] ?? 'unknown drive';
  return disk.DriveType === 4
    ? { network: true, type, ...(disk.ProviderName ? { source: disk.ProviderName } : {}), mountPoint: drive }
    : { network: false, type, mountPoint: drive };
};

type Run = (cmd: string, args: string[]) => Promise<string>;

const defaultRun: Run = async (cmd, args) =>
  (await promisify(execFile)(cmd, args, { timeout: 10_000, windowsHide: true })).stdout;

/**
 * Says whether `path` is on a network share, and which. Null when it can't be told (the
 * platform tool failed or is missing); detection is advisory, so callers carry on without it.
 *
 * macOS reads `mount`, Linux `/proc/mounts`, Windows treats `\\server\share` paths as network
 * and asks PowerShell about drive letters (mapped drives are Win32_LogicalDisk type 4).
 */
export const describeVolume = async (
  path: string,
  { platform = process.platform, run = defaultRun }: { platform?: NodeJS.Platform; run?: Run } = {},
): Promise<VolumeInfo | null> => {
  try {
    if (platform === 'win32') {
      const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/.exec(path);
      if (unc) {
        const share = `\\\\${unc[1]}\\${unc[2]}`;
        return { network: true, type: 'UNC path', source: share, mountPoint: share };
      }
      const drive = /^([A-Za-z]):/.exec(path);
      if (!drive) return null;
      const id = `${drive[1].toUpperCase()}:`;
      const out = await run('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${id}'" | Select-Object DriveType,ProviderName | ConvertTo-Json -Compress`,
      ]);
      return parseWindowsDisk(out.trim(), id);
    }
    // Resolve symlinks so /tmp → /private/tmp and the like match their real mount.
    let real = path;
    try { real = realpathSync(path); } catch { /* use as given */ }
    if (platform === 'darwin') return parseMacMount(await run('mount', []), real);
    if (platform === 'linux') return parseProcMounts(await readFile('/proc/mounts', 'utf8'), real);
    return null;
  } catch {
    return null;
  }
};
