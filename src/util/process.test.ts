import { it, expect } from 'vitest';
import { runProcess, mediaTimeoutMs } from './process.js';

it('collects stdout as a buffer', async () => {
  const { stdout, code } = await runProcess('/bin/echo', ['hello']);
  expect(stdout.toString()).toBe('hello\n');
  expect(code).toBe(0);
});

it('kills and rejects a process that exceeds its timeout', async () => {
  await expect(runProcess('/bin/sleep', ['5'], { timeoutMs: 100 })).rejects.toThrow(/timed out/);
});

it('rejects on a non-zero exit unless failures are allowed', async () => {
  await expect(runProcess('/bin/sh', ['-c', 'echo oops >&2; exit 3'])).rejects.toThrow(/code 3: oops/);
  const r = await runProcess('/bin/sh', ['-c', 'exit 3'], { allowFailure: true });
  expect(r.code).toBe(3);
});

it('scales media timeouts with duration', () => {
  expect(mediaTimeoutMs(100)).toBeLessThan(mediaTimeoutMs(10_000));
});
