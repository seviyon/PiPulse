import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseDuration } from '../src/duration.js';
import { fuzz } from './fuzz.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const UNITS: Record<string, number> = {
  s: 1000,
  min: MIN,
  h: 60 * MIN,
  d: DAY,
  w: 7 * DAY,
  y: 365 * DAY
};

const outcome = (text: string, allowZero = false): number | Error => {
  try {
    return parseDuration('PIPULSE_X', text, { allowZero });
  } catch (error) {
    return error as Error;
  }
};

const unit = fc.constantFrom(...Object.keys(UNITS));
const digits = fc.string({ unit: fc.constantFrom(...'0123456789'), minLength: 1, maxLength: 12 });
const amount = fc.oneof(
  digits,
  fc.tuple(digits, digits).map(([whole, fraction]) => `${whole}.${fraction}`)
);
const space = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r', ' ', ' '), maxLength: 3 });
const upper = (text: string, flips: boolean[]): string =>
  [...text].map((c, i) => (flips[i % Math.max(flips.length, 1)] ? c.toUpperCase() : c)).join('');

/** Strings made of the parser's own alphabet, so most are nearly valid. */
const nearly = fc
  .array(
    fc.oneof(
      digits,
      fc.constantFrom('.', '-', '+', 'e', 'm', 'min', 's', 'h', 'd', 'w', 'y', ' ', 'forever', '0')
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join(''));
const anything = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.string({ unit: 'grapheme', maxLength: 20 }),
  nearly
);

describe('parseDuration, on any text', () => {
  it('throws only a plain Error that names the setting, or returns a positive number', async () => {
    await fc.assert(
      fc.property(anything, fc.boolean(), (text, allowZero) => {
        const result = outcome(text, allowZero);
        if (result instanceof Error) {
          expect(result.constructor).toBe(Error);
          expect(result.message.startsWith('PIPULSE_X must be a duration')).toBe(true);
        } else {
          expect(Number.isNaN(result)).toBe(false);
          expect(result).toBeGreaterThanOrEqual(0);
          if (!allowZero) expect(result).toBeGreaterThan(0);
        }
      }),
      fuzz(3000)
    );
  });

  it('returns Infinity only for "forever", never for a number that was written', async () => {
    await fc.assert(
      fc.property(anything, (text) => {
        const result = outcome(text);
        if (!(result instanceof Error) && result === Infinity) {
          expect(text.trim().toLowerCase()).toBe('forever');
        }
      }),
      fuzz(3000)
    );
  });

  it('reaches both sides: generated text is both accepted and refused', async () => {
    const sample = await fc.sample(nearly, { seed: 20261204, numRuns: 2000 });
    const results = sample.map((text) => outcome(text));
    expect(results.some((r) => !(r instanceof Error))).toBe(true);
    expect(results.some((r) => r instanceof Error)).toBe(true);
  });

  it('stays fast on 64 KiB of awkward text', () => {
    for (const text of [
      '9'.repeat(65536),
      ` ${'0'.repeat(65536)}s`,
      `${'1'.repeat(32768)}.${'1'.repeat(32768)}x`,
      ' '.repeat(65536),
      'forever'.repeat(9362)
    ]) {
      const start = performance.now();
      outcome(text);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});

describe('parseDuration, on valid text', () => {
  it('reads a number and a unit back exactly, in milliseconds', async () => {
    await fc.assert(
      fc.property(
        amount.filter((a) => Number(a) > 0),
        unit,
        space,
        space,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        (a, u, before, after, flips) => {
          const written = `${before}${upper(`${a}${u}`, flips)}${after}`;
          // Ten digits at most keep every product finite, so this is the whole contract.
          expect(outcome(written)).toBe(Number(a) * UNITS[u]!);
        }
      ),
      fuzz(3000)
    );
  });

  it('accepts "forever" in any case and spacing as Infinity', async () => {
    await fc.assert(
      fc.property(
        space,
        space,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 7 }),
        (b, a, flips) => {
          expect(outcome(`${b}${upper('forever', flips)}${a}`)).toBe(Infinity);
        }
      ),
      fuzz(300)
    );
  });

  it('accepts zero in any spelling only with allowZero', async () => {
    const zero = fc.oneof(
      fc.string({ unit: fc.constant('0'), minLength: 1, maxLength: 5 }),
      fc
        .tuple(
          fc.string({ unit: fc.constant('0'), minLength: 1, maxLength: 3 }),
          fc.string({ unit: fc.constant('0'), minLength: 1, maxLength: 3 })
        )
        .map(([x, y]) => `${x}.${y}`)
    );
    await fc.assert(
      fc.property(zero, unit, (z, u) => {
        expect(outcome(`${z}${u}`)).toBeInstanceOf(Error);
        expect(outcome(`${z}${u}`, true)).toBe(0);
      }),
      fuzz(300)
    );
  });

  it('refuses a unit-less number, a bare m, a sign, an exponent and a missing number', async () => {
    await fc.assert(
      fc.property(
        amount,
        fc.constantFrom('', 'm', 'ms', 'sec', 'hr', 'days', 'M', 'mo'),
        (a, u) => {
          expect(outcome(`${a}${u}`)).toBeInstanceOf(Error);
        }
      ),
      fuzz(300)
    );
    for (const text of [
      '-1s',
      '+1s',
      '1e3s',
      '.5s',
      '5.s',
      's',
      '',
      ' ',
      '1 s',
      '1s1s',
      'Infinity',
      'NaN'
    ]) {
      expect(outcome(text)).toBeInstanceOf(Error);
    }
  });
});
