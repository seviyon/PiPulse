import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../../src/cli.js';
import { testContext } from '../cli-context.js';
import { tempDir } from '../helpers.js';

const full = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    fchmodSync: (fd: number, mode: number) => {
      if (full.on) throw new Error('ENOSPC: no space left on device');
      fs.fchmodSync(fd, mode);
    }
  };
});

let dir: string;
afterEach(() => {
  full.on = false;
  rmSync(dir, { recursive: true, force: true });
});

it('export-ca --out leaves no half-made file behind when writing it fails', async () => {
  dir = tempDir();
  expect(await main(['init'], testContext(dir))).toBe(0);
  const out = join(dir, 'ca-copy.crt');
  const run = testContext(dir);
  full.on = true;
  expect(await main(['export-ca', '--out', out], run)).toBe(1);
  expect(run.errors.join('\n')).toMatch(/can't write .*ENOSPC/);
  expect(existsSync(out)).toBe(false);
});
