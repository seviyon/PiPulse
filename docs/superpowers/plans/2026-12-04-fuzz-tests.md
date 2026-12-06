# Fuzz Tests for the Hand-Written Parsers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Property tests, run by `npm test`, for PiPulse's high- and medium-risk hand-written parsers.

**Architecture:** `fast-check` as a root dev dependency; `*.fuzz.test.ts` files beside each package's tests; a few lines of helper per package that fix the seed and run count unless the environment overrides them.

**Tech Stack:** TypeScript, Vitest 5, fast-check 4.11.

**Spec:** `docs/superpowers/specs/2026-12-04-fuzz-tests-design.md`

## Global Constraints

- Normal runs use a fixed seed and run count; `PIPULSE_FUZZ_RUNS` and `PIPULSE_FUZZ_SEED` override both.
- `npm test` grows by a few seconds at most.
- Nothing shipped changes in the test PRs; no release label. A fix that changes shipped behaviour goes in its own PR with `release:patch`.
- No parser rewrites. A bug found: shrunk input becomes an ordinary test; a finding with security weight is reported to the operator before anything about it is published.
- `fast-check` goes in the root `package.json` `devDependencies` only (`^4.11.0`).
- Helpers stay inside each package (`npm run mutate` copies one package).
- Before each PR: `npm test`, `npm run lint`, `npm run format`.

## Spec corrections needed

1. `parseMeta` and `parseStoredConstraints` also throw `ConstraintError` (from `parseConstraints`). The property is "only `TlsConfigError` or `ConstraintError`".
2. Found while planning (probed on the built code): `pathLength` returns `undefined` ("no limit") when the INTEGER's tag is damaged, which the module's comment says must read as `'unreadable'`. Fixed in Task 4, its own PR.

## Review Focus

- A large input with thousands of near-matches (many `BEGIN` lines, many unclosed quotes) takes quadratic time → each case under 1 s (Tasks 1, 5).
- A `Host` header with an IPv6 zone id carrying odd characters → refused, or accepted without whitespace or control characters (Task 3).
- A certificate with a constraint extension listed twice → `'unreadable'` (Task 2).
- A state file with a `__proto__` or `constructor` key → refused, prototype untouched (Task 5).
- A PEM file starting with a byte-order mark or using bare CR → same blocks as the clean file, or `PemError` (Task 1).

## File Structure

| File                                                      | Holds                                                  |
| --------------------------------------------------------- | ------------------------------------------------------ |
| `packages/tls/test/fuzz.ts`, `packages/api/test/fuzz.ts`  | `fuzz(runs)` parameters                                |
| `packages/tls/test/common/pem.fuzz.test.ts`               | PEM properties                                         |
| `packages/tls/test/inspect/x509-constraints.fuzz.test.ts` | DER reader properties, DER encoder for tests           |
| `packages/api/test/headers.fuzz.test.ts`                  | `hostOf`, `isAllowedHost`, `readCookie`                |
| `packages/tls/test/ca/state-files.fuzz.test.ts`           | state, meta, constraints, renew status, runtime status |
| `packages/tls/test/common/envfile.fuzz.test.ts`           | `parseEnvFile`                                         |
| `docs/development.md`                                     | how to run a long fuzz pass                            |

Branches: Tasks 1–3 on `fuzz-tests` (PR 1, includes the spec and this plan). Task 4 on `path-length-unreadable` from updated `main` (PR 2). Task 5 on `fuzz-tests-state-files` (PR 3).

## When a property fails

For Tasks 1–3 and 5 the code under test already exists, so a new property is expected to pass. To see that it can fail, break the line it guards, run, revert. If it fails on unbroken code: first check the property against the parser's documented behaviour; if the parser is wrong, stop and report the shrunk input and seed to the operator.

---

### Task 1: Setup and PEM

**Files:**

- Modify: `package.json`, `package-lock.json`
- Create: `packages/tls/test/fuzz.ts`, `packages/tls/test/common/pem.fuzz.test.ts`

**Interfaces:**

- Consumes: `parsePemBlocks(text, what, { skipText? }): PemBlock[]`, `parseBundle`, `parseKeyFile`, `parseCertificateFile`, `PemError`, `MAX_PEM_BLOCKS` from `src/common/pem.js`; `fixture(name)` from `../helpers.js`.
- Produces: `fuzz(runs: number): { seed: number; numRuns: number }`.

- [ ] **Step 1:** `git switch -c fuzz-tests`, then `npm install --save-dev fast-check@^4.11.0`. Expected: only root `package.json` and the lockfile change.
- [ ] **Step 2:** Create the helper (Task 3 copies it to `packages/api/test/fuzz.ts`):

```ts
/** fast-check settings: the same inputs every run unless the environment asks for others. */
export const fuzz = (runs: number): { seed: number; numRuns: number } => ({
  seed: Number(process.env['PIPULSE_FUZZ_SEED'] || 20261204),
  numRuns: Number(process.env['PIPULSE_FUZZ_RUNS'] || runs)
});
```

- [ ] **Step 3:** Write `pem.fuzz.test.ts`. Inputs: `fc.string({ unit: 'binary' })`; and "damaged files": fragments joined at random from `-----BEGIN X-----`, `-----END X-----` (labels from `CERTIFICATE`, `PRIVATE KEY`, `EC PARAMETERS`, `ENCRYPTED PRIVATE KEY`), base64 lines, junk text, `\n`, `\r\n`, `\r`, spaces, and the fixtures `root-ca.crt` and `leaf.key`. Each of the four parse functions runs on both. Tests:
  - `throws nothing but PemError`: `try { parse(text) } catch (e) { expect(e).toBeInstanceOf(PemError) }`
  - `never quotes a block body`: every generated body line contains `Zm9vU0VDUkVU`; any thrown message does not contain it
  - `returns at most 8 blocks, and each parses again to itself`: `expect(blocks.length).toBeLessThanOrEqual(8)`; `expect(parsePemBlocks(b.pem, 'x')).toEqual([b])`
  - `refuses more than 64 KiB`: any text of byte length > 65536 throws `PemError`
  - `reads a file with a byte-order mark or bare CR line ends as the clean file`: for `root-ca.crt`, `'﻿' + text` and `text.replaceAll('\n', '\r')` give equal blocks or throw `PemError`
  - `stays fast on long awkward input`: for ~60 KiB of repeated `-----BEGIN A-----\n`, of spaces followed by `x`, and of `-----BEGIN ` without newlines, with and without `skipText`, each call takes `< 1000` ms
- [ ] **Step 4:** `cd packages/tls && npx vitest run test/common/pem.fuzz.test.ts`. Expected: PASS. Then change `blocks.length > MAX_PEM_BLOCKS` to `> 100`, see the block-limit property fail with a seed and shrunk input, revert.
- [ ] **Step 5:** Commit spec, plan, dependency, helper and test: `test: property tests for the PEM parser`.

### Task 2: DER reader

**Files:**

- Create: `packages/tls/test/inspect/x509-constraints.fuzz.test.ts`

**Interfaces:**

- Consumes: `pathLength`, `nameConstraints`, `leafNames`, `violatesNameConstraints`, types `NameConstraints`, `LeafNames` from `src/inspect/x509-constraints.js`; `fuzz`; `fixture`.
- Produces: test-local `der(tag: number, ...parts: Buffer[]): Buffer` with short and long-form lengths up to two length bytes, and `withParts(...extensions): X509Certificate` as in `x509-constraints.mutation.test.ts`.

- [ ] **Step 1:** Write the tests. Tests:
  - `never throws on damaged certificate bytes`: start from `new X509Certificate(fixture(name)).raw` for `root-ca.crt`, `intermediate.crt`, `leaf.crt` and from encoder-built constraint certificates; apply 1–8 random edits (overwrite, delete, insert, truncate); also pure random bytes. All four functions return; `pathLength` is `undefined`, `'unreadable'` or a non-negative integer; `nameConstraints` is `undefined`, `'unreadable'` or has `permitted`/`excluded` with `dns` arrays and `ip` entries whose `address` and `mask` are both 4 or both 16 bytes; `leafNames` ip entries are 4 or 16 bytes
  - `reads back the constraints it was given`: generated permitted/excluded DNS names (`[a-z0-9.-]{1,40}`) and 8- or 32-byte IP subtrees, encoded as `a0`/`a1` groups (an empty group omitted) in extension `551d1e`, are returned exactly
  - `reads back the names it was given`: generated SAN dNSName (`82`) and iPAddress (`87`, 4 or 16 bytes) entries
  - `never reads damage inside nameConstraints as no constraint`: random byte changes confined to the content of the extension's OCTET STRING give a result that is not `undefined`
  - `reads a truncated certificate as unreadable`: every strict prefix of a constraint certificate gives `'unreadable'` from `nameConstraints`
  - `reads a constraint extension listed twice as unreadable`
  - `violatesNameConstraints never throws, and unconstrained names pass`: arbitrary names against empty subtrees give `false`
  - `reads a large damaged certificate quickly`: 64 KiB random bytes, `< 1000` ms
- [ ] **Step 2:** Run the file. Expected: PASS. Then make `extension()` return `undefined` where `inner.end !== octets.end`, see the damage property fail, revert.
- [ ] **Step 3:** Commit: `test: property tests for the certificate constraint reader`.

### Task 3: Request headers, docs, PR 1

**Files:**

- Create: `packages/api/test/fuzz.ts`, `packages/api/test/headers.fuzz.test.ts`
- Modify: `docs/development.md`

**Interfaces:**

- Consumes: `hostOf(header): string | undefined`, `isAllowedHost(header, allowed): boolean` from `src/host.js`; `readCookie(header, name): string | undefined` from `src/auth.js`; `fuzz` (copy of Task 1's helper).

- [ ] **Step 1:** Write the tests. Header inputs: `fc.string({ unit: 'binary' })` and mixes of `fc.domain()`, `fc.ipV4()`, `fc.ipV6()`, brackets, `:port`, trailing dots, `%zone`, commas, spaces, `@`, `/`. Tests:
  - `hostOf never throws, and what it accepts is a lower-case address or name`: result equals its `toLowerCase()`, has no match for `/[\s\u0000-\u001f\u007f/@]/`, and `isIP(result) !== 0` or matches the label pattern (written out in the test, not imported)
  - `never allows a name that is not listed`: for a domain `d` not in `allowed` and not `localhost`, decorated with random case, `:port` (1–5 digits) and a trailing dot, `isAllowedHost` is `false`
  - `allows a listed name however it is written`: same decorations on a listed name give `true`
  - `always allows an address and localhost`
  - `refuses an IPv6 zone id with whitespace or control characters`: `[fe80::1%<junk>]` gives `undefined` or a result with no such character
  - `readCookie never throws and returns only the named cookie`: with other names `n !== 'pipulse_session'` the result is `undefined`; with `pipulse_session=<value without ;>` placed among them first, the result is `value.trim()`
- [ ] **Step 2:** Run the file. Expected: PASS. Then drop the `LABELS.test(host)` condition in `hostOf`, see the first property fail, revert.
- [ ] **Step 3:** Add to `docs/development.md` a short "Fuzz tests" section: where they are, fixed seed, and the long run:
      `PIPULSE_FUZZ_RUNS=200000 PIPULSE_FUZZ_SEED=$RANDOM npx vitest run fuzz --testTimeout=0`
- [ ] **Step 4:** Run that long command three times from the repository root after `npm run build`. Expected: PASS; any failure follows "When a property fails".
- [ ] **Step 5:** `npm test && npm run lint && npm run format`. Note the added time. Commit `test: property tests for request headers`, push, open PR (no release label). Stop for the operator to merge.

### Task 4: `pathLength` reads a damaged limit as unreadable (PR 2)

**Files:**

- Modify: `packages/tls/src/inspect/x509-constraints.ts` (`pathLength`)
- Test: `packages/tls/test/inspect/x509-constraints.fuzz.test.ts`

**Interfaces:**

- `pathLength(cert)` signature unchanged.

- [ ] **Step 1:** Branch `path-length-unreadable` from updated `main`. Write failing tests:
  - `reads back the path length it was given`: basicConstraints (`551d13`) with optional BOOLEAN `ff` and INTEGER 0–127 returns that number
  - `reads a limit whose tag is damaged as unreadable`: the INTEGER's tag replaced by any byte other than `0x01` or `0x02` gives `'unreadable'`
  - `reads anything but an optional BOOLEAN then an optional INTEGER as unreadable`: two INTEGERs, INTEGER before BOOLEAN, a trailing OCTET STRING, a BOOLEAN of two bytes or with value `0x05`
- [ ] **Step 2:** Run. Expected: FAIL, `expected undefined to be 'unreadable'`.
- [ ] **Step 3:** In `pathLength`, accept only: an optional first BOOLEAN of one byte `00` or `ff`, then an optional INTEGER, then nothing. Anything else returns `'unreadable'`. Existing results for negative and over-two-byte integers stay.
- [ ] **Step 4:** `cd packages/tls && npx vitest run`. Expected: PASS. If an existing test pins the old leniency, change it only if OpenSSL also refuses that encoding (check with a generated certificate); say so in the commit message.
- [ ] **Step 5:** Prove it with a real certificate fixture per the repository rule for `packages/tls` parsing changes: a CA whose basicConstraints carries an extra element (built by patching DER in the test) reads `'unreadable'`, and every committed fixture CA reads as before.
- [ ] **Step 6:** On a copy of the repository (`cp -cR`), `npm run build && npm run mutate -- tls src/inspect/x509-constraints.ts:<changed lines> test/inspect/x509-constraints.fuzz.test.ts test/inspect/x509-constraints.mutation.test.ts`. Kill or argue every survivor in the PR.
- [ ] **Step 7:** Fresh-context review of the diff. Then `npm test && npm run lint && npm run format`, commit `fix(tls): read a damaged path length limit as unreadable`, push, open PR with `release:patch`. Stop for the operator.

### Task 5: Files read from disk (PR 3)

**Files:**

- Create: `packages/tls/test/ca/state-files.fuzz.test.ts`, `packages/tls/test/common/envfile.fuzz.test.ts`

**Interfaces:**

- Consumes: `parseState` and `TlsConfigError` (`src/settings/config.js`); `parseMeta`, `parseStoredConstraints`, `parseRenewStatus`, `storedConstraintsJson`, `FINGERPRINT` (`src/ca/layout.js`); `ConstraintError` (`src/ca/constraints.js`); `parseRuntimeStatus`, `printable` (`src/ca/runtime-status.js`); `parseEnvFile` (`src/common/envfile.js`).

- [ ] **Step 1:** Branch `fuzz-tests-state-files` from updated `main`. Write the tests. Inputs: `fc.string`, `fc.json()`, and valid documents with fields randomly removed, retyped, duplicated or added (including `__proto__`, `constructor`). Tests:
  - `throws only its own errors`: the four state parsers throw only `TlsConfigError` or `ConstraintError`
  - `parseState accepts only the two modes`
  - `what is written reads back`: `parseState(JSON.stringify({version:1,mode}))`; `parseStoredConstraints(storedConstraintsJson(fp, at, c))` equals the input for generated canonical constraints; same round trip for `RenewStatus` (reason ≤ 300 characters) and `CaMeta`
  - `refuses prototype keys`: a document with `"__proto__":{}` or `"constructor":1` throws, and `({} as Record<string, unknown>)['mode']` stays `undefined`
  - `parseRuntimeStatus returns only validated fields`: whenever it returns, keys are exactly those of `RuntimeStatus`, `fingerprint` matches `FINGERPRINT`, dates are integers within ±8.64e15, and `lastError` contains no control or direction character and is at most 201 characters
  - `printable never lets a control character through`: arbitrary strings
  - `parseEnvFile never throws and yields only valid keys`: every key matches `^[A-Za-z_][A-Za-z0-9_]*$`
  - `stays fast`: 64 KiB of unclosed quotes into `parseState`, of `=` and quote characters into `parseEnvFile`, each `< 1000` ms
- [ ] **Step 2:** Run both files. Expected: PASS. Then remove the duplicate-key check in `parseState` and confirm a test fails (add the example `{"version":1,"mode":"https","mode":"legacy-http"}` if the generator did not reach it), revert.
- [ ] **Step 3:** Long run as in Task 3 Step 4. Then `npm test && npm run lint && npm run format`, commit `test: property tests for the TLS state files and env file`, push, open PR (no release label). Stop for the operator.
