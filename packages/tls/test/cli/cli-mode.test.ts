import { existsSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../src/cli.js';
import { paths, readState, writeState } from '../../src/ca/layout.js';
import { testContext, type TestContext } from '../cli-context.js';
import { fixture, tempDir } from '../helpers.js';
import { takeSnapshot, type Snapshot } from '../snapshot.js';

let dir: string;
let ctx: TestContext;

/** An initialised CA, made once; each test starts from a copy of it in its own folder. */
let initialised: Snapshot;
beforeAll(async () => {
  initialised = await takeSnapshot(async (snap) => {
    expect(await main(['init'], testContext(snap))).toBe(0);
  });
});
afterAll(() => initialised.dispose());

beforeEach(() => {
  dir = tempDir();
  ctx = testContext(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('enable', () => {
  it('refuses without a CA', async () => {
    expect(await main(['enable', '--yes'], ctx)).toBe(1);
    expect(ctx.errors.join('\n')).toContain('docker compose run --rm pipulse-tls pipulse tls init');
  });

  it('switches to HTTPS and says what changed and what to restart', async () => {
    initialised.restore(dir);
    const run = testContext(dir);
    expect(await main(['enable', '--yes'], run)).toBe(0);
    expect(readState(ctx.layout)).toBe('https');
    const text = run.lines.join('\n');
    expect(text).toContain('docker compose restart pipulse');
    expect(text).toContain('Old http:// bookmarks now fail');
    expect(text).toMatch(/CA SHA-256/);
  });

  it('refuses while PIPULSE_TLS=off would override it', async () => {
    initialised.restore(dir);
    const run = testContext(dir);
    run.env['PIPULSE_TLS'] = 'off';
    expect(await main(['enable', '--yes'], run)).toBe(1);
    expect(run.errors.join('\n')).toContain('PIPULSE_TLS=off');
    expect(readState(ctx.layout)).toBeUndefined();
  });
});

describe('enable leaves things alone until confirmed, and when nothing is to do', () => {
  it('declining a repair-needing enable repairs nothing; confirming repairs and says so', async () => {
    initialised.restore(dir);
    unlinkSync(paths(ctx.layout).publicCa);
    const declined = testContext(dir, { tty: true, ask: async () => false }); // answers no
    expect(await main(['enable'], declined)).toBe(1);
    expect(declined.errors.join('\n')).toContain('nothing changed');
    expect(existsSync(paths(ctx.layout).publicCa)).toBe(false);
    const confirmed = testContext(dir);
    expect(await main(['enable', '--yes'], confirmed)).toBe(0);
    expect(confirmed.lines.join('\n')).toContain('repaired ca.crt');
    expect(existsSync(paths(ctx.layout).publicCa)).toBe(true);
  });

  it('says it is already on, without a restart, when HTTPS is on and healthy', async () => {
    initialised.restore(dir);
    writeState(ctx.layout, 'https');
    const run = testContext(dir);
    expect(await main(['enable', '--yes'], run)).toBe(0);
    expect(run.lines.join('\n')).toContain('already on and healthy');
  });
});

describe('enable and what it leaves behind', () => {
  it('does not say it is already on when the server is not healthy', async () => {
    initialised.restore(dir);
    writeState(ctx.layout, 'https');
    const run = testContext(dir, { health: async () => ({ code: 1, message: 'not answering' }) });
    expect(await main(['enable', '--yes'], run)).toBe(0);
    expect(run.lines.join('\n')).not.toContain('already on');
    expect(run.lines.join('\n')).toContain('docker compose restart pipulse');
  });

  it('leaves no state.json behind when a switch fails and there was none', async () => {
    initialised.restore(dir);
    const run = testContext(dir);
    run.env['PIPULSE_TLS'] = 'maybe';
    expect(await main(['enable', '--yes'], run)).toBe(1);
    expect(existsSync(paths(ctx.layout).state)).toBe(false);
  });
});

describe('enable over an operator certificate that has expired', () => {
  const operator = () => {
    const cert = join(dir, 'op.crt');
    const key = join(dir, 'op.key');
    const ca = join(dir, 'op-ca.crt');
    writeFileSync(cert, fixture('expired.crt') + fixture('intermediate.crt'), { mode: 0o644 });
    writeFileSync(key, fixture('expired.key'), { mode: 0o600 });
    writeFileSync(ca, fixture('root-ca.crt'), { mode: 0o644 });
    return testContext(dir, {
      env: {
        PIPULSE_TLS_DIR: dir,
        PIPULSE_TLS_CERT: cert,
        PIPULSE_TLS_KEY: key,
        PIPULSE_TLS_CA: ca
      }
    });
  };

  it('is refused like a generated one, unless --allow-expired', async () => {
    const refused = operator();
    expect(await main(['enable', '--yes'], refused)).toBe(1);
    expect(refused.errors.join('\n')).toMatch(/your certificate expired on .*--allow-expired/);
    expect(readState(refused.layout)).toBeUndefined();
    const allowed = operator();
    expect(await main(['enable', '--yes', '--allow-expired'], allowed)).toBe(0);
    expect(readState(allowed.layout)).toBe('https');
  });
});

describe('enable and disable over an operator certificate with no TLS folder yet', () => {
  it('create the folder and the state (setup never makes it after a 6b-1 install)', async () => {
    const tls = join(dir, 'tls');
    const cert = join(dir, 'op.crt');
    const key = join(dir, 'op.key');
    const ca = join(dir, 'op-ca.crt');
    writeFileSync(cert, fixture('leaf.crt') + fixture('intermediate.crt'), { mode: 0o644 });
    writeFileSync(key, fixture('leaf.key'), { mode: 0o600 });
    writeFileSync(ca, fixture('root-ca.crt'), { mode: 0o644 });
    const run = testContext(dir, {
      layout: { ...ctx.layout, tlsDir: tls, caRoot: tls },
      env: {
        PIPULSE_TLS_DIR: tls,
        PIPULSE_TLS_CERT: cert,
        PIPULSE_TLS_KEY: key,
        PIPULSE_TLS_CA: ca
      }
    });
    expect(existsSync(tls)).toBe(false);
    expect(await main(['enable', '--yes'], run)).toBe(0);
    expect(readState(run.layout)).toBe('https');
    expect(existsSync(join(tls, '.pipulse-tls.lock'))).toBe(false); // released
    expect(await main(['disable', '--yes'], run)).toBe(0);
    expect(readState(run.layout)).toBe('legacy-http');
  });
});

describe('enable over a certificate browsers would refuse', () => {
  const DAY = 86_400_000;

  it('refuses an expired generated certificate and changes nothing', async () => {
    initialised.restore(dir);
    const later = testContext(dir);
    later.setNow(ctx.now() + 100 * DAY);
    expect(await main(['enable', '--yes'], later)).toBe(1);
    expect(later.errors.join('\n')).toMatch(/the certificate expired on .*renew --force/);
    expect(readState(ctx.layout)).toBeUndefined();
  });

  it('refuses a certificate that is not valid yet, pointing at the clock', async () => {
    initialised.restore(dir);
    const earlier = testContext(dir);
    earlier.setNow(ctx.now() - 10 * DAY);
    expect(await main(['enable', '--yes'], earlier)).toBe(1);
    expect(earlier.errors.join('\n')).toMatch(/not valid until .*clock/);
    expect(readState(ctx.layout)).toBeUndefined();
  });
});

describe('disable', () => {
  it('needs --allow-insecure when sign-in is configured', async () => {
    writeState(ctx.layout, 'https');
    ctx.env['PIPULSE_ADMIN_PASSWORD_HASH_FILE'] = '/etc/pipulse/admin.hash';
    expect(await main(['disable', '--yes'], ctx)).toBe(1);
    expect(ctx.errors.join('\n')).toContain('--allow-insecure');
    expect(readState(ctx.layout)).toBe('https');
    expect(await main(['disable', '--yes', '--allow-insecure'], ctx)).toBe(0);
    expect(readState(ctx.layout)).toBe('legacy-http');
  });

  it('refuses while PIPULSE_TLS=on would override it', async () => {
    writeState(ctx.layout, 'https');
    ctx.env['PIPULSE_TLS'] = 'on';
    expect(await main(['disable', '--yes'], ctx)).toBe(1);
  });
});
