import { createHash, X509Certificate } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  leafNames,
  nameConstraints,
  pathLength,
  violatesNameConstraints,
  type LeafNames,
  type NameConstraints
} from '../../src/inspect/x509-constraints.js';
import { fuzz } from '../fuzz.js';
import { fixture } from '../helpers.js';

/** A TLV, with the length in short form or in one or two long-form bytes. */
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const n = body.length;
  if (n > 0xffff) throw new RangeError('longer than two length bytes');
  const length = n < 0x80 ? [n] : n <= 0xff ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
};
const extension = (oidHex: string, value: Buffer): Buffer =>
  der(0x30, der(0x06, Buffer.from(oidHex, 'hex')), der(0x04, value));
/** Only what the reader walks through. */
const asCert = (raw: Buffer): X509Certificate => ({ raw }) as unknown as X509Certificate;
const withParts = (...extensions: Buffer[]): X509Certificate =>
  asCert(der(0x30, der(0x30, der(0xa3, der(0x30, ...extensions)))));

const BASIC = '551d13';
const NAME_CONSTRAINTS = '551d1e';
const SAN = '551d11';

const bytes = (length: number) =>
  fc.uint8Array({ minLength: length, maxLength: length }).map((b) => Buffer.from(b));
const dnsName = fc.string({
  unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789.-'),
  minLength: 1,
  maxLength: 40
});

type Entry = { dns: string } | { ip: Buffer };
const entries = (...ipLengths: number[]) =>
  fc.array(
    fc.oneof(
      fc.record({ dns: dnsName }),
      fc.record({ ip: fc.oneof(...ipLengths.map((length) => bytes(length))) })
    ),
    { maxLength: 12, size: 'max' }
  );
const generalName = (entry: Entry): Buffer =>
  'dns' in entry ? der(0x82, Buffer.from(entry.dns, 'latin1')) : der(0x87, entry.ip);
const dnsOf = (list: Entry[]): string[] => list.flatMap((e) => ('dns' in e ? [e.dns] : []));
const ipOf = (list: Entry[]): Buffer[] => list.flatMap((e) => ('ip' in e ? [e.ip] : []));

/** The value of a nameConstraints extension: an empty group is left out. */
const constraintValue = (permitted: Entry[], excluded: Entry[]): Buffer => {
  const group = (tag: number, list: Entry[]) =>
    list.length === 0 ? [] : [der(tag, ...list.map((e) => der(0x30, generalName(e))))];
  return der(0x30, ...group(0xa0, permitted), ...group(0xa1, excluded));
};
const subtreeEntries = entries(8, 32);
const nameEntries = entries(4, 16);
const constraints = fc.tuple(subtreeEntries, subtreeEntries);

const nonEmptyConstraints = constraints.filter(([p, x]) => p.length + x.length > 0);
/** The groups of a nameConstraints value, each with its subtrees and the name inside each. */
const groupsOf = (permitted: Entry[], excluded: Entry[]) =>
  [
    [0xa0, permitted],
    [0xa1, excluded]
  ].flatMap(([tag, list]) =>
    (list as Entry[]).length === 0
      ? []
      : [
          {
            tag: tag as number,
            names: (list as Entry[]).map(generalName),
            subtrees: (list as Entry[]).map((e) => der(0x30, generalName(e)))
          }
        ]
  );
/** A certificate whose nameConstraints value holds exactly these (possibly broken) group bytes. */
const certWith = (groups: Buffer[]): X509Certificate =>
  withParts(extension(NAME_CONSTRAINTS, der(0x30, ...groups)));

const basicExtension = extension(BASIC, der(0x30, der(0x02, Buffer.from([1]))));
const sanExtension = (list: Entry[]) => extension(SAN, der(0x30, ...list.map(generalName)));
const constraintCert = fc
  .tuple(constraints, nameEntries)
  .map(([[permitted, excluded], names]) =>
    withParts(
      basicExtension,
      extension(NAME_CONSTRAINTS, constraintValue(permitted, excluded)),
      sanExtension(names)
    )
  );

const index = fc.nat(100_000);
const edit = fc.oneof(
  {
    arbitrary: fc.record({ kind: fc.constant('overwrite' as const), at: index, byte: fc.nat(255) }),
    weight: 4
  },
  {
    arbitrary: fc.record({ kind: fc.constant('delete' as const), at: index, byte: fc.nat(255) }),
    weight: 1
  },
  {
    arbitrary: fc.record({ kind: fc.constant('insert' as const), at: index, byte: fc.nat(255) }),
    weight: 1
  },
  {
    arbitrary: fc.record({ kind: fc.constant('truncate' as const), at: index, byte: fc.nat(255) }),
    weight: 1
  }
);
const apply = (raw: Buffer, edits: { kind: string; at: number; byte: number }[]): Buffer => {
  let out = Buffer.from(raw);
  for (const { kind, at, byte } of edits) {
    const i = at % (out.length + 1);
    const head = out.subarray(0, i);
    if (kind === 'truncate') out = Buffer.from(head);
    else if (kind === 'insert') out = Buffer.concat([head, Buffer.from([byte]), out.subarray(i)]);
    else if (kind === 'delete') out = Buffer.concat([head, out.subarray(i + 1)]);
    else if (i < out.length) out[i] = byte;
  }
  return out;
};

const fixtureCerts = ['root-ca.crt', 'intermediate.crt', 'leaf.crt'].map((name) =>
  asCert(new X509Certificate(fixture(name)).raw)
);
const damagedCert = fc
  .tuple(
    fc.oneof(fc.constantFrom(...fixtureCerts), constraintCert),
    fc.array(edit, { minLength: 1, maxLength: 8 })
  )
  .map(([cert, edits]) => asCert(apply(cert.raw, edits)));
const randomBytes = fc.uint8Array({ maxLength: 300 }).map((b) => Buffer.from(b));
/** Random bytes where an extension's value belongs, so the value parsers see them. */
const randomValue = fc
  .tuple(fc.constantFrom(BASIC, NAME_CONSTRAINTS, SAN), randomBytes, fc.boolean())
  .map(([id, value, sequence]) => withParts(extension(id, sequence ? der(0x30, value) : value)));
const anyCert = fc.oneof(
  { arbitrary: damagedCert, weight: 4 },
  { arbitrary: randomBytes.map(asCert), weight: 1 },
  { arbitrary: randomValue, weight: 1 }
);

const unconstrained: NameConstraints = {
  permitted: { dns: [], ip: [] },
  excluded: { dns: [], ip: [] }
};

/** All four functions on one certificate, with the shape of each result checked. */
function readAll(cert: X509Certificate) {
  const length = pathLength(cert);
  if (length !== undefined && length !== 'unreadable') {
    expect(Number.isInteger(length)).toBe(true);
    expect(length).toBeGreaterThanOrEqual(0);
  }
  const constrained = nameConstraints(cert);
  if (constrained !== undefined && constrained !== 'unreadable') {
    for (const subtrees of [constrained.permitted, constrained.excluded]) {
      expect(Array.isArray(subtrees.dns)).toBe(true);
      for (const { address, mask } of subtrees.ip) {
        expect([4, 16]).toContain(address.length);
        expect(mask.length).toBe(address.length);
      }
    }
  }
  const names = leafNames(cert);
  for (const address of names.ip) expect([4, 16]).toContain(address.length);
  const rules = typeof constrained === 'object' ? constrained : unconstrained;
  expect(typeof violatesNameConstraints(names, rules)).toBe('boolean');
  return { length, constrained, names };
}

describe('the certificate constraint reader on generated and damaged input', () => {
  it('never throws on damaged certificate bytes', () => {
    const seen = new Set<string>();
    const kind = (value: unknown) => (typeof value === 'object' ? 'read' : String(value));
    const settings = fuzz(1000);
    fc.assert(
      fc.property(anyCert, (cert) => {
        const { length, constrained, names } = readAll(cert);
        seen.add(`length ${typeof length === 'number' ? 'read' : String(length)}`);
        seen.add(`constraints ${kind(constrained)}`);
        if (names.dns.length + names.ip.length > 0) seen.add('names read');
      }),
      settings
    );
    // The damage must not all stop at the outer structure.
    if (settings.numRuns >= 1000) {
      expect([...seen].sort()).toEqual([
        'constraints read',
        'constraints undefined',
        'constraints unreadable',
        'length read',
        'length undefined',
        'length unreadable',
        'names read'
      ]);
    }
  });

  it('reads back the constraints it was given', () => {
    fc.assert(
      fc.property(constraints, ([permitted, excluded]) => {
        const subtrees = (list: Entry[]) => ({
          dns: dnsOf(list),
          ip: ipOf(list).map((b) => ({
            address: b.subarray(0, b.length / 2),
            mask: b.subarray(b.length / 2)
          }))
        });
        const cert = withParts(extension(NAME_CONSTRAINTS, constraintValue(permitted, excluded)));
        expect(nameConstraints(cert)).toEqual({
          permitted: subtrees(permitted),
          excluded: subtrees(excluded)
        });
      }),
      fuzz(300)
    );
  });

  it('reads back the names it was given', () => {
    fc.assert(
      fc.property(nameEntries, (list) => {
        expect(leafNames(withParts(sanExtension(list)))).toEqual({
          dns: dnsOf(list),
          ip: ipOf(list)
        });
      }),
      fuzz(300)
    );
  });

  it('never reads damage inside nameConstraints as no constraint', () => {
    // Half of the changes land in the first bytes: the value's own tag and length.
    const change = fc.record({
      at: fc.oneof(fc.nat(3), index),
      flip: fc.integer({ min: 1, max: 255 })
    });
    fc.assert(
      fc.property(
        constraints,
        fc.array(change, { minLength: 1, maxLength: 8 }),
        ([permitted, excluded], changes) => {
          const value = constraintValue(permitted, excluded);
          const raw = Buffer.from(
            withParts(basicExtension, extension(NAME_CONSTRAINTS, value)).raw
          );
          const start = raw.indexOf(value);
          expect(start).toBeGreaterThan(0);
          for (const { at, flip } of changes) {
            const i = start + (at % value.length);
            raw[i] = raw[i]! ^ flip;
          }
          expect(nameConstraints(asCert(raw))).not.toBeUndefined();
        }
      ),
      fuzz(500)
    );
  });

  it('reads a certificate cut short anywhere as unreadable', () => {
    // Only the outer certificate length is wrong here, so this reaches no inner check: the
    // cuts inside the extension, with correct outer lengths, are in the next tests.
    const dns = (count: number): Entry[] =>
      Array.from({ length: count }, (_, i) => ({ dns: `host-${i}.example.test` }));
    for (const count of [1, 4, 20]) {
      const { raw } = withParts(
        basicExtension,
        extension(NAME_CONSTRAINTS, constraintValue(dns(count), []))
      );
      expect(typeof nameConstraints(asCert(raw))).toBe('object');
      for (let end = 0; end < raw.length; end++) {
        expect(nameConstraints(asCert(raw.subarray(0, end))), `${end} bytes`).toBe('unreadable');
      }
    }
  });

  it('reads a cut inside the extension as unreadable unless it falls on a boundary', () => {
    const upTo = (parts: Buffer[]) => {
      const ends = new Set([0]);
      let total = 0;
      for (const part of parts) ends.add((total += part.length));
      return ends;
    };
    const read = (groups: Buffer[]) => nameConstraints(certWith(groups));
    fc.assert(
      fc.property(nonEmptyConstraints, ([permitted, excluded]) => {
        const groups = groupsOf(permitted, excluded);
        const whole = Buffer.concat(groups.map((g) => der(g.tag, ...g.subtrees)));
        // Cut between and inside the groups, under a value whose length is right.
        const groupEnds = upTo(groups.map((g) => der(g.tag, ...g.subtrees)));
        for (let k = 0; k <= whole.length; k++) {
          const result = nameConstraints(certWith([whole.subarray(0, k)]));
          expect(typeof result, `value cut at ${k}`).toBe(groupEnds.has(k) ? 'object' : 'string');
          if (typeof result === 'string') expect(result).toBe('unreadable');
        }
        // Cut inside one group's list of subtrees, under a group whose length is right.
        groups.forEach((group, which) => {
          const content = Buffer.concat(group.subtrees);
          const subtreeEnds = upTo(group.subtrees);
          for (let k = 0; k <= content.length; k++) {
            const cut = groups.map((g, i) =>
              i === which ? der(g.tag, content.subarray(0, k)) : der(g.tag, ...g.subtrees)
            );
            const result = read(cut);
            expect(typeof result, `group ${which} cut at ${k}`).toBe(
              subtreeEnds.has(k) ? 'object' : 'string'
            );
            if (typeof result === 'string') expect(result).toBe('unreadable');
          }
          // Cut inside one subtree's name, under a subtree whose length is right.
          group.names.forEach((name, at) => {
            for (let k = 0; k < name.length; k++) {
              const subtrees = group.subtrees.map((t, i) =>
                i === at ? der(0x30, name.subarray(0, k)) : t
              );
              const cut = groups.map((g, i) =>
                i === which ? der(g.tag, ...subtrees) : der(g.tag, ...g.subtrees)
              );
              expect(read(cut), `group ${which} subtree ${at} name cut at ${k}`).toBe('unreadable');
            }
          });
        });
      }),
      fuzz(60)
    );
  });

  it('reads a group with a tag that is not permitted or excluded as unreadable', () => {
    const tag = fc.integer({ min: 0, max: 255 }).filter((t) => t !== 0xa0 && t !== 0xa1);
    fc.assert(
      fc.property(
        constraints,
        tag,
        fc.uint8Array({ maxLength: 20 }),
        fc.nat(),
        ([permitted, excluded], odd, content, n) => {
          const groups = groupsOf(permitted, excluded).map((g) => der(g.tag, ...g.subtrees));
          groups.splice(n % (groups.length + 1), 0, der(odd, Buffer.from(content)));
          expect(nameConstraints(certWith(groups))).toBe('unreadable');
        }
      ),
      fuzz(200)
    );
  });

  it('reads a subtree with a minimum or maximum as unreadable', () => {
    const extra = fc.constantFrom(
      [der(0x80, Buffer.from([0]))],
      [der(0x81, Buffer.from([0]))],
      [der(0x80, Buffer.from([0])), der(0x81, Buffer.from([5]))]
    );
    fc.assert(
      fc.property(
        nonEmptyConstraints,
        extra,
        fc.nat(),
        fc.nat(),
        ([permitted, excluded], parts, which, at) => {
          const groups = groupsOf(permitted, excluded);
          const group = groups[which % groups.length]!;
          const names = [...group.names];
          const subtrees = names.map((name) => der(0x30, name));
          const victim = at % subtrees.length;
          subtrees[victim] = der(0x30, names[victim]!, ...parts);
          const all = groups.map((g) =>
            g === group ? der(g.tag, ...subtrees) : der(g.tag, ...g.subtrees)
          );
          expect(nameConstraints(certWith(all))).toBe('unreadable');
        }
      ),
      fuzz(200)
    );
  });

  it('reads an IP subtree whose length is not 8 or 32 as unreadable', () => {
    const length = fc.integer({ min: 0, max: 40 }).filter((n) => n !== 8 && n !== 32);
    fc.assert(
      fc.property(length, fc.constantFrom(0xa0, 0xa1), (n, tag) => {
        const bad = der(0x30, der(0x87, Buffer.alloc(n, 0xff)));
        expect(nameConstraints(certWith([der(tag, bad)]))).toBe('unreadable');
      }),
      fuzz(100)
    );
  });

  it('reads a length written as BER, not DER, as unreadable', () => {
    // Indefinite (0x80) and long forms of more than four length bytes. OpenSSL may take them.
    const form = (length: number, kind: string): Buffer =>
      kind === 'indefinite'
        ? Buffer.from([0x80])
        : Buffer.from([
            0x80 + Number(kind),
            ...Array(Number(kind) - 2).fill(0),
            length >> 8,
            length & 0xff
          ]);
    fc.assert(
      fc.property(
        constraints,
        fc.constantFrom('indefinite', '5', '6', '8'),
        fc.boolean(),
        fc.boolean(),
        ([permitted, excluded], kind, empty, last) => {
          const group = (tag: number, body: Buffer) =>
            Buffer.concat([Buffer.from([tag]), form(body.length, kind), body]);
          const body = empty
            ? Buffer.alloc(0)
            : der(0x30, der(0x82, Buffer.from('a.example.test')));
          const real = groupsOf(permitted, excluded).map((g) => der(g.tag, ...g.subtrees));
          const odd = group(0xa0, body);
          expect(nameConstraints(certWith(last ? [...real, odd] : [odd, ...real]))).toBe(
            'unreadable'
          );
        }
      ),
      fuzz(200)
    );
  });

  it('reads a constraint extension listed twice as unreadable', () => {
    fc.assert(
      fc.property(constraints, constraints, fc.boolean(), (first, second, apart) => {
        const one = extension(NAME_CONSTRAINTS, constraintValue(...first));
        const two = extension(NAME_CONSTRAINTS, constraintValue(...second));
        const cert = withParts(one, ...(apart ? [basicExtension] : []), two);
        expect(nameConstraints(cert)).toBe('unreadable');
      }),
      fuzz(100)
    );
  });

  it('violatesNameConstraints never throws, and unconstrained names pass', () => {
    const names: fc.Arbitrary<LeafNames> = fc.record(
      {
        dns: fc.array(
          fc.oneof(
            fc.string({ unit: 'binary' }),
            dnsName,
            dnsName.map((n) => `*.${n}`)
          )
        ),
        ip: fc.array(randomBytes),
        unreadable: fc.boolean()
      },
      { requiredKeys: ['dns', 'ip'] }
    );
    fc.assert(
      fc.property(names, constraintCert, (leaf, cert) => {
        expect(violatesNameConstraints(leaf, unconstrained)).toBe(false);
        const rules = nameConstraints(cert) as NameConstraints;
        expect(typeof violatesNameConstraints(leaf, rules)).toBe('boolean');
      }),
      fuzz(300)
    );
  });

  it('reads a large damaged certificate quickly', () => {
    const noise = createHash('shake256', { outputLength: 64 * 1024 })
      .update(String(fuzz(1).seed))
      .digest();
    // Noise stops at the first length, so also one the reader has to walk to its last byte:
    // thousands of tiny subtrees and names, the very last subtree broken.
    const tiny = (item: Buffer, count: number) => Array<Buffer>(count).fill(item);
    const subtree = der(0x30, der(0x82, Buffer.from('a')));
    const walked = withParts(
      extension(NAME_CONSTRAINTS, der(0x30, der(0xa0, ...tiny(subtree, 8000), der(0x30)))),
      extension(SAN, der(0x30, ...tiny(der(0x82, Buffer.from('a')), 7000)))
    );
    expect(walked.raw.length).toBeGreaterThan(60_000);
    for (const cert of [asCert(noise), walked]) {
      const started = performance.now();
      readAll(cert);
      expect(performance.now() - started).toBeLessThan(1000);
    }
    expect(nameConstraints(walked)).toBe('unreadable');
    expect(leafNames(walked).dns).toHaveLength(7000);
  });
});
