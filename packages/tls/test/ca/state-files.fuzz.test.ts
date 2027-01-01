import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalName,
  checkSubnet,
  ConstraintError,
  type Constraints,
  parseConstraints
} from '../../src/ca/constraints.js';
import {
  BACKUP_NAME,
  type CaMeta,
  FINGERPRINT,
  parseMeta,
  parseRenewStatus,
  parseStoredConstraints,
  type StoredConstraints,
  storedConstraintsJson
} from '../../src/ca/layout.js';
import { parseRuntimeStatus, printable, type RuntimeStatus } from '../../src/ca/runtime-status.js';
import { parseState, TlsConfigError } from '../../src/settings/config.js';
import { fuzz } from '../fuzz.js';

/** Text that goes into a document as it is, so a duplicate or odd key can be written. */
class Raw {
  constructor(readonly text: string) {}
}
type Entry = [string, unknown];

const render = (value: unknown): string =>
  value instanceof Raw ? value.text : JSON.stringify(value);
const renderEntries = (entries: Entry[]): string =>
  `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${render(value)}`).join(',')}}`;

const GOOD_FINGERPRINT = Array.from({ length: 32 }, () => 'AB').join(':');
/** Values one step from valid, which a random JSON value almost never is. */
const nearMiss = fc.constantFrom<unknown>(
  [],
  {},
  '',
  'HTTPS',
  'https ',
  0,
  -1,
  1.5,
  8.64e15 + 2,
  1e300,
  GOOD_FINGERPRINT.toLowerCase(),
  GOOD_FINGERPRINT.slice(3),
  `${GOOD_FINGERPRINT}:AB`,
  `${GOOD_FINGERPRINT}\n`,
  'a b',
  'x'.repeat(129),
  'ca.old-20260101T000000Z',
  { dns: [], excludedDns: [], subnets: [] },
  { dns: ['A.B'], excludedDns: [], subnets: [] },
  { dns: ['a'], excludedDns: ['a'], subnets: [] },
  { dns: ['a'], excludedDns: [], subnets: ['10.0.0.1/24'] }
);
const odd = fc.constantFrom('__proto__', 'constructor', 'prototype', 'extra', 'mode', 'version');
const op = fc.record({
  kind: fc.constantFrom('remove', 'retype', 'add', 'duplicate', 'copy'),
  at: fc.nat(20),
  key: odd,
  value: fc.oneof(fc.jsonValue({ maxDepth: 2 }), nearMiss)
});
type Op = { kind: string; at: number; key: string; value: unknown };

/** The entries with the operations applied: fields removed, retyped, added or written twice. */
function applyOps(entries: Entry[], ops: Op[]): Entry[] {
  let out = entries.slice();
  for (const { kind, at, key, value } of ops) {
    const i = out.length === 0 ? 0 : at % out.length;
    if (kind === 'remove') out = out.filter((_, n) => n !== i);
    else if (kind === 'retype' && out.length > 0) out[i] = [out[i]![0], value];
    else if (kind === 'add') out.push([key, value]);
    else if (kind === 'duplicate' && out.length > 0) out.push([out[i]![0], value]);
    // The same key written again with the same value: valid JSON that only a text check refuses.
    else if (kind === 'copy' && out.length > 0) out.push(out[i]!);
  }
  return out;
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every object in the tree (arrays too) takes the next list of operations from the pool. */
function damageTree(value: unknown, pool: Op[][]): unknown {
  if (Array.isArray(value))
    return new Raw(`[${value.map((item) => render(damageTree(item, pool))).join(',')}]`);
  if (!isPlain(value)) return value;
  const entries = Object.entries(value).map(([k, v]): Entry => [k, damageTree(v, pool)]);
  return new Raw(renderEntries(applyOps(entries, pool.shift() ?? [])));
}

/** Mostly no operations on a node, sometimes one or two. */
const nodeOps = fc.oneof(
  { weight: 3, arbitrary: fc.constant([] as Op[]) },
  { weight: 1, arbitrary: fc.array(op, { minLength: 1, maxLength: 2 }) }
);

/** A valid document with fields removed, retyped, added or written twice, at any depth. */
const damagedDocument = (valid: fc.Arbitrary<Record<string, unknown>>) =>
  fc
    .tuple(valid, fc.array(nodeOps, { minLength: 12, maxLength: 12 }))
    .map(([doc, pool]) => render(damageTree(doc, pool)));

const fingerprint = fc
  .array(fc.integer({ min: 0, max: 255 }), { minLength: 32, maxLength: 32 })
  .map((bytes) => bytes.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':'));
const label = fc.stringMatching(/^[a-z][a-z0-9]{0,9}$/);
const dnsName = fc.array(label, { minLength: 1, maxLength: 3 }).map((l) => l.join('.'));
const subnet = fc.oneof(
  fc.tuple(fc.nat(255)).map(([n]) => `192.168.${n}.0/24`),
  fc.tuple(fc.nat(255), fc.nat(255)).map(([a, b]) => `10.${a}.${b}.0/24`),
  fc.tuple(fc.nat(65535)).map(([n]) => `fd00:${n.toString(16)}::/64`)
);
/** Canonical constraints, the way a CA writes them. */
const constraints: fc.Arbitrary<Constraints> = fc
  .record({
    dns: fc.array(dnsName, { minLength: 1, maxLength: 4 }),
    excludedDns: fc.array(
      label.map((l) => `.${l}`),
      { maxLength: 3 }
    ),
    subnets: fc.array(subnet, { maxLength: 3 })
  })
  .filter((c) => {
    try {
      parseConstraints(c);
      return true;
    } catch {
      return false;
    }
  });
/** Lists a CA never writes (empty, odd case, bad exclusions, host bits) next to ones it does. */
const looseConstraints: fc.Arbitrary<unknown> = fc.oneof(
  constraints,
  fc.record({
    dns: fc.array(fc.constantFrom('a', 'io.local', 'pi.lan', 'pi.lan', 'A.B', '', 'a b'), {
      minLength: 0,
      maxLength: 3
    }),
    excludedDns: fc.array(fc.constantFrom('.io', '.io', '.a', 'io', '.A', '.'), { maxLength: 2 }),
    subnets: fc.array(
      fc.constantFrom('192.168.1.0/24', '10.0.0.0/24', '::1/128', '192.168.1.5/24', 'x'),
      { maxLength: 2 }
    )
  })
);
const instant = fc.double({ noNaN: true, noDefaultInfinity: true }).map((x) => (x === 0 ? 0 : x));

const subject = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 .-]{0,63}$/);
const backup = fc.record({
  name: fc
    .date({ min: new Date(0), max: new Date('2200-01-01'), noInvalidDate: true })
    .map((d) => `ca.old-${d.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`),
  fingerprint: fc.oneof(fingerprint, fc.constant('unreadable')),
  createdAt: instant
});
const meta: fc.Arbitrary<CaMeta> = fc.record({
  version: fc.constant(1 as const),
  fingerprint,
  subject,
  createdAt: instant,
  notAfter: instant,
  constraints,
  backups: fc.array(backup, { maxLength: 3 })
});
const stored = fc.record({
  version: fc.constant(1),
  fingerprint,
  createdAt: instant,
  constraints
});
const renewDoc = fc.record({
  version: fc.constant(1),
  lastAttempt: instant,
  result: fc.constantFrom('renewed', 'not-due', 'waiting-clock', 'failed'),
  reason: fc.string({ maxLength: 300 })
});
const stateDoc = fc.record({
  version: fc.constant(1),
  mode: fc.constantFrom('https', 'legacy-http')
});

const deepNesting = fc
  .tuple(fc.constantFrom('[', '{"a":', '[{"a":'), fc.integer({ min: 1000, max: 30000 }))
  .map(([open, n]) => open.repeat(n));
const anyText = (valid: fc.Arbitrary<Record<string, unknown>>) =>
  fc.oneof(
    { weight: 3, arbitrary: damagedDocument(valid) },
    fc.string({ unit: 'binary' }),
    fc.json(),
    deepNesting
  );

const isOwn = (error: unknown): boolean =>
  error instanceof TlsConfigError || error instanceof ConstraintError;

/** Constraints a CA could have written: every name canonical, exclusions dotted, subnets as checkSubnet prints them. */
function wholeConstraints(c: Constraints): void {
  expect(c.dns.length).toBeGreaterThan(0);
  for (const name of c.dns) expect(canonicalName(name)).toBe(name);
  for (const name of c.excludedDns) {
    expect(name.startsWith('.')).toBe(true);
    expect(canonicalName(name.slice(1))).toBe(name.slice(1));
  }
  for (const net of c.subnets) expect(checkSubnet(net).text).toBe(net);
}

/** The same documents with constraints that may be whole or not. */
const looser = (valid: fc.Arbitrary<object>): fc.Arbitrary<Record<string, unknown>> =>
  fc.tuple(valid, looseConstraints).map(([doc, c]) => ({ ...doc, constraints: c }));

/** What a parser that accepts `text` must have returned: the document itself, canonical as written. */
type Same = (read: unknown, doc: Record<string, unknown>) => void;
const parsers: [string, (text: string) => unknown, fc.Arbitrary<Record<string, unknown>>, Same][] =
  [
    [
      'parseState',
      parseState,
      stateDoc,
      (read, doc) => expect(read).toEqual({ mode: doc['mode'] })
    ],
    [
      'parseMeta',
      parseMeta,
      looser(meta),
      (read, doc) => {
        expect(read).toEqual(doc);
        wholeConstraints((read as CaMeta).constraints);
        for (const b of (read as CaMeta).backups) {
          expect(b.name).toMatch(BACKUP_NAME);
          expect(b.fingerprint).toMatch(/^(([0-9A-F]{2}:){31}[0-9A-F]{2}|unreadable)$/);
        }
        expect((read as CaMeta).fingerprint).toMatch(FINGERPRINT);
        expect((read as CaMeta).subject).toMatch(/^[A-Za-z0-9][A-Za-z0-9 .-]{0,63}$/);
      }
    ],
    [
      'parseStoredConstraints',
      parseStoredConstraints,
      looser(stored),
      (read, doc) => {
        expect(read).toEqual(doc);
        wholeConstraints((read as StoredConstraints).constraints);
        expect((read as StoredConstraints).fingerprint).toMatch(FINGERPRINT);
      }
    ],
    [
      'parseRenewStatus',
      parseRenewStatus,
      renewDoc,
      (read, doc) =>
        expect(read).toEqual({ ...doc, reason: (doc['reason'] as string).slice(0, 300) })
    ]
  ];

describe('the state-file parsers on generated and damaged documents', () => {
  it.each(parsers)(
    '%s throws only its own errors, accepts only what is whole, and both outcomes happen',
    async (_n, parse, valid, same) => {
      const settings = fuzz(2000);
      let accepted = 0;
      let refused = 0;
      await fc.assert(
        fc.property(anyText(valid), (text) => {
          let read: unknown;
          try {
            read = parse(text);
          } catch (error) {
            expect(isOwn(error), String(error)).toBe(true);
            refused++;
            return;
          }
          accepted++;
          same(read, JSON.parse(text) as Record<string, unknown>);
        }),
        settings
      );
      if (settings.numRuns >= 2000) {
        expect(accepted).toBeGreaterThan(settings.numRuns / 10);
        expect(refused).toBeGreaterThan(settings.numRuns / 10);
      }
    }
  );

  it('parseState accepts only the two modes, in a document of exactly its two keys', async () => {
    const settings = fuzz(2000);
    const seen = new Set<string>();
    await fc.assert(
      fc.property(anyText(stateDoc), (text) => {
        let state: { mode: string };
        try {
          state = parseState(text);
        } catch {
          return;
        }
        seen.add(state.mode);
        expect(['https', 'legacy-http']).toContain(state.mode);
        expect(Object.keys(state)).toEqual(['mode']);
        const doc = JSON.parse(text) as Record<string, unknown>;
        expect(Object.keys(doc).sort()).toEqual(['mode', 'version']);
        expect(doc['version']).toBe(1);
        expect(doc['mode']).toBe(state.mode);
        // Written once: the key text appears once however it is escaped
        expect(text.match(/"(m|\\u006d)(o|\\u006f)(d|\\u0064)(e|\\u0065)"\s*:/g)?.length).toBe(1);
      }),
      settings
    );
    if (settings.numRuns >= 2000) expect([...seen].sort()).toEqual(['https', 'legacy-http']);
  });

  it.each([
    '{"version":1,"mode":"https","mode":"legacy-http"}',
    '{"version":1,"mode":"https","m\\u006fde":"https"}',
    '{"version":1,"version":1,"mode":"https"}'
  ])('refuses a duplicate key: %s', (text) => {
    expect(() => parseState(text)).toThrow(/duplicate key/);
  });

  it('reads back what is written', async () => {
    await fc.assert(
      fc.property(fc.constantFrom('https', 'legacy-http'), (mode) => {
        expect(parseState(JSON.stringify({ version: 1, mode }))).toEqual({ mode });
        expect(parseState(`${JSON.stringify({ version: 1, mode })}\n`)).toEqual({ mode });
      }),
      fuzz(10)
    );
    await fc.assert(
      fc.property(fingerprint, instant, constraints, (fp, at, c) => {
        expect(parseStoredConstraints(storedConstraintsJson(fp, at, c))).toEqual({
          version: 1,
          fingerprint: fp,
          createdAt: at,
          constraints: c
        });
      }),
      fuzz(500)
    );
    await fc.assert(
      fc.property(meta, fc.boolean(), (m, pretty) => {
        expect(parseMeta(JSON.stringify(m, null, pretty ? 2 : 0))).toEqual(m);
      }),
      fuzz(500)
    );
    await fc.assert(
      fc.property(renewDoc, (r) => {
        const read = parseRenewStatus(JSON.stringify(r));
        expect(read).toEqual(r);
        const long = parseRenewStatus(JSON.stringify({ ...r, reason: r.reason + 'x'.repeat(400) }));
        expect(long.reason).toBe((r.reason + 'x'.repeat(400)).slice(0, 300));
        expect(long.reason.length).toBe(300);
      }),
      fuzz(500)
    );
  });

  it.each([
    ['parseState', parseState, '{"version":1,"mode":"https"'],
    [
      'parseMeta',
      parseMeta,
      '{"version":1,"fingerprint":"A","subject":"x","createdAt":1,"notAfter":1,"constraints":{"dns":["a"],"excludedDns":[],"subnets":[]},"backups":[]'
    ],
    [
      'parseStoredConstraints',
      parseStoredConstraints,
      '{"version":1,"fingerprint":"A","createdAt":1,"constraints":{"dns":["a"],"excludedDns":[],"subnets":[]}'
    ],
    [
      'parseRenewStatus',
      parseRenewStatus,
      '{"version":1,"lastAttempt":1,"result":"failed","reason":"x"'
    ]
  ])('%s refuses prototype keys and leaves the prototype alone', async (_n, parse, open) => {
    await fc.assert(
      fc.property(
        fc.constantFrom(
          '"__proto__":{}',
          '"constructor":1',
          '"__proto__":{"mode":"https"}',
          '"__proto__":null'
        ),
        fc.boolean(),
        (extra, first) => {
          const text = first ? `{${extra},${open.slice(1)}}` : `${open},${extra}}`;
          expect(() => parse(text)).toThrow(/unknown key|not valid|duplicate/);
          expect(({} as Record<string, unknown>)['mode']).toBeUndefined();
          expect(({} as Record<string, unknown>)['version']).toBeUndefined();
          expect(Object.getPrototypeOf({})).toBe(Object.prototype);
        }
      ),
      fuzz(50)
    );
  });

  it('stays fast on 64 KiB of awkward input', () => {
    const inputs = [
      '"'.repeat(65536),
      '{"' + '\\"'.repeat(32000),
      '{"a":"' + '\\'.repeat(65000),
      '{"a":"' + '"a":'.repeat(13000) + '}',
      // Valid JSON, so the key scan runs
      `{"version":1,"mode":"https","k":"${'a'.repeat(65000)}"}`,
      `{"version":1,"mode":"https","k":"${'\\\\'.repeat(15000)}"}`,
      `[${'"a",'.repeat(15000)}"a"]`,
      `{"version":1,"mode":"https","x":"${'"'.repeat(30000)}`,
      '{' + '"a":1,'.repeat(10000) + '"b":2}'
    ];
    for (const text of inputs) {
      for (const [, parse] of parsers) {
        const started = performance.now();
        try {
          parse(text);
        } catch (error) {
          expect(isOwn(error)).toBe(true);
        }
        expect(performance.now() - started).toBeLessThan(1000);
      }
    }
  });
});

const isoLike = fc.integer({ min: -8.64e15, max: 8.64e15 });
const classes = [
  'valid',
  'degraded-incomplete-chain',
  'degraded-san',
  'degraded-untrusted',
  'degraded-purpose'
];
const shortText = fc.stringMatching(/^[\w.:-]{1,128}$/);
const runtimeDoc = fc.record({
  version: fc.constant(1),
  transport: fc.constantFrom('https', 'http'),
  certificate: fc.oneof(
    fc.constant(null),
    fc.record({
      source: fc.constantFrom('operator', 'generated'),
      fingerprint,
      class: fc.constantFrom(...classes),
      notAfter: isoLike,
      reload: fc.record({
        state: fc.constantFrom('ok', 'failing'),
        lastAttempt: fc.oneof(fc.constant(null), isoLike),
        lastError: fc.oneof(
          fc.constant(null),
          fc.string({ unit: 'binary', maxLength: 400 }),
          fc.string({
            unit: fc.constantFrom('a', '\u0007', '\u001b', '\n', '\u202e', '\u200b', '\u0085', 'é'),
            maxLength: 300
          })
        )
      })
    })
  ),
  pid: fc.integer({ min: 1, max: 4194304 }),
  startTime: shortText,
  bootId: shortText,
  writtenAt: isoLike
});

/** Control characters and the invisible direction controls: none may reach a terminal. */
const UNSAFE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe('the runtime status file on generated and damaged documents', () => {
  const keysOf = (value: object) => Object.keys(value).sort();

  it('returns only validated fields', async () => {
    const settings = fuzz(2000);
    let withCertificate = 0;
    let withoutCertificate = 0;
    let withError = 0;
    let refused = 0;
    await fc.assert(
      fc.property(
        fc.oneof({ weight: 4, arbitrary: damagedDocument(runtimeDoc) }, fc.json(), fc.string()),
        (text) => {
          let status: RuntimeStatus;
          try {
            status = parseRuntimeStatus(text);
          } catch {
            refused++;
            return;
          }
          expect(keysOf(status)).toEqual([
            'bootId',
            'certificate',
            'pid',
            'startTime',
            'transport',
            'version',
            'writtenAt'
          ]);
          expect(status.version).toBe(1);
          expect(['https', 'http']).toContain(status.transport);
          expect(Number.isInteger(status.pid) && status.pid >= 1).toBe(true);
          expect(status.startTime).toMatch(/^[\w.:-]{1,128}$/);
          expect(status.bootId).toMatch(/^[\w.:-]{1,128}$/);
          expect(Number.isInteger(status.writtenAt)).toBe(true);
          expect(Math.abs(status.writtenAt)).toBeLessThanOrEqual(8.64e15);
          const cert = status.certificate;
          if (cert === null) {
            withoutCertificate++;
            return;
          }
          withCertificate++;
          expect(keysOf(cert)).toEqual(['class', 'fingerprint', 'notAfter', 'reload', 'source']);
          expect(['operator', 'generated']).toContain(cert.source);
          expect(cert.fingerprint).toMatch(FINGERPRINT);
          expect(classes).toContain(cert.class);
          expect(Number.isInteger(cert.notAfter) && Math.abs(cert.notAfter) <= 8.64e15).toBe(true);
          expect(keysOf(cert.reload)).toEqual(['lastAttempt', 'lastError', 'state']);
          expect(['ok', 'failing']).toContain(cert.reload.state);
          const { lastAttempt, lastError } = cert.reload;
          if (lastAttempt !== null)
            expect(Number.isInteger(lastAttempt) && Math.abs(lastAttempt) <= 8.64e15).toBe(true);
          if (lastError !== null) {
            withError++;
            expect(lastError).not.toMatch(UNSAFE);
            expect(lastError.length).toBeLessThanOrEqual(201);
          }
        }
      ),
      settings
    );
    if (settings.numRuns >= 2000) {
      expect(withCertificate).toBeGreaterThan(100);
      expect(withoutCertificate).toBeGreaterThan(100);
      expect(withError).toBeGreaterThan(100);
      expect(refused).toBeGreaterThan(100);
    }
  });

  it('copies nothing it did not validate', async () => {
    await fc.assert(
      fc.property(runtimeDoc, fc.constantFrom('__proto__', 'extra', 'constructor'), (doc, key) => {
        const withExtra = renderEntries([...Object.entries(doc), [key, { admin: true }]]);
        const read = parseRuntimeStatus(withExtra);
        expect(read).toEqual(parseRuntimeStatus(JSON.stringify(doc)));
        expect(JSON.stringify(read)).not.toContain('admin');
      }),
      fuzz(300)
    );
  });

  it('printable never lets a control character through', async () => {
    const settings = fuzz(1000);
    const strings = fc.oneof(
      fc.string({ unit: 'binary', minLength: 190, maxLength: 400 }),
      fc.string({ unit: 'binary', maxLength: 400 }),
      fc.string({
        unit: fc.constantFrom(
          'a',
          '\u0000',
          '\u001b',
          '\r',
          '\n',
          '\u007f',
          '\u0085',
          '\u061c',
          '\u200e',
          '\u2028',
          '\u202e',
          '\u2066',
          '😀'
        ),
        maxLength: 400
      })
    );
    let changed = 0;
    let truncated = 0;
    await fc.assert(
      fc.property(strings, (text) => {
        const out = printable(text);
        expect(out.replace(/\u2026$/, '')).not.toMatch(UNSAFE);
        expect(out.length).toBeLessThanOrEqual(201);
        if (out !== text) changed++;
        if (text.length > 200) {
          truncated++;
          expect(out.endsWith('\u2026')).toBe(true);
        } else {
          // Same length: each unsafe character becomes one "?"
          expect(out.length).toBe(text.length);
        }
      }),
      settings
    );
    if (settings.numRuns >= 1000) {
      expect(changed).toBeGreaterThan(100);
      expect(truncated).toBeGreaterThan(20);
    }
  });
});
