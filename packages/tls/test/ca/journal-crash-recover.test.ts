import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SimulatedCrash } from '../../src/common/files.js';
import { readTxn, recover, runTransaction } from '../../src/ca/journal.js';
import { listBackups, paths } from '../../src/ca/layout.js';
import type { IssueContext } from '../../src/ca/material.js';
import {
  NOW,
  activeFingerprint,
  consistent,
  contextFrom,
  crashInsideRecover,
  dirOf,
  freshContext,
  init,
  newCa,
  removeDir,
  stopAfterValidated
} from './journal-kit.js';

let ctx: IssueContext;
beforeEach(() => {
  ctx = freshContext();
});
afterEach(() => removeDir(ctx));

describe('recover after a crash at every hook point', () => {
  // Each recovery run starts from a copy of a folder stopped right after `validated` was
  // written, made once here instead of staging a CA again for every run.
  let newCaStopped: string;
  let initStopped: string;
  let old = '';
  beforeAll(async () => {
    const a = freshContext();
    await init(a);
    old = activeFingerprint(a);
    await expect(
      newCa(
        a,
        stopAfterValidated(() => a)
      )
    ).rejects.toThrow(SimulatedCrash);
    newCaStopped = dirOf(a);
    const b = freshContext();
    await expect(
      init(
        b,
        stopAfterValidated(() => b)
      )
    ).rejects.toThrow(SimulatedCrash);
    initStopped = dirOf(b);
  });
  afterAll(() => {
    rmSync(newCaStopped, { recursive: true, force: true });
    rmSync(initStopped, { recursive: true, force: true });
  });

  it('new-ca: a crash inside the recovery that discards it still ends on the old CA', async () => {
    const points = await crashInsideRecover(
      async () => contextFrom(newCaStopped),
      (context) => {
        expect(consistent(context)).toBe(old);
        expect(listBackups(context.layout)).toEqual([]);
      }
    );
    expect(points).toBeGreaterThan(0);
  }, 60_000);

  it('init: a crash inside the recovery that completes it still ends on one complete CA', async () => {
    await crashInsideRecover(
      async () => contextFrom(initStopped),
      (context) => expect(consistent(context)).not.toBe('nothing')
    );
  }, 60_000);

  it('reports the error that stopped a change, not one from discarding it', async () => {
    const stage = async () => {
      throw new Error('stage failed');
    };
    await expect(
      runTransaction(ctx.layout, {
        kind: 'init',
        now: NOW,
        hook: (point) => {
          if (point === 'remove') throw new Error('discard failed');
        },
        stage,
        validate: () => undefined
      })
    ).rejects.toThrow('stage failed');
    // The journal survived the failed discard; the next command's recover() finishes the job.
    expect(readTxn(ctx.layout)?.step).toBe('staged');
    expect(recover(ctx.layout)).toBe('discarded');
    expect(consistent(ctx)).toBe('nothing');
  });

  it('never moves the journal backwards when a recovery repeats early steps', async () => {
    await expect(
      init(ctx, (point) => {
        if (point === 'remove' && readTxn(ctx.layout)?.step === 'leaf-installed')
          throw new SimulatedCrash('after leaf-installed');
      })
    ).rejects.toThrow(SimulatedCrash);
    expect(readTxn(ctx.layout)?.step).toBe('leaf-installed');

    const order = [
      'staged',
      'validated',
      'active-ca-moved',
      'new-ca-installed',
      'leaf-installed',
      'committed'
    ];
    let highest = order.indexOf('leaf-installed');
    expect(
      recover(ctx.layout, () => {
        const step = readTxn(ctx.layout)?.step;
        if (step) {
          expect(order.indexOf(step)).toBeGreaterThanOrEqual(highest);
          highest = order.indexOf(step);
        }
      })
    ).toBe('completed');
    expect(consistent(ctx)).not.toBe('nothing');
  });

  it('sweeps an issue-* folder a killed issuance left in the work folder', async () => {
    const stale = join(paths(ctx.layout).work, 'issue-abc123');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'key.pem'), 'secret');
    expect(recover(ctx.layout)).toBe('none');
    expect(existsSync(stale)).toBe(false);
    // and with a journal pending too
    await init(ctx);
    mkdirSync(stale, { recursive: true });
    recover(ctx.layout);
    expect(existsSync(stale)).toBe(false);
  });

  it('a second recover is a no-op', async () => {
    await init(ctx);
    expect(recover(ctx.layout)).toBe('none');
  });
});
