import { readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SimulatedCrash, type FsHook } from '../../src/common/files.js';
import { JournalError, readTxn, recover, runTransaction, TXN_STEPS } from '../../src/ca/journal.js';
import { listBackups } from '../../src/ca/layout.js';
import type { IssueContext } from '../../src/ca/material.js';
import {
  NOW,
  activeFingerprint,
  consistent,
  dirOf,
  freshContext,
  init,
  newCa,
  removeDir
} from './journal-kit.js';

let ctx: IssueContext;
beforeEach(() => {
  ctx = freshContext();
});
afterEach(() => removeDir(ctx));

describe('runTransaction', () => {
  it('installs a first CA and leaf (init)', async () => {
    expect((await init(ctx)).backup).toBeNull();
    expect(consistent(ctx)).not.toBe('nothing');
  });

  it('replaces the CA and keeps the old one as a backup (new-ca)', async () => {
    await init(ctx);
    const before = activeFingerprint(ctx);
    const { backup } = await newCa(ctx);
    const after = consistent(ctx);
    expect(after).not.toBe(before);
    expect(backup).toMatch(/^ca\.old-/);
    expect(listBackups(ctx.layout).map((b) => b.fingerprint)).toEqual([before]);
  });

  it('two CA changes in the same second get different backup names', async () => {
    await init(ctx);
    const first = await newCa(ctx);
    const second = await newCa(ctx); // the same fixed NOW: the same second
    expect(first.backup).toMatch(/^ca\.old-/);
    expect(second.backup).toMatch(/^ca\.old-/);
    expect(second.backup).not.toBe(first.backup);
    expect(listBackups(ctx.layout)).toHaveLength(2);
  });

  it('a failure while staging leaves the serving CA and leaf untouched', async () => {
    await init(ctx);
    const before = consistent(ctx);
    await expect(
      runTransaction(ctx.layout, {
        kind: 'new-ca',
        now: NOW + 1000,
        stage: async () => {
          throw new Error('openssl failed');
        },
        validate: () => {}
      })
    ).rejects.toThrow('openssl failed');
    expect(consistent(ctx)).toBe(before);
  });

  it('refuses to start while another transaction is unfinished', async () => {
    await init(ctx);
    // Crash just before the active CA would move to its backup folder.
    await expect(
      newCa(ctx, (point, path) => {
        if (point === 'rename' && path.includes('ca.old-')) throw new SimulatedCrash('crash');
      })
    ).rejects.toThrow(SimulatedCrash);
    await expect(newCa(ctx)).rejects.toThrow(/unfinished CA change/);
    recover(ctx.layout);
    await expect(newCa(ctx)).resolves.toBeDefined();
  });
});

describe('what the journal records and when (found by mutation testing)', () => {
  const nothing = { stage: async () => {}, validate: () => {} };

  it('names its errors, so a log line says where they come from', () => {
    expect(new JournalError('x').name).toBe('JournalError');
  });

  it('writes every step to txn.json before the work after it starts', async () => {
    // The step on disk when each later disk change begins: a crash there is recovered from it.
    const seen: string[] = [];
    const hook: FsHook = () => {
      const txn = readTxn(ctx.layout);
      if (txn && seen.at(-1) !== txn.step) seen.push(txn.step);
    };
    await runTransaction(ctx.layout, { kind: 'init', now: NOW, hook, ...nothing });
    expect(seen).toEqual([...TXN_STEPS]);
    expect(readTxn(ctx.layout)).toBeUndefined();
  });

  it('runs the validation, and a validation that refuses leaves nothing behind', async () => {
    const validated: string[] = [];
    await expect(
      runTransaction(ctx.layout, {
        kind: 'init',
        now: NOW,
        stage: async () => {},
        validate: (dirs) => {
          validated.push(dirs.ca);
          throw new Error('the staged CA is not complete');
        }
      })
    ).rejects.toThrow('the staged CA is not complete');
    expect(validated).toHaveLength(1);
    expect(readTxn(ctx.layout)).toBeUndefined();
    expect(readdirSync(dirOf(ctx)).filter((name) => /^(ca\.next-|\.next-)/.test(name))).toEqual([]);
  });

  it('tidies up after an ordinary failure but never after a simulated crash', async () => {
    const crash = () => {
      throw new SimulatedCrash('killed');
    };
    await expect(
      runTransaction(ctx.layout, {
        kind: 'init',
        now: NOW,
        stage: async () => crash(),
        validate: () => {}
      })
    ).rejects.toBeInstanceOf(SimulatedCrash);
    // A killed process cleans nothing: the journal and the stage are what recover() works from.
    expect(readTxn(ctx.layout)?.step).toBe('staged');
    expect(readdirSync(dirOf(ctx)).some((name) => /^ca\.next-/.test(name))).toBe(true);
    expect(recover(ctx.layout)).toBe('discarded');
    expect(readdirSync(dirOf(ctx)).filter((name) => /^(ca\.next-|\.next-)/.test(name))).toEqual([]);
  });
});
