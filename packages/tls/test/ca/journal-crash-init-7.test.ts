import { beforeAll, describe, expect, it } from 'vitest';
import {
  countPoints,
  crashInitRange,
  freshContext,
  init,
  removeDir,
  slice
} from './journal-kit.js';

// Crash points of init, slice 7 of 8 (the 8 files together cover every point).
describe('recover after a crash at every hook point', () => {
  let initPoints: number;
  beforeAll(async () => {
    const context = freshContext();
    initPoints = await countPoints((hook) => init(context, hook));
    removeDir(context);
  });

  it('init: ends with nothing or one complete CA, every time', async () => {
    expect(initPoints).toBeGreaterThan(10);
    await crashInitRange(...slice(initPoints, 6, 8));
  }, 60_000);
});
