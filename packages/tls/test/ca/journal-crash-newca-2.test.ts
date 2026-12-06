import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countAll, crashNewCaRange, slice } from './journal-kit.js';

// Crash points of new-ca, slice 2 of 6 (the 6 files together cover every point).
describe('recover after a crash at every hook point', () => {
  let newCaPoints: number;
  let afterInit: string;
  beforeAll(async () => {
    ({ newCaPoints, afterInit } = await countAll());
  });
  afterAll(() => rmSync(afterInit, { recursive: true, force: true }));

  it('new-ca: ends with the old CA untouched or the new one plus a backup of the old', async () => {
    expect(newCaPoints).toBeGreaterThan(10);
    await crashNewCaRange(afterInit, ...slice(newCaPoints, 1, 6));
  }, 60_000);
});
