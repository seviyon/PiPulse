import { afterEach, describe, expect, it, vi } from 'vitest';
import { fuzz } from './fuzz.js';

describe('the fuzz settings', () => {
  afterEach(() => vi.unstubAllEnvs());

  const set = (seed: string | undefined, runs: string | undefined) => {
    vi.stubEnv('PIPULSE_FUZZ_SEED', seed);
    vi.stubEnv('PIPULSE_FUZZ_RUNS', runs);
  };

  it('are fixed unless the environment overrides them', () => {
    set(undefined, undefined);
    expect(fuzz(500)).toEqual({ seed: 20261204, numRuns: 500 });
    set('-7', '200000');
    expect(fuzz(500)).toEqual({ seed: -7, numRuns: 200000 });
    set('0', '1');
    expect(fuzz(500)).toEqual({ seed: 0, numRuns: 1 });
  });

  it.each(['abc', '', ' ', '0', '-1', '1.5', '10k', 'Infinity'])(
    'refuse %j as a run count',
    (runs) => {
      set(undefined, runs);
      expect(() => fuzz(500)).toThrow(/PIPULSE_FUZZ_RUNS must be a positive integer/);
    }
  );

  it.each(['abc', '', ' ', '1.5', 'NaN'])('refuse %j as a seed', (seed) => {
    set(seed, undefined);
    expect(() => fuzz(500)).toThrow(/PIPULSE_FUZZ_SEED must be an integer/);
  });
});
