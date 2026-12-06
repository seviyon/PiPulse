import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseReach } from '../src/apt-reach.js';
import { fuzz } from './fuzz.js';

const word = fc.stringMatching(/^[a-z][a-z0-9.-]{2,14}$/);
const secret = fc.stringMatching(/^[A-Za-z0-9]{12,20}$/);
const size = fc.option(fc.constantFrom('[151 kB]', '[43.2 kB]', '[1,024 B]'), { nil: null });

interface Source {
  url: string;
  suite: string;
  /** What apt prints for its InRelease: reached or not. */
  fate: 'Get' | 'Hit' | 'Err' | 'Ign' | 'GetThenErr' | 'ErrThenGet';
}

const sources = fc.uniqueArray(
  fc.record({
    host: word,
    user: secret,
    suite: word,
    fate: fc.constantFrom('Get', 'Hit', 'Err', 'Ign', 'GetThenErr', 'ErrThenGet') as fc.Arbitrary<
      Source['fate']
    >
  }),
  { selector: (s) => `${s.host}|${s.suite}`, minLength: 0, maxLength: 12 }
);

const render = (list: { host: string; user: string; suite: string; fate: Source['fate'] }[]) => {
  const out: string[] = [];
  list.forEach((s, i) => {
    const id = i + 1;
    const what = `http://${s.user}@${s.host}.test/debian ${s.suite} InRelease`;
    if (s.fate === 'ErrThenGet') out.push(`Err:${id} ${what}`);
    if (s.fate === 'Get' || s.fate === 'GetThenErr' || s.fate === 'ErrThenGet')
      out.push(`Get:${id} ${what} [151 kB]`);
    if (s.fate === 'Hit') out.push(`Hit:${id} ${what}`);
    if (s.fate === 'Ign') out.push(`Ign:${id} ${what}`);
    if (s.fate === 'Err' || s.fate === 'GetThenErr') {
      out.push(`Err:${id} ${what}`, '  Could not resolve host', '  The following signatures');
    }
  });
  return out;
};

const hostile = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 400 }),
  fc
    .array(
      fc.oneof(
        fc.constantFrom(
          'Get:1 ',
          'Hit:2 ',
          'Err:1 ',
          'Ign:3 ',
          'InRelease',
          'Release.gpg',
          'Release',
          ' [1 kB]',
          '\n',
          '\r\n',
          ' ',
          'http://u:p@h/x ',
          ':',
          '\u0000'
        ),
        fc.nat(20).map(String),
        fc.string({ maxLength: 8 })
      ),
      { maxLength: 40 }
    )
    .map((pieces) => pieces.join(''))
);

describe('parseReach on any text', () => {
  it('never throws; holds only a state and two consistent counts', () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const result = parseReach(text);
        expect(Object.keys(result).sort()).toEqual(['reached', 'state', 'total']);
        expect(Number.isInteger(result.reached) && result.reached >= 0).toBe(true);
        expect(Number.isInteger(result.total) && result.total >= 0).toBe(true);
        expect(result.reached).toBeLessThanOrEqual(result.total);
        expect(result.total).toBeLessThanOrEqual(text.split('\n').length);
        const expected =
          result.total === 0
            ? 'no-sources'
            : result.reached === result.total
              ? 'ok'
              : result.reached === 0
                ? 'failed'
                : 'partial';
        expect(result.state).toBe(expected);
      }),
      fuzz(1500)
    );
  });

  it('reads generated apt output back to the exact counts and never repeats a source', () => {
    fc.assert(
      fc.property(sources, fc.array(size, { maxLength: 3 }), (list, noise) => {
        const lines = render(list);
        // progress text between the lines must not matter
        const text = [...noise.map((n) => `${n ?? ''}`), ...lines, 'Reading package lists...'].join(
          '\n'
        );
        const result = parseReach(text);
        const reached = list.filter((s) => s.fate === 'Get' || s.fate === 'Hit').length;
        expect(result).toEqual({
          state:
            list.length === 0
              ? 'no-sources'
              : reached === list.length
                ? 'ok'
                : reached === 0
                  ? 'failed'
                  : 'partial',
          reached,
          total: list.length
        });
        // the result is counts only: nothing from the input is in it
        expect(['ok', 'partial', 'failed', 'no-sources']).toContain(result.state);
        const printed = JSON.stringify(result);
        for (const s of list) {
          expect(printed).not.toContain(s.user);
        }
      }),
      fuzz(600)
    );
  });

  it('counts a Release + Release.gpg source only when both came through', () => {
    fc.assert(
      fc.property(
        word,
        word,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (host, suite, release, gpg, inReleaseFirst) => {
          const base = `http://${host}.test/debian ${suite}`;
          const text = [
            inReleaseFirst ? `Ign:1 ${base} InRelease` : '',
            `${release ? 'Get' : 'Err'}:2 ${base} Release`,
            `${gpg ? 'Get' : 'Err'}:3 ${base} Release.gpg`
          ].join('\n');
          const ok = release && gpg;
          expect(parseReach(text)).toEqual({
            state: ok ? 'ok' : 'failed',
            reached: ok ? 1 : 0,
            total: 1
          });
        }
      ),
      fuzz(200)
    );
  });

  it('stays fast on 1 MiB of text and on very many lines', () => {
    const texts = [
      'x'.repeat(1 << 20),
      ' '.repeat(1 << 20),
      'Get:1 '.repeat(170_000),
      `Get:1 ${' '.repeat(1 << 20)}InRelease`,
      `Get:1 http://h/${'a '.repeat(500_000)}InRelease`,
      Array.from(
        { length: 40_000 },
        (_, i) => `Get:${i} http://h${i}.test/d s InRelease [1 kB]`
      ).join('\n')
    ];
    for (const text of texts) {
      const started = performance.now();
      const result = parseReach(text);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result.reached).toBeLessThanOrEqual(result.total);
    }
  });
});
