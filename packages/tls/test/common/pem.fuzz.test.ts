import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_PEM_BLOCKS,
  MAX_PEM_BYTES,
  parseBundle,
  parseCertificateFile,
  parseKeyFile,
  parsePemBlocks,
  PemError,
  type PemBlock
} from '../../src/common/pem.js';
import { fuzz } from '../fuzz.js';
import { fixture } from '../helpers.js';

const certificate = fixture('root-ca.crt');
const key = fixture('leaf.key');

const parsers: ((text: string) => unknown)[] = [
  (text) => parsePemBlocks(text, 'x'),
  (text) => parsePemBlocks(text, 'x', { skipText: true }),
  (text) => parseBundle(text, 'x'),
  (text) => parseKeyFile(text, 'x'),
  (text) => parseCertificateFile(text, 'x')
];

/** In every generated body line, so an error message that quotes one is caught. */
const MARKER = 'Zm9vU0VDUkVU';

const label = fc.constantFrom(
  'CERTIFICATE',
  'PRIVATE KEY',
  'EC PARAMETERS',
  'ENCRYPTED PRIVATE KEY'
);
const base64 = fc.string({
  unit: fc.constantFrom(...'ABCXYZabcxyz0189+/='),
  maxLength: 20
});
const bodyLine = fc.tuple(base64, base64).map(([before, after]) => before + MARKER + after);
const space = fc.constantFrom('\n', '\r\n', '\r', ' ', '\t');
const fragment = fc.oneof(
  label.map((l) => `-----BEGIN ${l}-----`),
  label.map((l) => `-----END ${l}-----`),
  bodyLine,
  fc.string({ maxLength: 20 }),
  space,
  fc.constantFrom(certificate, key)
);
const block = fc.oneof(
  fc.constantFrom(certificate, key),
  fc
    .tuple(label, fc.array(bodyLine, { minLength: 1, maxLength: 3 }))
    .map(([l, lines]) => `-----BEGIN ${l}-----\n${lines.join('\n')}\n-----END ${l}-----\n`)
);
const joined = (parts: string[]): string => parts.join('');

/** Fragments in any order: nearly always broken somewhere. */
const jumble = fc.array(fragment, { maxLength: 30 }).map(joined);
/** Whole blocks, up to more than the limit, so that some files are accepted. */
const blockList = fc
  .array(fc.tuple(block, space).map(joined), { minLength: 1, maxLength: 12, size: 'max' })
  .map(joined);
/** A block list with one fragment dropped in anywhere. */
const spoiled = fc.tuple(blockList, fragment, fc.nat()).map(([text, extra, n]) => {
  const at = n % (text.length + 1);
  return text.slice(0, at) + extra + text.slice(at);
});

const damaged = fc.oneof(jumble, blockList, spoiled);
const anyText = fc.oneof(fc.string({ unit: 'binary' }), damaged);

function onlyPemError(parse: (text: string) => unknown, text: string): void {
  try {
    parse(text);
  } catch (error) {
    expect(error).toBeInstanceOf(PemError);
  }
}

describe('PEM parsing of generated and damaged input', () => {
  it('throws nothing but PemError', async () => {
    await fc.assert(
      fc.property(anyText, (text) => {
        for (const parse of parsers) onlyPemError(parse, text);
      }),
      fuzz(500)
    );
  });

  it('never quotes a block body', async () => {
    await fc.assert(
      fc.property(anyText, (text) => {
        for (const parse of parsers) {
          try {
            parse(text);
          } catch (error) {
            expect((error as Error).message).not.toContain(MARKER);
          }
        }
      }),
      fuzz(500)
    );
  });

  it(`returns at most ${MAX_PEM_BLOCKS} blocks, and each parses again to itself`, async () => {
    await fc.assert(
      fc.property(anyText, fc.boolean(), (text, skipText) => {
        let blocks: PemBlock[];
        try {
          blocks = parsePemBlocks(text, 'x', { skipText });
        } catch (error) {
          expect(error).toBeInstanceOf(PemError);
          return;
        }
        expect(blocks.length).toBeLessThanOrEqual(8);
        for (const b of blocks) expect(parsePemBlocks(b.pem, 'x')).toEqual([b]);
      }),
      fuzz(500)
    );
  });

  it('reads a valid file back as the blocks written, whatever the line ends', async () => {
    const lines = fc.array(bodyLine, { minLength: 1, maxLength: 3 });
    const written = fc.record({
      blocks: fc.array(fc.tuple(label, lines), { minLength: 1, maxLength: MAX_PEM_BLOCKS }),
      eol: fc.constantFrom('\n', '\r\n'),
      blank: fc.constantFrom('', ' ', '\t', '  '),
      gap: fc.constantFrom('', '\n', '\r\n\r\n', ' \n'),
      final: fc.boolean()
    });
    await fc.assert(
      fc.property(written, ({ blocks, eol, blank, gap, final }) => {
        const text =
          blocks
            .map(([l, body]) =>
              [`-----BEGIN ${l}-----`, ...body, `-----END ${l}-----`]
                .map((line) => line + blank)
                .join(eol)
            )
            .join(eol + gap) + (final ? eol : '');
        const expected = blocks.map(([l, body]) => ({
          label: l,
          pem: `-----BEGIN ${l}-----\n${body.join('\n')}\n-----END ${l}-----\n`
        }));
        for (const skipText of [false, true]) {
          expect(parsePemBlocks(text, 'x', { skipText })).toEqual(expected);
        }
      }),
      fuzz(300)
    );
  });

  it('refuses a block whose END label differs from its BEGIN label', async () => {
    await fc.assert(
      fc.property(
        fc.tuple(label, label).filter(([begin, end]) => begin !== end),
        fc.array(bodyLine, { minLength: 1, maxLength: 3 }),
        ([begin, end], lines) => {
          const text = `-----BEGIN ${begin}-----\n${lines.join('\n')}\n-----END ${end}-----\n`;
          for (const skipText of [false, true]) {
            expect(() => parsePemBlocks(text, 'x', { skipText })).toThrow(PemError);
          }
          for (const parse of parsers) onlyPemError(parse, text);
        }
      ),
      fuzz(100)
    );
  });

  it('refuses more than 64 KiB', async () => {
    // The padded certificates would parse if it weren't for their size, and the one padded
    // with ideographic spaces (3 bytes each) is over the limit in bytes only, not in
    // characters. Repeated units are mostly broken anyway, so the assertion names the size.
    const padded = (blank: string) =>
      fc
        .nat(1000)
        .map((n) => certificate + blank.repeat(MAX_PEM_BYTES / Buffer.byteLength(blank) + n + 1));
    const oversized = fc.oneof(
      padded(' '),
      padded('\u3000'),
      fc
        .oneof(fc.string({ unit: 'binary', minLength: 1 }), damaged)
        .filter((unit) => unit !== '')
        .map((unit) => unit.repeat(Math.floor(MAX_PEM_BYTES / Buffer.byteLength(unit)) + 1))
    );
    await fc.assert(
      fc.property(oversized, (text) => {
        expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(65536);
        for (const parse of parsers) {
          expect(() => parse(text)).toThrow(PemError);
          expect(() => parse(text)).toThrow(/larger than 64 KiB/);
        }
      }),
      fuzz(50)
    );
  });

  it.each([
    ['a byte-order mark', '\uFEFF' + certificate],
    ['bare CR line ends', certificate.replaceAll('\n', '\r')]
  ])('reads a file with %s as the clean file, or refuses it', (_name, text) => {
    for (const skipText of [false, true]) {
      let blocks: PemBlock[];
      try {
        blocks = parsePemBlocks(text, 'x', { skipText });
      } catch (error) {
        expect(error).toBeInstanceOf(PemError);
        continue;
      }
      expect(blocks).toEqual(parsePemBlocks(certificate, 'x', { skipText }));
    }
  });

  it.each([
    ['repeated BEGIN lines', '-----BEGIN A-----\n'.repeat(3400)],
    ['spaces before a letter', ' '.repeat(60 * 1024) + 'x'],
    ['BEGIN openings on one line', '-----BEGIN '.repeat(5500)]
  ])('stays fast on long awkward input: %s', (_name, text) => {
    // Under the size limit, or the parsers would never look at it.
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PEM_BYTES);
    for (const parse of parsers) {
      const started = performance.now();
      onlyPemError(parse, text);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
