import { isIP } from 'node:net';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { readCookie, SESSION_COOKIE } from '../src/auth.js';
import { hostOf, isAllowedHost } from '../src/host.js';
import { fuzz } from './fuzz.js';

const port = fc.string({ unit: fc.constantFrom(...'0123456789'), minLength: 1, maxLength: 5 });
const zone = fc
  .string({ unit: fc.constantFrom(...'eth0wlan.-:% \t\n\u0000\u007f]['), maxLength: 8 })
  .map((id) => `%${id}`);
const piece = fc.oneof(
  fc.domain(),
  fc.ipV4(),
  fc.ipV6(),
  fc.ipV6().map((address) => `[${address}]`),
  port.map((digits) => `:${digits}`),
  zone,
  fc.constantFrom(
    'localhost',
    '[',
    ']',
    '.',
    '-',
    '_',
    ':',
    ',',
    ' ',
    '@',
    '/',
    '\t',
    '\r\n',
    '\u212a'
  )
);
/** Mostly a plausible host with something around it; sometimes pieces in any order. */
const header = fc.oneof(
  fc.string({ unit: 'binary' }),
  fc.array(piece, { maxLength: 6 }).map((pieces) => pieces.join('')),
  fc
    .tuple(
      fc.oneof(
        fc.domain(),
        fc.ipV4(),
        fc.ipV6().map((address) => `[${address}]`),
        fc.tuple(fc.ipV6(), zone).map(([address, id]) => `[${address}${id}]`)
      ),
      fc.option(piece, { nil: '' }),
      fc.option(piece, { nil: '' }),
      fc.boolean()
    )
    .map(([host, before, after, upper]) => before + (upper ? host.toUpperCase() : host) + after)
);

/** One dot-separated part of a host name. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const FORBIDDEN = /[\s\u0000-\u001f\u007f/@]/; // eslint-disable-line no-control-regex

/** The same text in any mix of upper and lower case. */
const anyCase = (text: string) =>
  fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((upper) => [...text].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(''));
const optionalPort = fc.option(
  port.map((digits) => `:${digits}`),
  { nil: '' }
);
/** A host name or IPv4 address as a browser or a person might write it in a Host header. */
const written = (host: string) =>
  fc
    .tuple(anyCase(host), fc.constantFrom('', '.'), optionalPort)
    .map(([text, dot, digits]) => text + dot + digits);

const name = fc.domain().filter((domain) => domain !== 'localhost');
/** A name and a list without it, including its closest relations. */
const unlisted = fc.tuple(name, fc.array(name, { maxLength: 4 })).map(([domain, others]) => ({
  domain,
  allowed: [
    ...others,
    `www.${domain}`,
    `${domain}x`,
    `x${domain}`,
    domain.slice(domain.indexOf('.') + 1),
    domain.slice(0, -1)
  ].filter((other) => other !== domain)
}));

describe('Host headers, generated and damaged', () => {
  it('hostOf never throws, and what it accepts is a lower-case address or name', async () => {
    const seen = new Set<string>();
    const settings = fuzz(2000);
    await fc.assert(
      fc.property(header, (text) => {
        const host = hostOf(text);
        if (host === undefined) {
          seen.add('refused');
          return;
        }
        expect(host).toBe(host.toLowerCase());
        expect(host).not.toMatch(FORBIDDEN);
        const family = isIP(host);
        if (family === 0) expect(host.split('.').every((label) => LABEL.test(label))).toBe(true);
        seen.add(family === 0 ? 'name' : `IPv${family}`);
      }),
      settings
    );
    // Every way out must be reached, or the generator is only exercising the refusals.
    if (settings.numRuns >= 2000) {
      expect([...seen].sort()).toEqual(['IPv4', 'IPv6', 'name', 'refused']);
    }
  });

  it('accepts only the host, its dot or its brackets, and an optional port', async () => {
    // A host name or IPv4 address is written plain or with one trailing dot, IPv6 only in
    // brackets, and any of them may be followed by :1 to :99999. A zone id stays part of the
    // host, so the oracle works from the host hostOf returns and never re-reads it.
    const seen = new Set<string>();
    const wrapped = fc
      .tuple(
        fc.oneof(
          fc.domain(),
          fc.ipV4(),
          fc.ipV6(),
          fc.tuple(fc.ipV6(), zone).map(([address, id]) => address + id)
        ),
        fc.constantFrom('', '.', ' '),
        fc.boolean(),
        fc.constantFrom('', '', ':', ':x', ':123456', ':-1', ': 80', ':80:81', ':0x50', '/', ' x'),
        optionalPort,
        fc.constantFrom('', ' ', '\t')
      )
      .map(
        ([host, dot, brackets, junk, digits, blank]) =>
          blank + (brackets ? `[${host}]` : host + dot) + (junk || digits) + blank
      );
    const settings = fuzz(2000);
    await fc.assert(
      fc.property(fc.oneof(wrapped, header), (text) => {
        const host = hostOf(text);
        if (host === undefined) return;
        const written = text.trim().toLowerCase();
        // hostOf takes one trailing dot off after the brackets, so a zone id that ended in a dot
        // (`[::1%e.]`) comes back without it.
        const forms =
          isIP(host) === 6
            ? [`[${host}]`, ...(host.includes('%') ? [`[${host}.]`] : [])]
            : [host, `${host}.`];
        const matched = forms.find(
          (form) => written.startsWith(form) && /^(?::\d{1,5})?$/.test(written.slice(form.length))
        );
        expect(matched, `${JSON.stringify(text)} read as ${host}`).toBeDefined();
        seen.add(matched!.startsWith('[') ? 'bracketed' : 'plain');
      }),
      settings
    );
    if (settings.numRuns >= 2000) expect([...seen].sort()).toEqual(['bracketed', 'plain']);
  });

  it('never allows a name that is not listed', async () => {
    await fc.assert(
      fc.property(
        unlisted.chain(({ domain, allowed }) => written(domain).map((text) => ({ allowed, text }))),
        ({ allowed, text }) => {
          expect(isAllowedHost(text, allowed)).toBe(false);
        }
      ),
      fuzz(1000)
    );
  });

  it('allows a listed name however it is written', async () => {
    await fc.assert(
      fc.property(
        fc
          .tuple(name, fc.array(name, { maxLength: 4 }), fc.nat(4))
          .chain(([domain, others, at]) => {
            const allowed = [...others.slice(0, at), domain, ...others.slice(at)];
            return written(domain).map((text) => ({ allowed, text }));
          }),
        ({ allowed, text }) => {
          expect(isAllowedHost(text, allowed)).toBe(true);
        }
      ),
      fuzz(1000)
    );
  });

  it('always allows an address and localhost', async () => {
    const host = fc.oneof(
      fc.ipV4().chain(written),
      written('localhost'),
      // IPv6 is bracketed in a Host header, and a trailing dot has no place after the bracket.
      fc
        .tuple(fc.ipV6().chain(anyCase), optionalPort)
        .map(([address, digits]) => `[${address}]${digits}`)
    );
    await fc.assert(
      fc.property(host, fc.array(name, { maxLength: 3 }), (text, allowed) => {
        expect(isAllowedHost(text, allowed)).toBe(true);
      }),
      fuzz(1000)
    );
  });

  it('refuses an IPv6 zone id with whitespace or control characters', async () => {
    const bad = fc.constantFrom(
      ' ',
      '\t',
      '\n',
      '\r',
      '\u000b',
      '\u0000',
      '\u001b',
      '\u007f',
      '\u00a0'
    );
    const around = fc.string({
      unit: fc.oneof(
        fc.constantFrom(...'eth0.-:%]'),
        bad,
        fc.string({ unit: 'binary', minLength: 1, maxLength: 1 })
      ),
      maxLength: 8
    });
    const junk = fc.oneof(
      around,
      fc.tuple(around, bad, around).map((parts) => parts.join(''))
    );
    await fc.assert(
      fc.property(junk, optionalPort, (id, digits) => {
        const host = hostOf(`[fe80::1%${id}]${digits}`);
        if (host !== undefined) expect(host).not.toMatch(FORBIDDEN);
      }),
      fuzz(2000)
    );
  });
});

const cookieText = fc.string({ unit: 'binary', maxLength: 20 }).map((s) => s.replaceAll(';', ''));
/** Names that are not the session's, several of them nearly so. */
const otherName = fc
  .oneof(
    cookieText.map((s) => s.replaceAll('=', '')),
    fc.constantFrom(
      '',
      'theme',
      `x${SESSION_COOKIE}`,
      `${SESSION_COOKIE}2`,
      `__Host-${SESSION_COOKIE}`,
      SESSION_COOKIE.toUpperCase(),
      SESSION_COOKIE.slice(0, -1)
    )
  )
  .filter((n) => n.trim() !== SESSION_COOKIE);
const space = fc.constantFrom('', ' ', '  ', '\t');
const otherCookie = fc
  .tuple(
    space,
    otherName,
    fc.oneof(cookieText, fc.constant(`${SESSION_COOKIE}=forged`)),
    fc.boolean()
  )
  .map(([blank, n, value, bare]) => (bare ? blank + n : `${blank}${n}=${value}`));
const others = fc.array(otherCookie, { maxLength: 6 });

describe('Cookie headers, generated', () => {
  it('readCookie never throws on any header or name', async () => {
    const anyHeader = fc.oneof(
      fc.string({ unit: 'binary' }),
      others.map((parts) => parts.join(';'))
    );
    await fc.assert(
      fc.property(anyHeader, fc.string({ unit: 'binary', maxLength: 20 }), (text, wanted) => {
        const value = readCookie(text, wanted);
        if (value !== undefined) expect(text).toContain(value);
      }),
      fuzz(1000)
    );
  });

  it('readCookie returns nothing when only other cookies are sent', async () => {
    await fc.assert(
      fc.property(others, (parts) => {
        expect(readCookie(parts.join(';'), SESSION_COOKIE)).toBeUndefined();
      }),
      fuzz(1000)
    );
  });

  it('readCookie returns the first cookie of that name, trimmed', async () => {
    await fc.assert(
      fc.property(
        others,
        others,
        cookieText,
        fc.option(cookieText, { nil: undefined }),
        space,
        space,
        (before, after, value, second, left, right) => {
          const later = second === undefined ? [] : [`${SESSION_COOKIE}=${second}`];
          const mine = `${left}${SESSION_COOKIE}${right}=${value}`;
          const text = [...before, mine, ...after, ...later].join(';');
          expect(readCookie(text, SESSION_COOKIE)).toBe(value.trim());
        }
      ),
      fuzz(1000)
    );
  });
});
