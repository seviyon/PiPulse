import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type PiPulseDb } from '@pipulse/storage';
import { ALERT_CHECK_STALE_MS, createHealth, READING_STALE_MS } from '../src/health.js';
import { buildServer } from '../src/index.js';
import { hashPassword, parsePasswordHash, type PasswordHash } from '../src/auth.js';

let db: PiPulseDb;
let mono: number;
beforeEach(() => {
  db = openDb(':memory:');
  mono = 0;
});
afterEach(() => db.close());

let passwordHash: PasswordHash;
beforeAll(async () => {
  passwordHash = parsePasswordHash(await hashPassword('secret', { N: 1024, r: 8, p: 1 }));
});

describe('createHealth', () => {
  it('is unhealthy until the first reading, then healthy while readings arrive', () => {
    const health = createHealth(db, { monotonic: () => mono, trackReadings: true });
    // A version that starts but can't collect must not look healthy (the container must report unhealthy).
    expect(health.check()).toEqual({ ok: false, problems: ['no readings yet'] });
    mono += 5_000;
    health.markReading();
    expect(health.check()).toEqual({ ok: true, problems: [] });
    mono += READING_STALE_MS - 1;
    health.markReading();
    mono += READING_STALE_MS - 1;
    expect(health.check().ok).toBe(true);
  });

  it('reports no readings for 5 min, on the monotonic clock only', () => {
    const health = createHealth(db, { monotonic: () => mono, trackReadings: true });
    health.markReading();
    mono += READING_STALE_MS;
    expect(health.check()).toEqual({ ok: false, problems: ['no readings for 5 min'] });
  });

  it('ignores the wall clock (an NTP jump does not flip it)', () => {
    const realNow = Date.now;
    const health = createHealth(db, { monotonic: () => mono, trackReadings: true });
    health.markReading();
    Date.now = () => realNow() + 10 * 60 * 60_000;
    try {
      expect(health.check().ok).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  it('skips the reading check when not tracking readings', () => {
    const health = createHealth(db, { monotonic: () => mono });
    mono += READING_STALE_MS * 10;
    expect(health.check().ok).toBe(true);
  });

  it('reports the database once it is unusable', () => {
    const health = createHealth(db, { monotonic: () => mono });
    db.close();
    expect(health.check()).toEqual({ ok: false, problems: ['database unavailable'] });
    db = openDb(':memory:');
  });
});

describe('GET /api/health', () => {
  it('reports monitoring and transport, 503 naming the problem when monitoring fails', async () => {
    const health = createHealth(db, { monotonic: () => mono, trackReadings: true });
    const app = buildServer(db, { health });
    let res = await app.inject('/api/health');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'failing',
      monitoring: 'failing',
      transport: 'http',
      problems: ['no readings yet']
    });
    health.markReading();
    expect((await app.inject('/api/health')).json()).toEqual({
      status: 'ok',
      monitoring: 'ok',
      transport: 'http'
    });
    mono += READING_STALE_MS;
    res = await app.inject('/api/health');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: 'failing', problems: ['no readings for 5 min'] });
    await app.close();
  });

  it('is degraded, not failing, over HTTP with sign-in configured', async () => {
    const app = buildServer(db, { auth: { passwordHash } });
    const res = await app.inject('/api/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'degraded',
      monitoring: 'ok',
      transport: 'http',
      reasons: ['http-with-sign-in']
    });
    await app.close();
  });

  it('stays public when reads are protected', async () => {
    const app = buildServer(db, { auth: { passwordHash, protectReads: true } });
    expect((await app.inject('/api/config')).statusCode).toBe(401);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
    await app.close();
  });

  it('leaves the bare /health liveness route as it was', async () => {
    const app = buildServer(db);
    expect((await app.inject('/health')).json()).toEqual({ status: 'ok' });
    await app.close();
  });
});

describe('createHealth alert checks', () => {
  it('fails once no alert check has finished for 2 minutes', () => {
    const health = createHealth(db, { monotonic: () => mono, trackAlertChecks: true });
    expect(health.check().ok).toBe(true);
    mono += ALERT_CHECK_STALE_MS - 1;
    health.markAlertCheck();
    mono += ALERT_CHECK_STALE_MS - 1;
    expect(health.check().ok).toBe(true);
    mono += 1;
    expect(health.check()).toEqual({ ok: false, problems: ['alert checks stopped'] });
  });
});
