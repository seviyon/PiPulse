import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  AlertRulesError,
  parseRuleEntry,
  readRulesFile,
  resolveRules,
  ruleToEntry,
  type Entry
} from '../src/rules.js';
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

const WHERE = 'rules.json rules[3]';

const attempt = (raw: unknown, source: 'file' | 'saved' = 'file'): Entry | Error => {
  try {
    return parseRuleEntry(raw, WHERE, source);
  } catch (error) {
    return error as Error;
  }
};

const id = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'),
    fc.string({ unit: fc.constantFrom(...'abcxyz019_'), maxLength: 12 })
  )
  .map(([first, rest]) => first + rest);
const message = fc
  .tuple(fc.constantFrom('x', 'CPU hot', 'é', '日本'), fc.string({ maxLength: 30 }))
  .map(([a, b]) => a + b);
const severity = fc.constantFrom('warning', 'critical');
const metric = fc.oneof(fc.constantFrom('cpu_load', 'disk_used', 'throttled'), id);
const seconds = fc.integer({ min: 1, max: 400 });
// durationText writes whole seconds, minutes, hours or days: these round-trip exactly.
const duration = (allowZero: boolean) =>
  fc
    .tuple(
      allowZero ? fc.integer({ min: 0, max: 50 }) : fc.integer({ min: 1, max: 50 }),
      fc.constantFrom('s', 'min', 'h', 'd')
    )
    .map(([n, u]) => `${n}${u}`);
const threshold = fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e9, max: 1e9 });
const mask = fc.integer({ min: 1, max: 0xffffffff });

const thresholdEntry = fc
  .record(
    {
      id,
      metric,
      kind: fc.constantFrom('atLeast', 'atMost'),
      value: threshold,
      for: duration(true),
      clearAfter: duration(true),
      severity,
      message
    },
    { requiredKeys: ['id', 'metric', 'kind', 'value', 'severity', 'message'] }
  )
  .map(({ kind, value, ...rest }) => ({ ...rest, [kind]: value }));
const bitsEntry = fc.record(
  { id, metric, bitsSet: mask, for: duration(true), severity, message },
  { requiredKeys: ['id', 'metric', 'bitsSet', 'severity', 'message'] }
);
const silenceEntry = fc.record({
  id,
  metric: fc.oneof(metric, fc.constant('*')),
  noReadingFor: fc.oneof(fc.constant('auto'), duration(false)),
  severity,
  message
});
const certEntry = fc.oneof(
  fc.record({ id, certExpiresWithin: duration(false), severity, message }),
  fc.record({ id, certExpired: fc.constant(true), severity, message })
);
const validEntry = fc.oneof(thresholdEntry, bitsEntry, silenceEntry, certEntry);

/** A valid entry with one thing changed to anything. */
const damaged = fc
  .tuple(validEntry, fc.jsonValue(), fc.nat(), fc.constantFrom('replace', 'remove', 'add'), id)
  .map(([entry, value, pick, how, extra]) => {
    const copy: Record<string, unknown> = { ...entry };
    const keys = Object.keys(copy);
    const key = keys[pick % keys.length]!;
    if (how === 'replace') copy[key] = value;
    else if (how === 'remove') delete copy[key];
    else copy[extra] = value;
    return copy;
  });
const rawEntry = fc.oneof(fc.jsonValue(), fc.object({ maxDepth: 2 }), damaged, validEntry);

/** What every accepted entry promises to the code that runs the rules. */
const checkAccepted = (entry: Entry): void => {
  expect(entry.id).toMatch(/^[a-z][a-z0-9_]*$/);
  const rule = entry.rule;
  if (!rule) {
    expect(entry.disabled).toBe(true);
    return;
  }
  expect(rule.id).toBe(entry.id);
  expect(['warning', 'critical']).toContain(rule.severity);
  expect(rule.message.trim()).not.toBe('');
  expect(Number.isFinite(rule.forMs) && rule.forMs >= 0).toBe(true);
  expect(Number.isFinite(rule.clearAfterMs) && rule.clearAfterMs >= 0).toBe(true);
  expect(rule.metric).not.toBe('');
  const conditions = [
    rule.atLeast,
    rule.atMost,
    rule.bitsSet,
    rule.noReadingFor,
    rule.certExpiresWithin,
    rule.certExpired
  ].filter((c) => c !== undefined);
  expect(conditions).toHaveLength(1);
  if (rule.atLeast !== undefined) expect(Number.isFinite(rule.atLeast)).toBe(true);
  if (rule.atMost !== undefined) expect(Number.isFinite(rule.atMost)).toBe(true);
  if (rule.bitsSet !== undefined) {
    expect(Number.isInteger(rule.bitsSet)).toBe(true);
    expect(rule.bitsSet).toBeGreaterThanOrEqual(1);
    expect(rule.bitsSet).toBeLessThanOrEqual(0xffffffff);
  }
  if (rule.noReadingFor !== undefined && rule.noReadingFor !== 'auto') {
    expect(Number.isFinite(rule.noReadingFor) && rule.noReadingFor > 0).toBe(true);
  }
  if (rule.noReadingFor === undefined) {
    expect(rule.metric).not.toBe('*');
  } else {
    expect(rule.forMs).toBe(0);
    expect(rule.clearAfterMs).toBe(0);
  }
  if (rule.certExpiresWithin !== undefined) {
    expect(Number.isFinite(rule.certExpiresWithin) && rule.certExpiresWithin > 0).toBe(true);
  }
  if (rule.certExpiresWithin !== undefined || rule.certExpired !== undefined) {
    expect(rule.metric).toBe('certificate');
    expect(rule.forMs).toBe(0);
    expect(rule.clearAfterMs).toBe(0);
  }
};

describe('parseRuleEntry, on any input', () => {
  it.each(['file', 'saved'] as const)(
    'throws only AlertRulesError naming the place and field, or returns a usable entry (%s)',
    async (source) => {
      let accepted = 0;
      let refused = 0;
      await fc.assert(
        fc.property(rawEntry, (raw) => {
          const result = attempt(raw, source);
          if (result instanceof Error) {
            refused++;
            expect(result).toBeInstanceOf(AlertRulesError);
            const error = result as AlertRulesError;
            expect(error.message.startsWith(WHERE)).toBe(true);
            expect(typeof error.field).toBe('string');
            expect(typeof error.detail).toBe('string');
            expect(error.message.endsWith(error.detail!)).toBe(true);
          } else {
            accepted++;
            checkAccepted(result);
          }
        }),
        fuzz(4000)
      );
      reaches(accepted, 100, 4000);
      reaches(refused, 100, 4000);
    }
  );

  it('refuses everything that is not an object', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.double(),
          fc.boolean(),
          fc.constant(null),
          fc.array(fc.jsonValue())
        ),
        (raw) => {
          const result = attempt(raw);
          expect(result).toBeInstanceOf(AlertRulesError);
          expect((result as AlertRulesError).field).toBe('rule');
        }
      ),
      fuzz(300)
    );
  });

  it('refuses a field it does not know, however the rule is otherwise valid', async () => {
    const unknown = id.filter(
      (name) =>
        !['id', 'metric', 'for', 'severity', 'message', 'disabled', 'atleast'].includes(name) &&
        !/^(atLeast|atMost|bitsSet|noReadingFor|clearAfter)$/.test(name)
    );
    await fc.assert(
      fc.property(validEntry, unknown, fc.jsonValue(), (entry, name, value) => {
        fc.pre(!(name in entry));
        const result = attempt({ ...entry, [name]: value });
        expect(result).toBeInstanceOf(AlertRulesError);
        expect((result as AlertRulesError).field).toBe(name);
      }),
      fuzz(500)
    );
  });
});

describe('parseRuleEntry, on the edges of the rules', () => {
  const rule = (extra: Record<string, unknown>) => ({
    id: 'a',
    metric: 'cpu_load',
    severity: 'warning',
    message: 'm',
    atLeast: 1,
    ...extra
  });

  it('accepts a 32-bit mask and refuses 33 bits or more', async () => {
    const { atLeast: _unused, ...bare } = rule({});
    expect(attempt({ ...bare, bitsSet: 0xffffffff })).not.toBeInstanceOf(Error);
    expect(attempt({ ...bare, bitsSet: 0x100000000 })).toBeInstanceOf(AlertRulesError);
    await fc.assert(
      fc.property(fc.integer({ min: 0x100000000, max: Number.MAX_SAFE_INTEGER }), (mask) => {
        const result = attempt({ ...bare, bitsSet: mask });
        expect((result as AlertRulesError).field).toBe('bitsSet');
      }),
      fuzz(200)
    );
  });

  it('refuses "forever" for every duration field, and "*" for a threshold', () => {
    for (const field of ['for', 'clearAfter']) {
      expect((attempt(rule({ [field]: 'forever' })) as AlertRulesError).field).toBe(field);
    }
    const silence = { id: 'a', metric: 'x', severity: 'warning', message: 'm' };
    expect(attempt({ ...silence, noReadingFor: 'forever' })).toBeInstanceOf(AlertRulesError);
    expect(
      attempt({ id: 'a', severity: 'warning', message: 'm', certExpiresWithin: 'forever' })
    ).toBeInstanceOf(AlertRulesError);
    for (const kind of ['atLeast', 'atMost', 'bitsSet']) {
      const { atLeast: _unused, ...bare } = rule({ metric: '*' });
      expect((attempt({ ...bare, [kind]: 1 }) as AlertRulesError).field).toBe('metric');
    }
    expect(attempt({ ...silence, metric: '*', noReadingFor: '5min' })).not.toBeInstanceOf(Error);
  });

  it('refuses a message of only white space, of any kind', async () => {
    await fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\u00a0', '\u2003'), maxLength: 6 }),
        (blank) => {
          const result = attempt(rule({ message: blank }));
          expect((result as AlertRulesError).field).toBe('message');
        }
      ),
      fuzz(100)
    );
  });
});

describe('parseRuleEntry, on valid input', () => {
  it('accepts every generated rule and reads it back through ruleToEntry', async () => {
    await fc.assert(
      fc.property(validEntry, fc.constantFrom('file', 'saved'), (raw, source) => {
        const result = attempt(raw, source);
        expect(result).not.toBeInstanceOf(Error);
        const entry = result as Entry;
        expect(entry.disabled).toBe(false);
        checkAccepted(entry);
        const written = ruleToEntry(entry.rule!);
        const again = attempt(written, source) as Entry;
        expect(again).not.toBeInstanceOf(Error);
        expect(again.rule).toEqual(entry.rule);
        expect(ruleToEntry(again.rule!)).toEqual(written);
      }),
      fuzz(1500)
    );
  });

  it('reads a generated duration as its milliseconds, and "for" defaults clearAfter', async () => {
    await fc.assert(
      fc.property(id, threshold, seconds, (ruleId, value, s) => {
        const entry = parseRuleEntry(
          {
            id: ruleId,
            metric: 'm',
            atLeast: value,
            for: `${s}s`,
            severity: 'warning',
            message: 'm'
          },
          WHERE,
          'file'
        );
        expect(entry.rule).toMatchObject({
          atLeast: value,
          forMs: s * 1000,
          clearAfterMs: s * 1000
        });
      }),
      fuzz(300)
    );
  });

  it('keeps a disabled rule as it is for a saved entry and drops its fields for a file entry', async () => {
    await fc.assert(
      fc.property(validEntry, (raw) => {
        const withFlag = { ...raw, disabled: true };
        const file = attempt(withFlag, 'file') as Entry;
        expect(file).toEqual({ id: raw.id, disabled: true });
        const saved = attempt(withFlag, 'saved') as Entry;
        expect(saved.disabled).toBe(true);
        expect(saved.rule).toEqual((attempt(raw, 'saved') as Entry).rule);
        expect(attempt({ id: raw.id, disabled: true }, 'saved')).toEqual({
          id: raw.id,
          disabled: true
        });
      }),
      fuzz(300)
    );
  });
});

describe('resolveRules and readRulesFile', () => {
  const options = {
    cores: 4,
    metrics: [
      'cpu_load',
      'load_1',
      'cpu_temperature',
      'throttled',
      'swap_used',
      'swap_io',
      'disk_used',
      'boot_used'
    ].map((metricId) => ({ id: metricId, intervalMs: 10_000 })),
    rawRetentionMs: 2 * 86_400_000
  };
  const resolve = (text: string): Error | number => {
    try {
      return resolveRules({ ...options, file: { name: 'a.json', text } }).length;
    } catch (error) {
      return error as Error;
    }
  };

  it('throws only AlertRulesError for any file text, and keeps valid files', async () => {
    let accepted = 0;
    const text = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc.string({ unit: 'binary', maxLength: 80 }),
      fc.jsonValue().map((v) => JSON.stringify(v)),
      fc.jsonValue().map((v) => JSON.stringify({ rules: v })),
      fc.array(rawEntry, { maxLength: 4 }).map((rules) => JSON.stringify({ rules })),
      fc
        .array(validEntry, { maxLength: 4 })
        .map((rules) =>
          JSON.stringify({ rules: rules.map((rule) => ({ ...rule, metric: undefined })) })
        )
    );
    await fc.assert(
      fc.property(text, (raw) => {
        const result = resolve(raw);
        if (result instanceof Error) {
          expect(result).toBeInstanceOf(AlertRulesError);
        } else {
          accepted++;
          expect(result).toBeGreaterThanOrEqual(13);
        }
      }),
      fuzz(2000)
    );
    reaches(accepted, 20, 2000);
  });

  it('accepts a rules file of generated valid rules on known metrics', async () => {
    const known = fc.constantFrom('cpu_load', 'disk_used', 'throttled');
    await fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({ id: id.map((x) => `r_${x}`), atLeast: threshold, severity, message }),
          { selector: (r) => r.id, maxLength: 5 }
        ),
        known,
        (rules, metricId) => {
          const file = {
            name: 'a.json',
            text: JSON.stringify({ rules: rules.map((r) => ({ ...r, metric: metricId })) })
          };
          const resolved = resolveRules({ ...options, file });
          for (const r of rules)
            expect(resolved.find((x) => x.id === r.id)?.atLeast).toBe(r.atLeast + 0);
        }
      ),
      fuzz(300)
    );
  });

  describe('readRulesFile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pipulse-rules-fuzz-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('returns the text of a file as UTF-8 and the path as its name', async () => {
      let n = 0;
      await fc.assert(
        fc.property(fc.uint8Array({ maxLength: 200 }), (bytes) => {
          const path = join(dir, `f${n++}.json`);
          writeFileSync(path, bytes);
          expect(readRulesFile(path)).toEqual({
            name: path,
            text: Buffer.from(bytes).toString('utf8')
          });
        }),
        fuzz(100)
      );
    });

    it('turns any unreadable path into an AlertRulesError naming the file', async () => {
      await fc.assert(
        fc.property(
          fc.oneof(fc.string({ maxLength: 40 }), fc.string({ unit: 'binary', maxLength: 40 })),
          (name) => {
            const path = join(dir, 'missing', name);
            let error: unknown;
            try {
              readRulesFile(path);
            } catch (e) {
              error = e;
            }
            expect(error).toBeInstanceOf(AlertRulesError);
            expect((error as Error).message).toContain('PIPULSE_ALERTS_FILE');
            expect((error as Error).message).toContain('could not be read');
          }
        ),
        fuzz(300)
      );
      for (const path of [dir, '', 'a\u0000b', join(dir, 'x\u0000')]) {
        expect(() => readRulesFile(path)).toThrow(AlertRulesError);
      }
    });
  });

  it('stays fast on 64 KiB of awkward rule text', () => {
    for (const text of [
      '['.repeat(65536),
      JSON.stringify({ rules: [{ id: 'a', message: 'x'.repeat(65000) }] }),
      JSON.stringify({ rules: Array.from({ length: 3000 }, (_, i) => ({ id: `r${i}` })) })
    ]) {
      const start = performance.now();
      resolve(text);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
