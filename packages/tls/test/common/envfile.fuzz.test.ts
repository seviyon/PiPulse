import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseEnvFile } from '../../src/common/envfile.js';
import { fuzz } from '../fuzz.js';

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const piece = fc.constantFrom(
  'PIPULSE_TLS',
  'A',
  '_x1',
  '1A',
  'A B',
  '=',
  '"',
  "'",
  '#',
  ';',
  ' ',
  '\t',
  '\n',
  '\r\n',
  '__proto__',
  'constructor',
  'on',
  'é'
);
const key = fc.oneof(
  fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,10}$/),
  fc.constantFrom('PIPULSE_TLS', '__proto__', 'constructor'),
  piece
);
const pair = fc
  .tuple(
    fc.constantFrom('', ' '),
    key,
    fc.constantFrom('', ' '),
    fc.constantFrom('', '"', "'", '#'),
    fc.string({ maxLength: 12 }),
    fc.constantFrom('', '"', "'")
  )
  .map(([a, k, b, open, v, close]) => `${a}${k}${b}=${open}${v}${close}`);
const lineText = fc.oneof(
  { weight: 3, arbitrary: pair },
  fc.array(piece, { maxLength: 12 }).map((p) => p.join('')),
  fc.string({ maxLength: 40 }),
  fc.string({ unit: 'binary', maxLength: 40 })
);
const document = fc.array(lineText, { maxLength: 12 }).map((lines) => lines.join('\n'));

describe('the env file reader on generated input', () => {
  it('never throws and yields only valid keys with string values', async () => {
    const settings = fuzz(2000);
    let nonEmpty = 0;
    let quoted = 0;
    await fc.assert(
      fc.property(fc.oneof(document, fc.string({ unit: 'binary' })), (text) => {
        const values = parseEnvFile(text);
        expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
        const keys = Object.keys(values);
        if (keys.length > 0) nonEmpty++;
        for (const key of keys) {
          expect(key).toMatch(KEY);
          expect(typeof values[key]).toBe('string');
          expect(values[key]).not.toMatch(/[\r\n]/);
        }
        if (/^[^\n#;]*=\s*["'].*["']\s*$/m.test(text)) quoted++;
      }),
      settings
    );
    if (settings.numRuns >= 2000) {
      expect(nonEmpty).toBeGreaterThan(300);
      expect(quoted).toBeGreaterThan(30);
    }
  });

  it('reads back KEY=VALUE lines, the last one winning, whatever the line ends', async () => {
    const key = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/).filter((k) => k !== '__proto__');
    const value = fc.stringMatching(/^[A-Za-z0-9/._:@-]{0,20}$/);
    const entry = fc.record({
      key,
      value,
      quote: fc.constantFrom('', '"', "'"),
      before: fc.constantFrom('', ' ', '\t'),
      around: fc.constantFrom('', ' ')
    });
    await fc.assert(
      fc.property(
        fc.array(entry, { maxLength: 8 }),
        fc.constantFrom('\n', '\r\n'),
        (entries, eol) => {
          const text = entries
            .map(
              (e) =>
                `${e.before}${e.key}${e.around}=${e.around}${e.quote}${e.value}${e.quote}${e.around}`
            )
            .join(`${eol}# a comment${eol}`);
          const expected: Record<string, string> = {};
          for (const e of entries) expected[e.key] = e.value;
          expect(parseEnvFile(text)).toEqual(expected);
        }
      ),
      fuzz(500)
    );
  });

  it('skips comments and lines without a valid key', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('#', ';', '', '=x', '1A=x', 'A B=x', '-A=x', 'A-B=x', 'é=x', 'A'),
        fc.constantFrom('', ' ', '\t'),
        (line, blank) => {
          expect(parseEnvFile(`${blank}${line}${blank}`)).toEqual({});
        }
      ),
      fuzz(50)
    );
  });

  it('stays fast on 64 KiB of "=" and quote characters', () => {
    const inputs = [
      '='.repeat(65536),
      '"'.repeat(65536),
      "'".repeat(65536),
      'A=' + '"'.repeat(65000),
      'A=' + '="'.repeat(32000),
      '="'.repeat(21000),
      `A=${"'".repeat(30000)}\nB=${'"'.repeat(30000)}`,
      'A=\n'.repeat(20000),
      ' '.repeat(65000) + 'A=1'
    ];
    for (const text of inputs) {
      const started = performance.now();
      parseEnvFile(text);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
