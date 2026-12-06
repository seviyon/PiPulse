import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_LISTED, parsePolicy, parseSimulation } from '../src/updates.js';
import { fuzz } from './fuzz.js';

const NAME = /^[a-z0-9][a-z0-9+.-]{0,99}$/;
const VERSION = /^[0-9A-Za-z.+:~-]{1,64}$/;

const name = fc.stringMatching(/^[a-z0-9][a-z0-9+.-]{0,30}$/);
const version = fc.stringMatching(/^[0-9][0-9A-Za-z.+:~-]{0,30}$/);
const arch = fc.constantFrom('arm64', 'armhf', 'all', 'amd64');
const origin = fc.constantFrom(
  'Debian:12.1/stable',
  'Raspbian:stable',
  'Debian-Security:12/stable-security',
  'pipulse:stable'
);

/** Any text apt could print, or a hostile repository could make it print. */
const hostile = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 400 }),
  fc.string({ unit: 'grapheme', maxLength: 200 }),
  fc
    .array(
      fc.oneof(
        fc.constantFrom(
          'Inst ',
          'Conf ',
          'Remv ',
          '[',
          ']',
          '(',
          ')',
          '\n',
          '\r\n',
          '  ',
          'The following packages have been kept back:',
          '  Installed: ',
          '  Candidate: ',
          '(none)',
          '\u0000',
          '\u202e',
          ' '
        ),
        name,
        version,
        fc.string({ maxLength: 8 })
      ),
      { maxLength: 40 }
    )
    .map((pieces) => pieces.join(''))
);

type Upgrade = { name: string; from: string; to: string; arch: string; origin: string };
const upgrades = fc.uniqueArray(fc.record({ name, from: version, to: version, arch, origin }), {
  selector: (u) => u.name,
  maxLength: 40
});
const newInstalls = fc.uniqueArray(fc.record({ name, to: version, arch, origin }), {
  selector: (u) => u.name,
  maxLength: 10
});

const instLine = (u: Upgrade) => `Inst ${u.name} [${u.from}] (${u.to} ${u.origin} [${u.arch}])`;

describe('parseSimulation on any text', () => {
  it('never throws and returns only plain, well-formed fields', () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const result = parseSimulation(text);
        expect(Object.keys(result).sort()).toEqual(['keptBack', 'packages', 'total']);
        expect(Number.isInteger(result.total) && result.total >= 0).toBe(true);
        expect(result.packages.length).toBeLessThanOrEqual(Math.min(result.total, MAX_LISTED));
        expect(result.keptBack.length).toBeLessThanOrEqual(MAX_LISTED);
        expect(new Set(result.keptBack).size).toBe(result.keptBack.length);
        expect(new Set(result.packages.map((p) => p.name)).size).toBe(result.packages.length);
        for (const n of result.keptBack) expect(n).toMatch(NAME);
        for (const p of result.packages) {
          expect(Object.keys(p).sort()).toEqual(['from', 'name', 'to']);
          expect(p.name).toMatch(NAME);
          for (const v of [p.from, p.to]) {
            expect(typeof v).toBe('string');
            expect(v).not.toMatch(/\s/);
            expect(v.length).toBeGreaterThan(0);
          }
          expect(text).toContain(p.name);
        }
        // never more packages than lines that could be one
        expect(result.total).toBeLessThanOrEqual(text.split('\n').length);
      }),
      fuzz(1500)
    );
  });

  it('reads generated upgrade lines back exactly, ignoring new installs and other lines', () => {
    fc.assert(
      fc.property(
        upgrades,
        newInstalls,
        fc.uniqueArray(name, { maxLength: 8 }),
        fc.boolean(),
        (ups, fresh, kept, keptFirst) => {
          const freshOnly = fresh.filter((f) => !ups.some((u) => u.name === f.name));
          const keptLines = kept.length
            ? [
                'The following packages have been kept back:',
                `  ${kept.join(' ')}`,
                'The following packages will be upgraded:'
              ]
            : [];
          const body = [
            'Reading package lists...',
            ...freshOnly.map((f) => `Inst ${f.name} (${f.to} ${f.origin} [${f.arch}])`),
            ...ups.map(instLine),
            ...ups.map((u) => `Conf ${u.name} (${u.to} ${u.origin} [${u.arch}])`)
          ];
          const text = (keptFirst ? [...keptLines, ...body] : [...body, ...keptLines]).join('\n');
          const result = parseSimulation(text);
          expect(result.total).toBe(ups.length);
          expect(result.packages).toEqual(
            ups.map((u) => ({ name: u.name, from: u.from, to: u.to }))
          );
          expect(result.keptBack).toEqual(kept);
        }
      ),
      fuzz(500)
    );
  });

  it('counts a repeated package once and lists at most MAX_LISTED with an exact total', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_LISTED + 150 }), version, (count, v) => {
        const names = Array.from({ length: count }, (_, i) => `pkg${i}`);
        const text = [...names, ...names]
          .map((n) => `Inst ${n} [${v}] (${v}1 Debian:stable [arm64])`)
          .join('\n');
        const result = parseSimulation(text);
        expect(result.total).toBe(count);
        expect(result.packages.map((p) => p.name)).toEqual(names.slice(0, MAX_LISTED));
      }),
      fuzz(60)
    );
  });

  it('stays fast on 1 MiB of text and on a very long list', () => {
    const texts = [
      'x'.repeat(1 << 20),
      ' '.repeat(1 << 20),
      '\n'.repeat(1 << 20),
      'Inst '.repeat(200_000),
      `The following packages have been kept back:\n${'  a'.repeat(300_000)}`,
      'Inst a [1] ('.repeat(90_000),
      Array.from({ length: 50_000 }, (_, i) => `Inst pkg${i} [1] (2 o [arm64])`).join('\n')
    ];
    for (const text of texts) {
      const started = performance.now();
      const result = parseSimulation(text);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result.total).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('parsePolicy on any text', () => {
  it('never throws and gives null or a plain version word', () => {
    fc.assert(
      fc.property(hostile, (text) => {
        const result = parsePolicy(text);
        expect(Object.keys(result).sort()).toEqual(['candidate', 'installed']);
        for (const v of [result.installed, result.candidate]) {
          if (v !== null) {
            expect(v).toMatch(VERSION);
            expect(v).not.toBe('(none)');
            expect(text).toContain(v);
          }
        }
      }),
      fuzz(1500)
    );
  });

  it('reads generated policy output back exactly, "(none)" as null', () => {
    const field = fc.option(version, { nil: null });
    fc.assert(
      fc.property(field, field, fc.boolean(), (installed, candidate, hostileTable) => {
        const show = (v: string | null) => v ?? '(none)';
        const text = [
          'pipulse:',
          `  Installed: ${show(installed)}`,
          `  Candidate: ${show(candidate)}`,
          '  Version table:',
          hostileTable
            ? ' *** 9.9.9 500\n        500 http://example.test stable/main armhf Packages'
            : '',
          candidate ? ` ${candidate} 500` : ''
        ].join('\n');
        expect(parsePolicy(text)).toEqual({ installed, candidate });
      }),
      fuzz(500)
    );
  });

  it('refuses versions that are too long or hold odd characters', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.stringMatching(/^[0-9a-z.]{65,120}$/),
          fc.stringMatching(/^[0-9]{1,5}[;$`'"\\<>|&*(){}][0-9]{0,5}$/)
        ),
        (bad) => {
          expect(parsePolicy(`pipulse:\n  Installed: ${bad}\n  Candidate: ${bad}\n`)).toEqual({
            installed: null,
            candidate: null
          });
        }
      ),
      fuzz(200)
    );
  });

  it('does not list a package whose old version is empty', () => {
    expect(parseSimulation('Inst foo [] (1.0 Debian:stable [all])\n')).toEqual({
      packages: [],
      keptBack: [],
      total: 0
    });
  });

  it('stays fast on 1 MiB of text', () => {
    const texts = [
      ' '.repeat(1 << 20),
      '  Installed: '.repeat(80_000),
      `${'  '.repeat(500_000)}Installed:`,
      'x\n'.repeat(500_000)
    ];
    for (const text of texts) {
      const started = performance.now();
      parsePolicy(text);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
