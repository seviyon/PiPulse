import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createTcpServer } from 'node:net';
import { get } from 'node:https';
import { request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { openDb, saveSettings } from '@pipulse/storage';
import { SAVED_RULES_KEY } from '@pipulse/alerts';
import { REFUSE_LINE } from '@pipulse/tls';
import { fixture } from '../../tls/test/helpers.js';

// Runs the built server (root `pretest` builds it) as a real process — the
// Phase 2 exit criterion: plain HTTP and a WebSocket client both get live data.
const serverPath = fileURLToPath(new URL('../dist/server.js', import.meta.url));

let dir: string;

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('api server process', () => {
  it('serves collected metrics over HTTP, pushes live samples over WebSocket, and exits cleanly', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));

    const baseUrl = await Promise.race([
      new Promise<string>((resolve) => {
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          const match = /listening on (http:\/\/\S+)/.exec(stdout);
          if (match?.[1]) resolve(match[1]);
        });
      }),
      once(child, 'exit').then(([code]) => {
        throw new Error(`server exited early with code ${String(code)}: ${stderr}`);
      })
    ]);

    const dashboard = await fetch(`${baseUrl}/`);
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain('<div id="app">');

    const config = (await (await fetch(`${baseUrl}/api/config`)).json()) as {
      plugins: { id: string }[];
      device: { memoryTotalMb: number; kernel: string };
      uptimeMs: number;
    };
    expect(config.plugins.map((plugin) => plugin.id)).toContain('cpu_load');
    expect(config.device.memoryTotalMb).toBeGreaterThan(0);
    expect(config.uptimeMs).toBeGreaterThan(0);
    expect(config.device.kernel).not.toBe('');

    const socket = new WebSocket(`${baseUrl.replace('http', 'ws')}/api/live`);
    type LiveMessage =
      { type: 'snapshot'; samples: { metric: string }[] } | { type: 'sample'; metric: string };
    let resolvePushed: (metric: string) => void;
    let resolveCpuLoad: () => void;
    const pushed = new Promise<string>((resolve) => (resolvePushed = resolve));
    // Plugins finish their first read at different times (cpu_load's takes
    // ~500 ms on CI runners), so wait for cpu_load specifically — from the
    // snapshot if it landed before we connected, else from a pushed sample.
    const cpuLoadSeen = new Promise<void>((resolve) => (resolveCpuLoad = resolve));
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as LiveMessage;
      const metrics =
        message.type === 'snapshot'
          ? message.samples.map((sample) => sample.metric)
          : [message.metric];
      if (message.type === 'sample') resolvePushed(message.metric);
      if (metrics.includes('cpu_load')) resolveCpuLoad();
    });
    // cpu_load/memory_used poll every 5 s, so a pushed sample arrives within ~5 s.
    expect(await pushed).toEqual(expect.any(String));
    await cpuLoadSeen;
    socket.close();

    const latest = (await (await fetch(`${baseUrl}/api/metrics/latest`)).json()) as {
      metric: string;
    }[];
    expect(latest.map((sample) => sample.metric)).toContain('cpu_load');

    const series = (await (
      await fetch(`${baseUrl}/api/metrics/cpu_load/series?from=${Date.now() - 600_000}`)
    ).json()) as {
      resolution: string;
      points: unknown[];
    };
    expect(series.resolution).toBe('raw');
    expect(series.points.length).toBeGreaterThan(0);

    child.kill('SIGTERM');
    const [exitCode] = await once(child, 'exit');
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
  }, 20000);

  it('serves HTTPS from an operator certificate and refuses a mismatched key with one line', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    writeFileSync(cert, fixture('leaf.crt') + fixture('intermediate.crt'));
    writeFileSync(key, fixture('leaf.key'), { mode: 0o600 });
    const env = {
      ...process.env,
      PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
      PIPULSE_HOST: '127.0.0.1',
      PIPULSE_PORT: '0',
      PIPULSE_TLS: 'on',
      PIPULSE_TLS_CERT: cert,
      PIPULSE_TLS_KEY: key
    };
    const ok = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    const line = await new Promise<string>((resolve, reject) => {
      ok.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match =
          /listening on https:\/\/\S+ \(certificate: operator, valid until 2125-01-01, SHA-256 [0-9A-F:]+\)/.exec(
            out
          );
        if (match) resolve(match[0]);
      });
      ok.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${out}`)));
    });
    expect(line).toContain('https://127.0.0.1:');
    ok.kill('SIGTERM');
    await once(ok, 'exit');

    writeFileSync(key, fixture('leaf2.key'), { mode: 0o600 });
    const bad = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let err = '';
    bad.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    const [code] = await once(bad, 'exit');
    expect(code).toBe(1);
    expect(err.trim().split('\n')).toHaveLength(1);
    expect(err.trim()).toMatch(
      /^\[pipulse\] .*the private key does not match the first certificate$/
    );
  }, 20000);

  it('starts with a SEVERE line, not a refusal, when an intermediate has expired', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    const timesync = join(dir, 'timesync');
    writeFileSync(cert, fixture('under-expired.crt') + fixture('expired-intermediate.crt'));
    writeFileSync(key, fixture('under-expired.key'), { mode: 0o600 });
    mkdirSync(timesync);
    writeFileSync(join(timesync, 'synchronized'), '');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'on',
        PIPULSE_TLS_CERT: cert,
        PIPULSE_TLS_KEY: key,
        PIPULSE_TLS_TIMESYNC_DIR: timesync
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes('listening on https://')) resolve();
      });
      child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${err}`)));
    });
    child.kill('SIGTERM');
    await once(child, 'exit');
    expect(err).toContain('[pipulse] SEVERE: the HTTPS certificate is expired');
  }, 20000);

  /** GET over HTTPS without verifying (the test certificates have no trusted root). */
  const insecureJson = (url: string) =>
    new Promise<unknown>((resolve, reject) => {
      get(url, { rejectUnauthorized: false }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }).on('error', reject);
    });

  it('raises the certificate-expired alert for an expired served chain, and has the rules in force', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    const timesync = join(dir, 'timesync');
    writeFileSync(cert, fixture('under-expired.crt') + fixture('expired-intermediate.crt'));
    writeFileSync(key, fixture('under-expired.key'), { mode: 0o600 });
    mkdirSync(timesync);
    writeFileSync(join(timesync, 'synchronized'), '');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'on',
        PIPULSE_TLS_CERT: cert,
        PIPULSE_TLS_KEY: key,
        PIPULSE_TLS_TIMESYNC_DIR: timesync
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    const base = await new Promise<string>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match = /listening on (https:\/\/\S+)/.exec(out);
        if (match?.[1]) resolve(match[1]);
      });
      child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${err}`)));
    });
    const alerts = (await insecureJson(`${base}/api/alerts?state=active`)) as {
      ruleId: string;
      metric: string;
      severity: string;
    }[];
    expect(alerts).toEqual([
      expect.objectContaining({
        ruleId: 'cert_expired',
        metric: 'certificate',
        severity: 'critical'
      })
    ]);
    const config = (await insecureJson(`${base}/api/config`)) as { rules: { id: string }[] };
    expect(config.rules.map((rule) => rule.id)).toEqual(
      expect.arrayContaining(['cert_expiring', 'cert_expired'])
    );
    child.kill('SIGTERM');
    await once(child, 'exit');
  }, 20000);

  it('has no certificate rules in force over plain HTTP', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    const base = await new Promise<string>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match = /listening on (http:\/\/\S+)/.exec(out);
        if (match?.[1]) resolve(match[1]);
      });
      child.once('exit', (code) => reject(new Error(`exited ${String(code)}`)));
    });
    const config = (await (await fetch(`${base}/api/config`)).json()) as {
      rules: { id: string }[];
    };
    expect(config.rules.map((rule) => rule.id)).not.toContain('cert_expiring');
    expect(config.rules.length).toBeGreaterThan(0);
    child.kill('SIGTERM');
    await once(child, 'exit');
  }, 20000);

  it('says why HTTPS is off and warns about a certificate that is set but unused', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off',
        PIPULSE_TLS_CERT: join(dir, 'cert.pem'),
        PIPULSE_TLS_KEY: join(dir, 'key.pem')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes('listening on')) resolve();
      });
      child.once('exit', (code) => reject(new Error(`exited ${String(code)}: ${err}`)));
    });
    child.kill('SIGTERM');
    await once(child, 'exit');
    expect(out).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+ \(HTTPS off: PIPULSE_TLS=off\)/);
    expect(err).toContain(
      '[pipulse] warning: PIPULSE_TLS_CERT/PIPULSE_TLS_KEY are set but HTTPS is off (set PIPULSE_TLS=on)'
    );
  }, 20000);

  it('checks only rules in force against saved raw retention at startup', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const dbPath = join(dir, 'pipulse.sqlite');
    const rulesPath = join(dir, 'alerts.json');
    writeFileSync(
      rulesPath,
      JSON.stringify({
        rules: [
          {
            id: 'long_for',
            metric: 'cpu_load',
            atLeast: 50,
            for: '2h',
            severity: 'warning',
            message: 'Busy'
          }
        ]
      })
    );
    const db = openDb(dbPath);
    saveSettings(db, { 'retention.raw': '1h' });
    db.close();
    const start = (disabled: boolean) => {
      const seeded = openDb(dbPath);
      saveSettings(seeded, {
        [SAVED_RULES_KEY]: disabled ? [{ id: 'long_for', disabled: true }] : undefined
      });
      seeded.close();
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
        env: {
          ...process.env,
          PIPULSE_DB_PATH: dbPath,
          PIPULSE_HOST: '127.0.0.1',
          PIPULSE_PORT: '0',
          PIPULSE_TLS: 'off',
          PIPULSE_ALERTS_FILE: rulesPath
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      return Promise.race([
        new Promise<'listening'>((resolve) => {
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.includes('listening on')) {
              child.kill('SIGTERM');
              resolve('listening');
            }
          });
        }),
        once(child, 'exit').then(([code]) => `exited ${String(code)}: ${stderr}`)
      ]).then(async (outcome) => {
        if (outcome === 'listening' && child.exitCode === null) await once(child, 'exit');
        return outcome;
      });
    };

    // In force (the file rule as written): 1 h of raw readings can't serve it.
    expect(await start(false)).toMatch(
      /exited 1: .*raw retention saved on the Settings page \(1h\) is shorter than rule "long_for"/
    );
    // Disabled from the browser, it never runs, so the server starts.
    expect(await start(true)).toBe('listening');
  }, 20000);

  it('refuses to start with an invalid retention setting, naming the variable', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off',
        PIPULSE_RETENTION_RAW: '10m'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const [exitCode] = await once(child, 'exit');

    expect(exitCode).toBe(1);
    expect(stderr).toContain('[pipulse] PIPULSE_RETENTION_RAW must be a duration like');
    // A readable message, not a stack trace.
    expect(stderr).not.toContain('    at ');
  });

  it('refuses to start with neither a certificate nor PIPULSE_TLS=off, with the fix line', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
      PIPULSE_PORT: '0',
      PIPULSE_TLS_DIR: join(dir, 'tls')
    };
    for (const name of ['PIPULSE_TLS', 'PIPULSE_TLS_CERT', 'PIPULSE_TLS_KEY']) delete env[name];
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const [exitCode] = await once(child, 'exit');

    expect(exitCode).toBe(1);
    expect(stderr.trim().split('\n')).toHaveLength(1);
    expect(stderr).toContain(`[pipulse] ${REFUSE_LINE}`);
  });
});

describe('api server process, a port it cannot use', () => {
  it('stops with one line naming PIPULSE_PORT instead of listening on a random port', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '80x',
        PIPULSE_TLS: 'off'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const [code] = (await once(child, 'exit')) as [number | null];
    expect(code).toBe(1);
    expect(stderr).toContain('[pipulse] PIPULSE_PORT must be a port number from 0 to 65535');
  });
});

describe('api server process, a port that is taken', () => {
  it('prints the whole listen error, not a [pipulse] refusal line, and exits 1', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const holder = createTcpServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const taken = (holder.address() as { port: number }).port;
    try {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
        env: {
          ...process.env,
          PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
          PIPULSE_HOST: '127.0.0.1',
          PIPULSE_PORT: String(taken),
          PIPULSE_TLS: 'off'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const [code] = (await once(child, 'exit')) as [number | null];
      expect(code).toBe(1);
      expect(stderr).toContain('EADDRINUSE');
      expect(stderr.startsWith('[pipulse]')).toBe(false);
    } finally {
      holder.close();
    }
  });
});

describe('api server process, a signal while it is still starting', () => {
  it('shuts down cleanly once started instead of being killed by the default handler', async () => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const dbPath = join(dir, 'pipulse.sqlite');
    // Hold the database so the server's startup waits in openDb (it retries for a few seconds).
    const holder = new DatabaseSync(dbPath);
    holder.exec('BEGIN EXCLUSIVE');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: dbPath,
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    // Long enough for node to load the modules and register its handlers, short of the lock's end.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    child.kill('SIGTERM');
    // The signal only has to arrive while the database is still held; a default handler would
    // kill the process at once, so a short wait is enough to tell.
    await new Promise((resolve) => setTimeout(resolve, 300));
    holder.exec('ROLLBACK');
    holder.close();
    const [code, signal] = await exited;
    expect(signal).toBeNull();
    expect(code).toBe(0);
    expect(stdout).toContain('listening on'); // it finished starting, then stopped
  }, 30000);
});

describe('api server process, PIPULSE_ALLOWED_HOSTS', () => {
  const start = async (hosts: string) => {
    dir = mkdtempSync(join(tmpdir(), 'pipulse-api-'));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverPath], {
      env: {
        ...process.env,
        PIPULSE_DB_PATH: join(dir, 'pipulse.sqlite'),
        PIPULSE_HOST: '127.0.0.1',
        PIPULSE_PORT: '0',
        PIPULSE_TLS: 'off',
        PIPULSE_ALLOWED_HOSTS: hosts
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    return {
      child,
      out: () => stdout,
      err: () => stderr,
      collect: (chunk: Buffer) => (stdout += chunk.toString())
    };
  };

  it('answers 421 to a name that is not listed and serves a listed name and the address', async () => {
    const { child, collect, out } = await start('pi.example');
    child.stdout.on('data', collect);
    // A real process: on a busy CI machine its start takes longer than expect.poll's 1 s default.
    await expect
      .poll(() => /listening on http:\/\/\S+/.exec(out())?.[0], { timeout: 20_000 })
      .toBeTruthy();
    const base = /listening on (http:\/\/\S+)/.exec(out())![1]!;
    const port = new URL(base).port;
    const ask = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, path: '/api/health', headers: { host } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on('error', reject);
        req.end();
      });
    expect(await ask(`pi.example:${port}`)).toBe(200);
    expect(await ask(`127.0.0.1:${port}`)).toBe(200);
    expect(await ask(`evil.example:${port}`)).toBe(421);
    child.kill('SIGTERM');
    await once(child, 'exit');
  }, 30_000);

  it('stops with one line naming the setting for an entry that is not a host name', async () => {
    const { child, err } = await start('*.lan');
    const [code] = (await once(child, 'exit')) as [number | null];
    expect(code).toBe(1);
    expect(err()).toContain('[pipulse] PIPULSE_ALLOWED_HOSTS: "*.lan" is not a host name');
  });
});
