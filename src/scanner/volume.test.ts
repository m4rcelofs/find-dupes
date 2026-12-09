import { describe, it, expect } from 'vitest';
import { parseMacMount, parseProcMounts, parseWindowsDisk, describeVolume } from './volume.js';

const MAC_MOUNT = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
//marcelo@nas._smb._tcp.local/Movies on /Volumes/Movies (smbfs, nodev, nosuid, mounted by marcelo)
nas:/export/photos on /Volumes/My Photos (nfs, nodev, nosuid, mounted by marcelo)
/dev/disk5s1 on /Volumes/Backup Disk (apfs, local, nodev, nosuid, journaled)`;

describe('parseMacMount', () => {
  it('finds an SMB share by the longest matching mount point', () => {
    expect(parseMacMount(MAC_MOUNT, '/Volumes/Movies/Series/a.mkv')).toEqual({
      network: true, type: 'smbfs', source: '//marcelo@nas._smb._tcp.local/Movies', mountPoint: '/Volumes/Movies',
    });
  });

  it('handles mount points with spaces', () => {
    expect(parseMacMount(MAC_MOUNT, '/Volumes/My Photos/2020')).toMatchObject({ network: true, type: 'nfs' });
  });

  it('reports local disks as local', () => {
    expect(parseMacMount(MAC_MOUNT, '/Volumes/Backup Disk/x')).toMatchObject({ network: false, type: 'apfs' });
    expect(parseMacMount(MAC_MOUNT, '/System/Volumes/Data/Users/marcelo/Movies')).toMatchObject({ network: false, mountPoint: '/System/Volumes/Data' });
  });

  it('does not match a mount point that is only a string prefix', () => {
    expect(parseMacMount(MAC_MOUNT, '/Volumes/Movies2/a')).toMatchObject({ network: false, mountPoint: '/' });
  });
});

describe('parseProcMounts', () => {
  const PROC = `/dev/nvme0n1p2 / ext4 rw,relatime 0 0
//nas/media /mnt/media cifs rw,vers=3.1.1 0 0
nas:/export /mnt/nfs\\040share nfs4 rw 0 0
user@host:/data /mnt/ssh fuse.sshfs rw 0 0`;

  it('finds CIFS, NFS and SSHFS mounts', () => {
    expect(parseProcMounts(PROC, '/mnt/media/film.mkv')).toEqual({ network: true, type: 'cifs', source: '//nas/media', mountPoint: '/mnt/media' });
    expect(parseProcMounts(PROC, '/mnt/nfs share/a')).toMatchObject({ network: true, type: 'nfs4', mountPoint: '/mnt/nfs share' });
    expect(parseProcMounts(PROC, '/mnt/ssh/a')).toMatchObject({ network: true, type: 'fuse.sshfs' });
  });

  it('reports the root filesystem as local', () => {
    expect(parseProcMounts(PROC, '/home/me/videos')).toMatchObject({ network: false, type: 'ext4', mountPoint: '/' });
  });
});

describe('parseWindowsDisk', () => {
  it('reads a mapped network drive', () => {
    expect(parseWindowsDisk('{"DriveType":4,"ProviderName":"\\\\\\\\nas\\\\Movies"}', 'Z:')).toEqual({
      network: true, type: 'network drive', source: '\\\\nas\\Movies', mountPoint: 'Z:',
    });
  });

  it('reads a local disk', () => {
    expect(parseWindowsDisk('{"DriveType":3,"ProviderName":null}', 'C:')).toEqual({ network: false, type: 'local disk', mountPoint: 'C:' });
  });

  it('returns null for unreadable output', () => {
    expect(parseWindowsDisk('', 'C:')).toBeNull();
  });
});

describe('describeVolume', () => {
  it('treats a Windows UNC path as a network share without running anything', async () => {
    const run = async () => { throw new Error('should not run'); };
    expect(await describeVolume('\\\\nas\\Movies\\Series', { platform: 'win32', run })).toEqual({
      network: true, type: 'UNC path', source: '\\\\nas\\Movies', mountPoint: '\\\\nas\\Movies',
    });
  });

  it('asks PowerShell about a drive letter on Windows', async () => {
    const calls: string[][] = [];
    const run = async (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return '{"DriveType":4,"ProviderName":"\\\\\\\\nas\\\\Movies"}'; };
    expect(await describeVolume('Z:\\Series', { platform: 'win32', run })).toMatchObject({ network: true, mountPoint: 'Z:' });
    expect(calls[0][0]).toBe('powershell');
    expect(calls[0].join(' ')).toContain("DeviceID='Z:'");
  });

  it('returns null when the platform tool fails', async () => {
    const run = async () => { throw new Error('boom'); };
    expect(await describeVolume('/Volumes/Movies', { platform: 'darwin', run })).toBeNull();
  });

  it('describes a real local path on this machine', async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return;
    expect(await describeVolume(import.meta.dirname)).toMatchObject({ network: false });
  });
});
