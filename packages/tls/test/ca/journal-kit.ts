import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { buildConstraints } from '../../src/ca/constraints.js';
import type { FsHook } from '../../src/common/files.js';
import { readTxn, recover, runTransaction } from '../../src/ca/journal.js';
import { listBackups, paths, pub, readMeta, type Layout } from '../../src/ca/layout.js';
import {
  checkCa,
  checkLeaf,
  prepareWork,
  repairPublic,
  stageNewCa,
  validateStage,
  type IssueContext
} from '../../src/ca/material.js';
import { SimulatedCrash } from '../../src/common/files.js';
import { tempDir } from '../helpers.js';
import { TEST_OPENSSL } from '../openssl.js';

/** Shared by the journal test files; each file keeps its own `ctx` (one worker per file). */
export const NOW = Date.now();
export const { constraints } = buildConstraints({ hostname: 'io', names: [], subnets: [] });

export function freshContext(): IssueContext {
  const dir = tempDir();
  const layout: Layout = {
    tlsDir: dir,
    caRoot: dir,
    uid: process.getuid!(),
    gid: process.getgid!(),
    privateGid: process.getgid!()
  };
  prepareWork(layout);
  return {
    env: {},
    layout,
    openssl: TEST_OPENSSL,
    now: () => NOW,
    hostname: () => 'io',
    addresses: () => []
  };
}

export const dirOf = (context: IssueContext) => context.layout.tlsDir;
export const removeDir = (context: IssueContext) =>
  rmSync(dirOf(context), { recursive: true, force: true });

/**
 * Copies a folder's whole content, bytes, modes and times, into another one. Nothing in the
 * material records an absolute path (the journal and the metadata name files relative to the
 * folder), so a copy in a new folder is the same state as the original.
 */
export function copyInto(from: string, to: string): void {
  for (const name of readdirSync(from))
    cpSync(join(from, name), join(to, name), { recursive: true, preserveTimestamps: true });
}

/** A fresh context whose folder starts as an exact copy of `snapshot`. */
export function contextFrom(snapshot: string): IssueContext {
  const context = freshContext();
  copyInto(snapshot, dirOf(context));
  return context;
}

/** Makes the first CA the normal way (a clean init transaction). */
export async function init(context: IssueContext, hook?: FsHook) {
  return runTransaction(context.layout, {
    kind: 'init',
    now: NOW,
    ...(hook ? { hook } : {}),
    stage: async (dirs) => {
      await stageNewCa({ ...context, hook }, dirs, constraints, []);
    },
    validate: (dirs) => {
      validateStage(dirs, pub(context.layout));
    }
  });
}

export async function newCa(context: IssueContext, hook?: FsHook) {
  return runTransaction(context.layout, {
    kind: 'new-ca',
    now: NOW + 1000,
    ...(hook ? { hook } : {}),
    stage: async (dirs, backup) => {
      await stageNewCa({ ...context, hook }, dirs, constraints, [
        ...listBackups(context.layout),
        ...(backup
          ? [{ name: backup, fingerprint: activeFingerprint(context), createdAt: NOW }]
          : [])
      ]);
    },
    validate: (dirs) => {
      validateStage(dirs, pub(context.layout));
    }
  });
}

export const activeFingerprint = (context: IssueContext) => {
  const check = checkCa(paths(context.layout).caDir);
  return check.kind === 'ok' ? check.ca.fingerprint : '';
};

/** One CA, its public copies and a leaf that verifies against it; or nothing at all. */
export function consistent(context: IssueContext): string | 'nothing' {
  const p = paths(context.layout);
  expect(readTxn(context.layout)).toBeUndefined();
  const leftovers = readdirSync(dirOf(context)).filter((name) =>
    /^(ca\.next-|\.next-)|\.tmp$/.test(name)
  );
  expect(leftovers).toEqual([]);
  const check = checkCa(p.caDir);
  if (check.kind === 'none') {
    expect(existsSync(p.publicCa) || existsSync(p.bundle)).toBe(false);
    return 'nothing';
  }
  expect(check.kind).toBe('ok');
  if (check.kind !== 'ok') throw new Error('unreachable');
  expect(readFileSync(p.publicCa, 'utf8')).toBe(check.ca.certPem);
  expect(readMeta(context.layout)?.fingerprint).toBe(check.ca.fingerprint);
  expect(checkLeaf(p.bundle, check.ca, pub(context.layout)).kind).toBe('ok');
  return check.ca.fingerprint;
}

/** How many hook calls a clean run makes. */
export async function countPoints(run: (hook: FsHook) => Promise<unknown>): Promise<number> {
  let n = 0;
  await run(() => {
    n++;
  });
  return n;
}

/** The hook hits of init and of new-ca, and a folder holding the CA that new-ca starts from. */
export async function countAll(): Promise<{
  initPoints: number;
  newCaPoints: number;
  afterInit: string;
}> {
  const context = freshContext();
  const initPoints = await countPoints((hook) => init(context, hook));
  // The folder as init leaves it: new-ca's crash runs all start from a copy of it.
  const afterInit = freshContext();
  copyInto(dirOf(context), dirOf(afterInit));
  const newCaPoints = await countPoints((hook) => newCa(context, hook));
  removeDir(context);
  return { initPoints, newCaPoints, afterInit: dirOf(afterInit) };
}

/** The k-th of `parts` slices of 0..total-1 (the slices together cover every point once). */
export const slice = (total: number, part: number, parts: number): [number, number] => [
  Math.floor((total * part) / parts),
  Math.floor((total * (part + 1)) / parts)
];

/** init crashes at points [from, to): ends with nothing or one complete CA, every time. */
export async function crashInitRange(from: number, to: number): Promise<void> {
  for (let k = from; k < to; k++) {
    const ctx = freshContext();
    let calls = 0;
    await expect(
      init(ctx, () => {
        if (calls++ === k) throw new SimulatedCrash(`crash at ${k}`);
      })
    ).rejects.toThrow(SimulatedCrash);
    recover(ctx.layout);
    if (consistent(ctx) === 'nothing') {
      await init(ctx);
      expect(consistent(ctx)).not.toBe('nothing');
    }
    removeDir(ctx);
  }
}

/** new-ca crashes at points [from, to), each from a copy of the folder `afterInit` holds. */
export async function crashNewCaRange(afterInit: string, from: number, to: number): Promise<void> {
  for (let k = from; k < to; k++) {
    const ctx = contextFrom(afterInit);
    const old = activeFingerprint(ctx);
    let calls = 0;
    await expect(
      newCa(ctx, () => {
        if (calls++ === k) throw new SimulatedCrash(`crash at ${k}`);
      })
    ).rejects.toThrow(SimulatedCrash);
    recover(ctx.layout);
    const now = consistent(ctx);
    const backups = listBackups(ctx.layout);
    if (now === old) {
      expect(backups).toEqual([]);
    } else {
      expect(backups.map((b) => b.fingerprint)).toEqual([old]);
      // A crash after the new CA landed may leave ca-meta.json listing it
      // before the backup is visible; repairPublic makes them agree.
      const check = checkCa(paths(ctx.layout).caDir);
      if (check.kind === 'ok') repairPublic(ctx, check.ca);
      expect(readMeta(ctx.layout)?.backups.map((b) => b.fingerprint)).toEqual([old]);
    }
    removeDir(ctx);
  }
}

/** Stops a transaction right after `validated` is written, before its first rename. */
export const stopAfterValidated =
  (context: () => IssueContext): FsHook =>
  (point) => {
    if (point === 'rename' && readTxn(context().layout)?.step === 'validated')
      throw new SimulatedCrash('after validated');
  };

/**
 * Crashes inside recover() itself, at each of its own hook points in turn, then
 * runs it again: a half-finished recovery must never be taken for a transaction
 * to finish (the new CA's key already deleted, its public files about to be installed).
 * `start` makes the context in the state to recover from.
 */
export async function crashInsideRecover(
  start: () => Promise<IssueContext>,
  check: (context: IssueContext) => void
): Promise<number> {
  for (let j = 0; ; j++) {
    const ctx = await start();
    expect(readTxn(ctx.layout)?.step).toBe('validated');
    let calls = 0;
    let crashed = false;
    try {
      recover(ctx.layout, () => {
        if (calls++ === j) throw new SimulatedCrash(`recover crash at ${j}`);
      });
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) throw error;
      crashed = true;
    }
    recover(ctx.layout);
    check(ctx);
    removeDir(ctx);
    if (!crashed) return j;
  }
}
