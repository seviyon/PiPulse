# OpenSSL 4 support for certificate issuance

Date: 2026-12-06. Size: small change. Release: `release:patch`.

## Intent

PiPulse issues its own CA and certificates through the host's `openssl`. It refuses any version
other than 1.1.1 and 3.x. OpenSSL 4 is arriving (Fedora rawhide ships 4.0.3, Homebrew 4.1.1),
and a development machine with only 4 cannot run 25 of the TLS test files. The operator asked
for 4.x to be accepted rather than reinstalling 3.

## Evidence so far

With the version check widened (in `packages/tls/src/ca/issue.ts` and the test helper), the whole
`packages/tls` suite passes on macOS OpenSSL 4.1.1: 1358 of 1359 tests; the one failure hardcodes
"1.1.1 or 3.x". No issuance command needed changing. The finished change was run on Linux too
(Fedora rawhide, OpenSSL 4.0.3, Node 22.23.4). Final totals: macOS OpenSSL 4.1.1, 1338 passed and 8
skipped; Fedora OpenSSL 4.0.3, 1331 passed and 15 skipped.

## Review

The issued CA and leaf were compared on OpenSSL 3.0.22 and 4.0.3: extensions, serial, dates and verify
results were identical.

## Goals

- `parseOpensslVersion` accepts `4.x.y`, still refuses LibreSSL and anything else (including 5.x:
  accepting a version means someone has verified it).
- The error message names the supported versions: "OpenSSL 1.1.1, 3.x or 4.x".
- The test helper (`packages/tls/test/openssl.ts`) accepts 4.x and also looks for Homebrew's
  `openssl@4`.
- A CI job runs the `packages/tls` tests on Linux OpenSSL 4 (container `fedora:rawhide`, which
  ships 4.0.3), so a later OpenSSL 4 change cannot break issuance unseen.
- Docs that name the supported versions say 4.x too.

## Non-goals

- No change to issuance arguments, key types or certificate contents.
- OpenSSL 4 is not made the default anywhere (the Debian package keeps depending on plain
  `openssl`).
- The new CI job is not added to the required checks of `main`.

## Approach (chosen by the operator, option 2 of three)

A separate small PR. The alternative, a test-only environment switch, cannot work because the
tests run the production version check.

## Tasks

1. Version check and message in `issue.ts`; tests in `issue.test.ts` and `issue.mutation.test.ts`
   (accept 4.0.3 and 4.1.1 strings, refuse 5.0.0, `OpenSSL 14.0.0` and LibreSSL; update the
   hardcoded version regex test).
2. Test helper accepts 4.x and finds Homebrew's `openssl@4`.
3. CI job `tls-openssl4`: `fedora:rawhide` container, install `nodejs`, `npm`, `openssl` through
   dnf, `npm ci --ignore-scripts`, build `packages/tls`, run its tests. Verify it by running the
   same steps locally in Docker. If rawhide's Node is not 22 or newer, say so and use a pinned
   Node download instead.
4. Docs: wherever the supported OpenSSL versions are named (`docs/`, README, `CLAUDE.md`
   conventions line), add 4.x.
5. Mutation run on the changed lines of `issue.ts` (`npm run mutate`, on a copy of the
   repository); a fresh-context review before merge.

## Left to the builder

Exact job layout and the dnf package names, within the limits above.
