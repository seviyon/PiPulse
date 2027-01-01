import { isIP } from 'node:net';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildConstraints,
  canonicalName,
  checkSubnet,
  ConstraintError,
  contains,
  formatAddress,
  parseAddress,
  parseCidr,
  parseConstraints,
  PUBLIC_SUFFIXES,
  type Address,
  type Constraints
} from '../../src/ca/constraints.js';
import { fuzz } from '../fuzz.js';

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

/** Runs `parse`; returns its result, or undefined after checking the error is a ConstraintError. */
function attempt<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch (error) {
    expect(error).toBeInstanceOf(ConstraintError);
    return undefined;
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

// ---------------------------------------------------------------- generators

const space = fc.constantFrom('', '', ' ', '\t', '\n', ' ', ' ', '﻿');
const v4Text = fc
  .array(fc.integer({ min: 0, max: 255 }), { minLength: 4, maxLength: 4 })
  .map((parts) => parts.join('.'));
const bytes = (length: number) =>
  fc.array(fc.integer({ min: 0, max: 255 }), { minLength: length, maxLength: length });

/** Eight groups as numbers, biased toward zeros so "::" runs appear. */
const groups = fc.array(fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 0xffff })), {
  minLength: 8,
  maxLength: 8
});

/** One group spelled with random padding and case. */
const spell = (value: number, pad: number, upper: boolean): string => {
  const hex = value.toString(16).padStart(Math.max(pad, 1), '0');
  return upper ? hex.toUpperCase() : hex;
};

/** The groups written out in a form the parser must read: optional "::" over a zero run. */
const v6Form = fc
  .tuple(groups, fc.boolean(), fc.nat(), fc.nat(), fc.integer({ min: 1, max: 4 }), fc.boolean())
  .map(([values, compress, a, b, padTo, upper]) => {
    const text = (list: number[]) =>
      list.map((value) => spell(value, value === 0 ? 1 : padTo, upper)).join(':');
    if (compress) {
      const zeros = values.flatMap((value, i) => (value === 0 ? [i] : []));
      if (zeros.length > 0) {
        const start = zeros[a % zeros.length]!;
        let end = start;
        while (end < 8 && values[end] === 0) end++;
        const stop = start + 1 + (b % (end - start));
        return {
          values,
          text: `${text(values.slice(0, start))}::${text(values.slice(stop))}`
        };
      }
    }
    return { values, text: text(values) };
  });

const expectedBytes = (values: number[]) =>
  Uint8Array.from(values.flatMap((value) => [value >> 8, value & 0xff]));

/** Characters an address or subnet might be damaged with. */
const noise = fc.string({
  unit: fc.constantFrom(...'0123456789abcdefABCDEF.:/% -_x\n '),
  maxLength: 24
});
const damage = fc
  .tuple(
    fc.oneof(
      v4Text,
      v6Form.map((form) => form.text),
      noise
    ),
    fc.nat(),
    fc.string({ unit: fc.constantFrom(...'.:/%0f9 \u0000é٠'), maxLength: 4 })
  )
  .map(
    ([text, at, extra]) =>
      text.slice(0, at % (text.length + 1)) + extra + text.slice(at % (text.length + 1))
  );

const anyAddressText = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 60 }),
  fc.string({ maxLength: 60 }),
  noise,
  damage,
  v4Text,
  v6Form.map((form) => form.text)
);

// ---------------------------------------------------------------- addresses

describe('parseAddress on generated and damaged text', () => {
  it('throws nothing but ConstraintError', async () => {
    await fc.assert(
      fc.property(anyAddressText, (text) => {
        attempt(() => parseAddress(text));
      }),
      fuzz(1500)
    );
  });

  it('gives 4 or 16 bytes that match the family, and formats to the same address', async () => {
    let accepted = 0;
    await fc.assert(
      fc.property(anyAddressText, (text) => {
        const address = attempt(() => parseAddress(text));
        if (!address) return;
        accepted++;
        expect(address.bytes).toHaveLength(address.family === 4 ? 4 : 16);
        const formatted = formatAddress(address);
        expect(parseAddress(formatted)).toEqual(address);
        expect(formatAddress(parseAddress(formatted))).toBe(formatted);
        expect(isIP(formatted)).toBe(address.family);
      }),
      fuzz(1500)
    );
    reaches(accepted, 100, 1500);
  });

  it('reads dotted IPv4 exactly, with any outer whitespace and case', async () => {
    await fc.assert(
      fc.property(bytes(4), space, space, (octets, before, after) => {
        const address = parseAddress(`${before}${octets.join('.')}${after}`);
        expect(address.family).toBe(4);
        expect([...address.bytes]).toEqual(octets);
      }),
      fuzz(500)
    );
  });

  it('refuses an IPv4 octet with a leading zero or above 255', async () => {
    await fc.assert(
      fc.property(
        v4Text,
        fc.integer({ min: 0, max: 3 }),
        fc.oneof(
          fc.integer({ min: 0, max: 99 }).map((n) => `0${n}`),
          fc.integer({ min: 256, max: 999 }).map(String)
        ),
        (text, at, bad) => {
          const parts = text.split('.');
          parts[at] = bad;
          expect(() => parseAddress(parts.join('.'))).toThrow(ConstraintError);
        }
      ),
      fuzz(500)
    );
  });

  it('reads every spelling of an IPv6 address to the same 16 bytes', async () => {
    await fc.assert(
      fc.property(v6Form, space, space, ({ values, text }, before, after) => {
        const address = parseAddress(`${before}${text}${after}`);
        expect(address.family).toBe(6);
        expect(address.bytes).toEqual(expectedBytes(values));
        expect(isIP(text)).toBe(6);
      }),
      fuzz(1000)
    );
  });

  it('formats IPv6 as the longest zero run compressed, lower case, and reads it back', async () => {
    await fc.assert(
      fc.property(bytes(16), (list) => {
        const address: Address = { family: 6, bytes: Uint8Array.from(list) };
        const text = formatAddress(address);
        expect(text).toBe(text.toLowerCase());
        expect(sameBytes(parseAddress(text).bytes, address.bytes)).toBe(true);
        expect(text.split('::').length).toBeLessThanOrEqual(2);
      }),
      fuzz(500)
    );
  });

  it('agrees with net.isIP where it accepts: isIP reads what it reads, in the same family', async () => {
    await fc.assert(
      fc.property(anyAddressText, (text) => {
        const address = attempt(() => parseAddress(text));
        if (address) expect(isIP(text.trim().toLowerCase())).toBe(address.family);
      }),
      fuzz(1500)
    );
  });

  it('refuses what its docs say it refuses: zone ids and dotted IPv6 tails', async () => {
    await fc.assert(
      fc.property(v6Form, v4Text, fc.constantFrom('eth0', '1', 'lo'), ({ text }, v4, zone) => {
        expect(() => parseAddress(`${text}%${zone}`)).toThrow(ConstraintError);
        expect(() => parseAddress(`::ffff:${v4}`)).toThrow(ConstraintError);
        expect(() => parseAddress(`${text}:${v4}`)).toThrow(ConstraintError);
      }),
      fuzz(300)
    );
  });
});

// ---------------------------------------------------------------- subnets

const cidrOf = (family: 4 | 6, list: number[], prefix: number) => {
  const address: Address = { family, bytes: Uint8Array.from(list) };
  return { address, prefix, text: `${formatAddress(address)}/${prefix}` };
};

/** A random address with `prefix` network bits kept and the rest cleared (or set, for `host`). */
const withBits = (list: number[], prefix: number, host: boolean): number[] =>
  list.map((byte, i) => {
    const keep = Math.max(0, Math.min(8, prefix - i * 8));
    const mask = (0xff << (8 - keep)) & 0xff;
    return host ? (byte & mask) | (~mask & 0xff) : byte & mask;
  });

const subnetCase = fc.oneof(
  fc.record({ family: fc.constant<4>(4), list: bytes(4), prefix: fc.integer({ min: 0, max: 32 }) }),
  fc.record({
    family: fc.constant<6>(6),
    list: bytes(16),
    prefix: fc.integer({ min: 0, max: 128 })
  })
);

const anySubnetText = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 60 }),
  fc.string({ maxLength: 60 }),
  noise,
  damage,
  fc
    .tuple(
      fc.oneof(
        v4Text,
        v6Form.map((form) => form.text)
      ),
      fc.oneof(fc.nat(200).map(String), noise)
    )
    .map(([address, prefix]) => `${address}/${prefix}`),
  subnetCase.map(
    ({ family, list, prefix }) => cidrOf(family, withBits(list, prefix, false), prefix).text
  ),
  subnetCase.map(
    ({ family, list, prefix }) => cidrOf(family, withBits(list, prefix, true), prefix).text
  )
);

describe('parseCidr and checkSubnet on generated and damaged text', () => {
  it('throw nothing but ConstraintError', async () => {
    await fc.assert(
      fc.property(anySubnetText, (text) => {
        attempt(() => parseCidr(text));
        attempt(() => checkSubnet(text));
      }),
      fuzz(1500)
    );
  });

  it('read a network address back exactly and round-trip through their own text', async () => {
    await fc.assert(
      fc.property(subnetCase, space, space, ({ family, list, prefix }, before, after) => {
        const network = withBits(list, prefix, false);
        const expected = cidrOf(family, network, prefix);
        const cidr = parseCidr(`${before}${expected.text}${after}`);
        expect(cidr.prefix).toBe(prefix);
        expect(cidr.address).toEqual(expected.address);
        expect(cidr.text).toBe(expected.text);
        expect(parseCidr(cidr.text)).toEqual(cidr);
      }),
      fuzz(1000)
    );
  });

  it('refuse host bits and name the network to use; a /0 with any bit set is such a case', async () => {
    let refused = 0;
    await fc.assert(
      fc.property(subnetCase, ({ family, list, prefix }) => {
        const dirty = withBits(list, prefix, true);
        const clean = withBits(list, prefix, false);
        if (sameBytes(Uint8Array.from(dirty), Uint8Array.from(clean))) return; // /32 or /128
        refused++;
        const text = cidrOf(family, dirty, prefix).text;
        expect(() => parseCidr(text)).toThrow(/host bits set/);
        expect(() => parseCidr(text)).toThrow(`use ${cidrOf(family, clean, prefix).text}`);
        expect(() => checkSubnet(text)).toThrow(ConstraintError);
      }),
      fuzz(1000)
    );
    reaches(refused, 300, 1000);
  });

  it('refuse a prefix longer than the family allows, and a missing, signed or extra part', async () => {
    await fc.assert(
      fc.property(v4Text, v6Form, fc.integer({ min: 129, max: 999 }), (v4, v6, long) => {
        expect(() => parseCidr(`${v4}/${33 + (long % 90)}`)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v6.text}/${long}`)).toThrow(ConstraintError);
        expect(() => parseCidr(v4)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v4}/24/1`)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v4}/+8`)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v4}/-8`)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v4}/`)).toThrow(ConstraintError);
        expect(() => parseCidr(`${v4}/1e1`)).toThrow(ConstraintError);
      }),
      fuzz(300)
    );
  });

  it('refuses a prefix that is not 1 to 3 plain digits, even on a network address', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('+8', '-0', '1e1', '0x8', '8.0', ' 8', '', '1234', '٨'),
        fc.constantFrom('0.0.0.0', '::'),
        (prefix, address) => {
          // a prefix of 8 with a zero address has no host bits: only the prefix text can refuse it
          expect(() => parseCidr(`${address}/${prefix}`)).toThrow(ConstraintError);
        }
      ),
      fuzz(50)
    );
    expect(parseCidr('0.0.0.0/008').text).toBe('0.0.0.0/8');
  });

  it('writes a single zero group as 0 and only a run of two or more as "::"', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 7 }),
        fc.integer({ min: 1, max: 0xffff }),
        (at, value) => {
          const list = Array<number>(8).fill(value);
          list[at] = 0;
          const text = formatAddress({ family: 6, bytes: expectedBytes(list) });
          expect(text).not.toContain('::');
          expect(text.split(':')).toHaveLength(8);
        }
      ),
      fuzz(100)
    );
  });

  it('checkSubnet refuses anything broader than /16 (IPv4) or /48 (IPv6), /0 included', async () => {
    let reached = 0;
    await fc.assert(
      fc.property(subnetCase, ({ family, list, prefix }) => {
        const min = family === 4 ? 16 : 48;
        const text = cidrOf(family, withBits(list, prefix, false), prefix).text;
        const result = attempt(() => checkSubnet(text));
        if (prefix < min) {
          reached++;
          expect(result).toBeUndefined();
          expect(() => checkSubnet(text)).toThrow(/broader than/);
        }
        if (result) {
          expect(result.prefix).toBeGreaterThanOrEqual(min);
          expect(result.text).toBe(text);
        }
      }),
      fuzz(1500)
    );
    reaches(reached, 100, 1500);
    expect(() => checkSubnet('10.0.0.0/0')).toThrow(ConstraintError);
    for (const text of ['0.0.0.0/0', '::/0']) {
      expect(() => checkSubnet(text)).toThrow(/broader than/);
    }
  });

  it('checkSubnet accepts ordinary LAN subnets, and what it accepts contains its own network address', async () => {
    let accepted = 0;
    await fc.assert(
      fc.property(
        fc.integer({ min: 16, max: 32 }),
        bytes(2),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        (prefix, [a, b], c, d) => {
          const list = withBits([10 + (a % 2) * 162, b, c, d], prefix, false);
          const text = cidrOf(4, list, prefix).text;
          const cidr = checkSubnet(text);
          accepted++;
          expect(cidr.text).toBe(text);
          expect(contains(cidr, cidr.address)).toBe(true);
          // host bits all set is the last address in the range, still inside it
          expect(
            contains(cidr, { family: 4, bytes: Uint8Array.from(withBits(list, prefix, true)) })
          ).toBe(true);
          expect(contains(cidr, parseAddress('::1'))).toBe(false);
        }
      ),
      fuzz(500)
    );
    reaches(accepted, 0, 500);
  });

  it('what checkSubnet accepts never touches loopback, link-local, multicast or mapped space', async () => {
    await fc.assert(
      fc.property(anySubnetText, (text) => {
        const cidr = attempt(() => checkSubnet(text));
        if (!cidr) return;
        for (const bad of ['127.0.0.1', '169.254.1.1', '224.0.0.1', '255.255.255.255', '0.0.0.0']) {
          expect(contains(cidr, parseAddress(bad))).toBe(false);
        }
        for (const bad of ['::1', '::', 'fe80::1', 'ff02::1', '::ffff:0:1', '64:ff9b::1']) {
          expect(contains(cidr, parseAddress(bad))).toBe(false);
        }
      }),
      fuzz(1500)
    );
  });
});

// ---------------------------------------------------------------- names

const label = fc
  .tuple(
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'),
    fc.string({ unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), maxLength: 10 }),
    fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789')
  )
  .map(([first, middle, last]) => first + middle + last);
const dotted = fc.array(label, { minLength: 2, maxLength: 4 }).map((parts) => parts.join('.'));
const anyName = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 80 }),
  fc.string({ maxLength: 40 }),
  label,
  dotted,
  dotted.map((name) => name.toUpperCase() + '.'),
  fc.constantFrom(
    'co.uk',
    'github.io',
    'arpa',
    'in-addr.arpa',
    'localhost',
    'io',
    'CO.UK.',
    'xn--',
    'bücher.de'
  ),
  fc.string({ unit: fc.constantFrom('a', 'b', '.', '-', '_', ' ', '\n', 'ü', '1'), maxLength: 30 })
);

describe('canonicalName on generated and damaged text', () => {
  it('throws nothing but ConstraintError; what it returns is a lower-case ASCII name that is stable', async () => {
    let accepted = 0;
    await fc.assert(
      fc.property(anyName, (raw) => {
        const name = attempt(() => canonicalName(raw));
        if (name === undefined) return;
        accepted++;
        expect(name).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
        expect(name.length).toBeLessThanOrEqual(253);
        expect(name.split('.').every((part) => part.length >= 1 && part.length <= 63)).toBe(true);
        expect(isIP(name)).toBe(0);
        expect(canonicalName(name)).toBe(name);
      }),
      fuzz(1500)
    );
    reaches(accepted, 100, 1500);
  });
});

// ---------------------------------------------------------------- constraints

const anyNames = fc.array(anyName, { maxLength: 4 });
const hostnames = fc.oneof(label, dotted, anyName);
const subnetsIn = fc.array(
  fc.oneof(anySubnetText, fc.constantFrom('192.168.1.0/24', '10.0.0.0/16')),
  {
    maxLength: 3
  }
);

describe('buildConstraints on generated and damaged operator text', () => {
  it('throws nothing but ConstraintError', async () => {
    await fc.assert(
      fc.property(
        hostnames,
        anyNames,
        subnetsIn,
        fc.boolean(),
        (hostname, names, subnets, exclude) => {
          attempt(() =>
            buildConstraints({ hostname, names, subnets }, { excludeBelowSingleLabel: exclude })
          );
        }
      ),
      fuzz(1500)
    );
  });

  it('never lets a public suffix or a stray single-label name through, and parseConstraints reads the result back', async () => {
    let accepted = 0;
    let withSingleLabelRefusals = 0;
    await fc.assert(
      fc.property(
        hostnames,
        anyNames,
        fc.array(fc.constantFrom('192.168.1.0/24', '10.1.2.0/24', 'fd00::/64'), { maxLength: 2 }),
        (hostname, names, subnets) => {
          const result = attempt(() => buildConstraints({ hostname, names, subnets }));
          if (!result) return;
          accepted++;
          const { constraints } = result;
          const host = canonicalName(hostname);
          const lead = [...new Set([host, `${host}.local`, 'localhost'])];
          expect(constraints.dns.slice(0, lead.length)).toEqual(lead);
          expect(new Set(constraints.dns).size).toBe(constraints.dns.length);
          for (const name of constraints.dns) {
            expect(PUBLIC_SUFFIXES.has(name)).toBe(false);
            if (!name.includes('.')) expect([host, 'localhost']).toContain(name);
          }
          expect(constraints.excludedDns).toEqual(
            constraints.dns.filter((name) => !name.includes('.')).map((name) => `.${name}`)
          );
          expect(parseConstraints(constraints)).toEqual(constraints);
          expect(parseConstraints(JSON.parse(JSON.stringify(constraints)))).toEqual(constraints);
        }
      ),
      fuzz(1500)
    );
    reaches(accepted, 50, 1500);
    // companion: the refusal side is reached, on the exact things the code says it refuses
    await fc.assert(
      fc.property(
        fc.constantFrom(...PUBLIC_SUFFIXES),
        fc.boolean(),
        label,
        (suffix, asHost, other) => {
          withSingleLabelRefusals++;
          const input = asHost
            ? { hostname: suffix.toUpperCase() + '.', names: [], subnets: [] }
            : { hostname: other, names: [suffix], subnets: [] };
          expect(() => buildConstraints(input)).toThrow(/public suffix/);
        }
      ),
      fuzz(300)
    );
    await fc.assert(
      fc.property(label, label, (host, other) => {
        fc.pre(other !== host && other !== 'localhost');
        expect(() => buildConstraints({ hostname: host, names: [other], subnets: [] })).toThrow(
          ConstraintError
        );
        // host and localhost, any case, stay allowed
        const result = buildConstraints({
          hostname: host,
          names: [host.toUpperCase(), 'LocalHost'],
          subnets: []
        });
        expect(result.constraints.dns).toEqual([host, `${host}.local`, 'localhost']);
      }),
      fuzz(300)
    );
    reaches(withSingleLabelRefusals, 0, 300);
  });

  it('reports an address in the name list as a warning, never as a name', async () => {
    await fc.assert(
      fc.property(label, v4Text, v6Form, (host, v4, v6) => {
        const result = buildConstraints({ hostname: host, names: [v4, v6.text], subnets: [] });
        expect(result.warnings).toHaveLength(2);
        expect(result.constraints.dns).toEqual([host, `${host}.local`, 'localhost']);
      }),
      fuzz(300)
    );
  });
});

const jsonValue: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.string({ maxLength: 20 }),
  fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 })
);
const goodConstraints = fc
  .tuple(label, fc.array(dotted, { maxLength: 2 }), fc.boolean())
  .map(([host, extra, exclude]) => {
    const result = attempt(() =>
      buildConstraints(
        { hostname: host, names: extra, subnets: ['192.168.7.0/24'] },
        { excludeBelowSingleLabel: exclude }
      )
    );
    return result?.constraints;
  });

describe('parseConstraints on generated and damaged values', () => {
  it('throws nothing but ConstraintError on any JSON-like value', async () => {
    const record = fc.record(
      { dns: jsonValue, excludedDns: jsonValue, subnets: jsonValue, extra: jsonValue },
      { requiredKeys: [] }
    );
    await fc.assert(
      fc.property(fc.oneof(jsonValue, record, fc.object({ maxDepth: 2 })), (value) => {
        attempt(() => parseConstraints(value));
      }),
      fuzz(1500)
    );
  });

  it('accepts what buildConstraints makes, and refuses a damaged copy of it or returns something canonical', async () => {
    let damagedRefused = 0;
    await fc.assert(
      fc.property(
        goodConstraints,
        fc.constantFrom('dns', 'excludedDns', 'subnets'),
        fc.nat(),
        fc.oneof(anyName, anySubnetText),
        fc.constantFrom('replace', 'append', 'drop'),
        (good, field, n, junk, how) => {
          fc.pre(good !== undefined);
          const base = good as Constraints;
          expect(parseConstraints(base)).toEqual(base);
          const list = [...base[field as keyof Constraints]];
          if (how === 'append') list.push(junk);
          else if (list.length > 0) {
            if (how === 'replace') list[n % list.length] = junk;
            else list.splice(n % list.length, 1);
          }
          const result = attempt(() => parseConstraints({ ...base, [field]: list }));
          if (!result) {
            damagedRefused++;
            return;
          }
          // accepted: every name canonical, exclusions dotted, subnets canonical, some DNS name
          expect(result.dns.length).toBeGreaterThan(0);
          for (const name of result.dns) expect(canonicalName(name)).toBe(name);
          for (const name of result.excludedDns) {
            expect(name.startsWith('.')).toBe(true);
            expect(canonicalName(name.slice(1))).toBe(name.slice(1));
          }
          for (const subnet of result.subnets) expect(checkSubnet(subnet).text).toBe(subnet);
        }
      ),
      fuzz(1500)
    );
    reaches(damagedRefused, 100, 1500);
  });
});
