import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BLOCKED_PORTS,
  NotifyConfigError,
  parseNotifyConfig,
  RESERVED_HEADERS,
  type WebhookConfig
} from '../src/config.js';
import { fuzz } from './fuzz.js';

/**
 * A guard that a generator reaches both sides. It scales with the run count, so a shorter
 * `PIPULSE_FUZZ_RUNS` override cannot fail it (a longer one keeps the full floor).
 */
const reaches = (count: number, floor: number, planned: number): void => {
  const runs = fuzz(planned).numRuns;
  if (floor === 0 && runs < planned) return;
  const needed = Math.floor(floor * Math.min(1, runs / planned));
  expect(count).toBeGreaterThanOrEqual(needed + (needed === floor ? 1 : 0));
};

const NAME = 'notify.json';
/** Planted in every URL path and query, every header value and every body, to be looked for in errors. */
const SECRET = 'Zq7xK9mTokenPart2';
/** Node's JSON message quotes only a few characters around the mistake: that is what to look for. */
const SNIPPET = SECRET.slice(0, 5);

const attempt = (text: string): WebhookConfig[] | Error => {
  try {
    return parseNotifyConfig({ name: NAME, text });
  } catch (error) {
    return error as Error;
  }
};
const attemptRaw = (webhooks: unknown) => attempt(JSON.stringify({ webhooks }));

const id = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'),
    fc.string({ unit: fc.constantFrom(...'abcxyz019_'), maxLength: 10 })
  )
  .map(([first, rest]) => first + rest);
const host = fc.constantFrom('apprise.lan', 'example.com', '192.168.1.5', '[::1]', 'localhost');
const port = fc.oneof(
  fc.constant(''),
  fc
    .integer({ min: 1, max: 65535 })
    .filter((p) => !BLOCKED_PORTS.includes(p))
    .map((p) => `:${p}`)
);
const url = fc
  .tuple(fc.constantFrom('http', 'https'), host, port, fc.constantFrom('', '/', '/notify/pi'))
  .map(([scheme, h, p, path]) => `${scheme}://${h}${p}${path}${path === '' ? '/' : ''}?k=${SECRET}`)
  .map((u) => u.replace('//?', '//x?'));
const headerName = fc
  .string({ unit: fc.constantFrom(...'abcXYZ-019'), minLength: 1, maxLength: 12 })
  .filter((n) => !RESERVED_HEADERS.includes(n.toLowerCase()));
const headerValue = fc
  .string({ unit: fc.constantFrom(...'abcXYZ 019-._~'), maxLength: 12 })
  .map((v) => `${v}${SECRET}`)
  .map((v) => v.trim());
const template = fc.oneof(
  fc.constant(undefined),
  fc.constant({ text: 'hello {{ruleId}}' }),
  fc.constant({ message: `{{message}} ${SECRET}` })
);
const webhook = fc.record(
  {
    id,
    url,
    method: fc.constantFrom('POST', 'PUT'),
    headers: fc.dictionary(headerName, headerValue, { maxKeys: 3 }),
    events: fc.oneof(
      fc.constant(['raised']),
      fc.constant(['cleared']),
      fc.constant(['raised', 'cleared'])
    ),
    minSeverity: fc.constantFrom('warning', 'critical'),
    timeout: fc.integer({ min: 1, max: 60 }).map((n) => `${n}s`),
    body: template,
    summaryBody: template
  },
  { requiredKeys: ['id', 'url'] }
);
const validFile = fc.uniqueArray(webhook, { selector: (w) => w.id, maxLength: 4 });

/** A valid webhook with one thing changed to anything. */
const damaged = fc
  .tuple(webhook, fc.jsonValue(), fc.nat(), fc.constantFrom('replace', 'remove', 'add'), id)
  .map(([w, value, pick, how, extra]) => {
    const copy: Record<string, unknown> = { ...w };
    const keys = Object.keys(copy);
    const key = keys[pick % keys.length]!;
    if (how === 'replace') copy[key] = value;
    else if (how === 'remove') delete copy[key];
    else copy[extra] = value;
    return copy;
  });
/** Bad URLs and headers that look like the real thing and carry the secret. */
const awkwardUrl = fc.oneof(
  fc.string({ maxLength: 40 }).map((s) => `http://${s}/${SECRET}`),
  fc.constantFrom(
    `http://user:${SECRET}@host/x`,
    `ftp://host/${SECRET}`,
    `https://host:22/${SECRET}?t=${SECRET}`,
    `//host/${SECRET}`,
    `http://[::1/${SECRET}`,
    `http://exa mple.com/${SECRET}`,
    `javascript:${SECRET}`
  )
);
const awkwardHeaders = fc.oneof(
  fc.dictionary(
    fc.string({ maxLength: 8 }),
    fc.string({ maxLength: 8 }).map((v) => v + SECRET),
    {
      maxKeys: 3
    }
  ),
  fc.constantFrom(
    { 'Bad Name': SECRET },
    { 'x-a': `line\nbreak${SECRET}` },
    { 'x-a': `nul\u0000${SECRET}` },
    { 'x-a': `snow☃${SECRET}` },
    { 'Content-Length': SECRET },
    { 'x-a': 1 }
  )
);
const rawWebhook = fc.oneof(
  damaged,
  webhook,
  fc.tuple(webhook, awkwardUrl).map(([w, u]) => ({ ...w, url: u })),
  fc.tuple(webhook, awkwardHeaders).map(([w, headers]) => ({ ...w, headers })),
  fc.jsonValue()
);

/** Text that may hold an error, as the operator would see it. */
const noSecret = (error: Error): void => {
  expect(error.message).not.toContain(SNIPPET);
  expect(error.message).not.toContain('?k=');
  expect(error.message).not.toMatch(/\/notify\/pi/);
};

const check = (hooks: WebhookConfig[]): void => {
  const seen = new Set<string>();
  for (const hook of hooks) {
    expect(hook.id).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(seen.has(hook.id)).toBe(false);
    seen.add(hook.id);
    const parsed = new URL(hook.url);
    expect(['http:', 'https:']).toContain(parsed.protocol);
    expect(parsed.username + parsed.password).toBe('');
    if (parsed.port !== '') expect(BLOCKED_PORTS).not.toContain(Number(parsed.port));
    expect(['POST', 'PUT']).toContain(hook.method);
    expect(hook.timeoutMs).toBeGreaterThanOrEqual(1000);
    expect(hook.timeoutMs).toBeLessThanOrEqual(60_000);
    expect(hook.events.length).toBeGreaterThan(0);
    for (const event of hook.events) expect(['raised', 'cleared']).toContain(event);
    expect(['warning', 'critical']).toContain(hook.minSeverity);
    for (const [name, value] of Object.entries(hook.headers)) {
      expect(RESERVED_HEADERS).not.toContain(name.toLowerCase());
      expect(() => new Headers([[name, value]])).not.toThrow();
    }
  }
};

describe('parseNotifyConfig, on any input', () => {
  it('throws only NotifyConfigError and never says a secret; what it returns is usable', async () => {
    let accepted = 0;
    let refused = 0;
    await fc.assert(
      fc.property(fc.array(rawWebhook, { maxLength: 3 }), (hooks) => {
        const result = attemptRaw(hooks);
        if (result instanceof Error) {
          refused++;
          expect(result).toBeInstanceOf(NotifyConfigError);
          expect(result.message.startsWith(NAME)).toBe(true);
          noSecret(result);
        } else {
          accepted++;
          check(result);
        }
      }),
      fuzz(3000)
    );
    reaches(accepted, 100, 3000);
    reaches(refused, 100, 3000);
  });

  it('throws only NotifyConfigError for any file text, with no secret from damaged JSON', async () => {
    const damagedText = fc
      .tuple(validFile, fc.nat(), fc.string({ maxLength: 3 }))
      .map(([hooks, at, junk]) => {
        const text = JSON.stringify({ webhooks: hooks });
        const cut = at % (text.length + 1);
        return text.slice(0, cut) + junk + text.slice(cut + (at % 3));
      });
    const text = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc.string({ unit: 'binary', maxLength: 80 }),
      fc.jsonValue().map((v) => JSON.stringify(v)),
      damagedText,
      fc.constantFrom(
        `{"webhooks":[{"headers":{"Authorization":${SECRET}}}]}`,
        `{"webhooks":[{"url":"https://h/${SECRET}","id":nope}]}`,
        `{"webhooks":[{"headers":{"Authorization": '${SECRET}'}}]}`,
        `{"webhooks":[{"url":"https://h/p","x":${SECRET}}]}`,
        `{"webhooks":[{"url":"https://h/${SECRET}","id":${SECRET}`
      )
    );
    await fc.assert(
      fc.property(text, (raw) => {
        const result = attempt(raw);
        if (result instanceof Error) {
          expect(result).toBeInstanceOf(NotifyConfigError);
          noSecret(result);
          expect(result.message.length).toBeLessThan(500);
        } else {
          check(result);
        }
      }),
      fuzz(3000)
    );
  });

  it('is not vacuous: damaged text of a valid file is both accepted and refused', async () => {
    const sample = await fc.sample(
      fc.tuple(validFile, fc.nat()).map(([hooks, at]) => {
        const text = JSON.stringify({ webhooks: hooks });
        return at % 2 === 0 ? text : text.slice(0, at % (text.length + 1));
      }),
      { seed: 20261204, numRuns: 300 }
    );
    const results = sample.map(attempt);
    expect(results.some((r) => !(r instanceof Error))).toBe(true);
    expect(results.some((r) => r instanceof Error)).toBe(true);
  });

  it('stays fast on 64 KiB of awkward text', () => {
    for (const text of [
      '['.repeat(65536),
      `{"webhooks":[${'{'.repeat(30000)}`,
      JSON.stringify({ webhooks: [{ id: 'a', url: `http://h/${'x'.repeat(65000)}` }] }),
      JSON.stringify({
        webhooks: [{ id: 'a', url: 'http://h/', headers: { x: 'y'.repeat(65000) } }]
      }),
      JSON.stringify({
        webhooks: Array.from({ length: 2000 }, (_, i) => ({ id: `w${i}`, url: 'http://h/' }))
      })
    ]) {
      const start = performance.now();
      attempt(text);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});

describe('the timeout bounds', () => {
  const withTimeout = (timeout: string) => attemptRaw([{ id: 'a', url: 'http://h/', timeout }]);

  it.each([
    ['1s', 1000],
    ['60s', 60_000],
    ['1min', 60_000],
    ['0.5min', 30_000]
  ])('accepts %s', (timeout, ms) => {
    expect((withTimeout(timeout) as WebhookConfig[])[0]!.timeoutMs).toBe(ms);
  });

  it.each(['0.999s', '0s', '61s', '1.01min', 'forever', '1h', '5'])('refuses %s', (timeout) => {
    expect(withTimeout(timeout)).toBeInstanceOf(NotifyConfigError);
  });

  it('refuses any generated duration outside 1 s to 60 s and accepts any inside', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), (tenths) => {
        const result = withTimeout(`${tenths / 10}s`);
        const inside = tenths >= 10 && tenths <= 600;
        expect(result instanceof Error).toBe(!inside);
      }),
      fuzz(300)
    );
  });
});

describe('parseNotifyConfig, on valid input', () => {
  it('reads every generated file back exactly, with defaults filled in', async () => {
    await fc.assert(
      fc.property(validFile, (hooks) => {
        const result = attemptRaw(hooks);
        expect(result).not.toBeInstanceOf(Error);
        const parsed = result as WebhookConfig[];
        expect(parsed).toHaveLength(hooks.length);
        parsed.forEach((hook, i) => {
          const wrote = hooks[i]!;
          expect(hook.id).toBe(wrote.id);
          expect(hook.url).toBe(wrote.url);
          expect(hook.method).toBe(wrote.method ?? 'POST');
          expect(hook.headers).toEqual(wrote.headers ?? {});
          expect(hook.events).toEqual(wrote.events ?? ['raised', 'cleared']);
          expect(hook.minSeverity).toBe(wrote.minSeverity ?? 'warning');
          expect(hook.timeoutMs).toBe(
            wrote.timeout ? Number.parseInt(wrote.timeout) * 1000 : 10_000
          );
          expect(hook.body).toEqual(wrote.body);
          expect(hook.summaryBody).toEqual(wrote.summaryBody);
        });
      }),
      fuzz(1000)
    );
  });

  it('refuses a blocked port, a reserved header, credentials in the URL and a repeated id', async () => {
    const base = { id: 'a', url: 'http://h/' };
    await fc.assert(
      fc.property(fc.constantFrom(...BLOCKED_PORTS), (p) => {
        expect(attemptRaw([{ ...base, url: `http://h:${p}/${SECRET}` }])).toBeInstanceOf(
          NotifyConfigError
        );
      }),
      fuzz(100)
    );
    await fc.assert(
      fc.property(
        fc.constantFrom(...RESERVED_HEADERS),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }),
        (name, flips) => {
          const cased = [...name]
            .map((c, i) => (flips[i % flips.length] ? c.toUpperCase() : c))
            .join('');
          const result = attemptRaw([{ ...base, headers: { [cased]: SECRET } }]);
          expect(result).toBeInstanceOf(NotifyConfigError);
          noSecret(result as Error);
        }
      ),
      fuzz(100)
    );
    await fc.assert(
      fc.property(id, (name) => {
        expect(
          attemptRaw([
            { id: name, url: 'http://h/' },
            { id: name, url: 'http://h/' }
          ])
        ).toBeInstanceOf(NotifyConfigError);
      }),
      fuzz(100)
    );
    expect(attemptRaw([{ ...base, url: `http://u:${SECRET}@h/` }])).toBeInstanceOf(
      NotifyConfigError
    );
  });
});
