import { it, expect, vi } from 'vitest';
import { createAudioFingerprintStrategy, toFixedHex } from './audioFingerprint.js';
import { createMediaContext } from '../media/context.js';

const FAKE_HEX = 'a'.repeat(240 * 8); // 1920-char hex string (mocked pre-converted output)
const mockRunFpcalc = vi.fn().mockResolvedValue(FAKE_HEX);

it('returns the fpcalc fingerprint', async () => {
  const strategy = createAudioFingerprintStrategy({ runFpcalc: mockRunFpcalc });
  const result = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(result.fingerprint).toBe(FAKE_HEX);
});

it('fingerprint is fixed-length hex (MAX_INTEGERS * 8 chars)', async () => {
  // Simulate defaultRunFpcalc behaviour by passing a runFpcalc that mimics toFixedHex output
  const rawIntegers = Array.from({ length: 300 }, (_, i) => String(i - 100)).join(',');
  const runFpcalc = vi.fn().mockImplementation(async () => {
    // Reproduce toFixedHex inline so we can assert the contract
    const integers = rawIntegers.split(',').map((s) => parseInt(s, 10));
    const truncated = integers.slice(0, 240);
    while (truncated.length < 240) truncated.push(0);
    return truncated.map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
  });
  const strategy = createAudioFingerprintStrategy({ runFpcalc });
  const result = await strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' });
  expect(result.fingerprint).toHaveLength(240 * 8); // 1920 hex chars
  expect(result.fingerprint).toMatch(/^[0-9a-f]+$/);
});

it('only applies to videos', () => {
  const strategy = createAudioFingerprintStrategy({ runFpcalc: mockRunFpcalc });
  expect(strategy.supportedMimeTypes.every((m) => m.startsWith('video/'))).toBe(true);
});

it('propagates fpcalc errors', async () => {
  const failFpcalc = vi.fn().mockRejectedValue(new Error('fpcalc not found'));
  const strategy = createAudioFingerprintStrategy({ runFpcalc: failFpcalc });
  await expect(strategy.analyze({ path: '/fake/video.mp4', mimeType: 'video/mp4' })).rejects.toThrow('fpcalc not found');
});

it('strategy name is audioFingerprint', () => {
  const strategy = createAudioFingerprintStrategy({ runFpcalc: mockRunFpcalc });
  expect(strategy.name).toBe('audioFingerprint');
});

it('takes the first 240 values of the shared full-length fingerprint', async () => {
  let calls = 0;
  const fpcalc = async () => {
    calls++;
    return Uint32Array.from({ length: 500 }, (_, i) => i);
  };
  const ctx = createMediaContext();
  const strategy = createAudioFingerprintStrategy({ fpcalc });
  const result = await strategy.analyze({ path: '/v.mp4', mimeType: 'video/mp4' }, ctx);
  expect(result.fingerprint).toHaveLength(240 * 8);
  expect(result.fingerprint.slice(8, 16)).toBe('00000001');
  await createAudioFingerprintStrategy({ fpcalc }).analyze({ path: '/v.mp4', mimeType: 'video/mp4' }, ctx);
  expect(calls).toBe(1);
});

it('zero-pads short fingerprints', () => {
  expect(toFixedHex([0xffffffff])).toBe('ffffffff' + '0'.repeat(239 * 8));
});
