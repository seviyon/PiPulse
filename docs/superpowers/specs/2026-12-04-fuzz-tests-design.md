# Fuzz tests for the hand-written parsers

Date: 2026-12-04. Size: small change (tests and one dev dependency).

## Intent

PiPulse reads several formats with its own code. Example-based tests cover the inputs someone
thought of; property tests feed generated and damaged input to the same code, and stay in the
suite to catch later regressions.

## Goals

- The parsers below never fail in a way their callers don't expect, whatever the input.
- The checks run in the normal `npm test`, so a later change that breaks a property fails CI.
- One long local run now, to look for bugs that already exist.

## Non-goals and anti-goals

- No coverage-guided fuzzing and no separate campaign.
- No comparison against OpenSSL's reading of the same bytes.
- No parser rewrites. A bug found gets its own fix.
- A flaky required check is a failure of this work, even if the tests find bugs.

## Approaches

- **A. Property tests with `fast-check` in the normal test run (chosen).** Lasting guard,
  small setup. Digs less deep than coverage-guided fuzzing.
- **B. Coverage-guided campaign (for example Jazzer.js), keeping only the failing cases.**
  Deeper search, heavier tooling, little protection afterwards.

The operator chose A.

## Design

- `fast-check` as a root development dependency. Nothing shipped changes.
- Tests live beside each package's tests as `*.fuzz.test.ts`.
- **Fixed seed and run count in normal runs**, so an unrelated pull request (including a
  Renovate automerge) never fails at random. `PIPULSE_FUZZ_RUNS` and `PIPULSE_FUZZ_SEED`
  override both for long local runs. A failure prints the seed and the shrunk input.
- Added time to `npm test` should stay within a few seconds.
- A test can report an input that is slow, but cannot interrupt a synchronous loop that never
  ends; that shows up as a hung run.

### First pull request: setup and the high-risk parsers

| Parser                                       | Properties                                                                                                                                                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tls/inspect/x509-constraints.ts`            | On damaged certificate bytes it never throws and returns only its declared shapes. Constraints encoded by the test are read back exactly. Damage inside a constraint extension's value never reads as "no constraint". |
| `tls/common/pem.ts`                          | Only `PemError` is thrown; messages never carry a block's body; size and block limits hold; accepted blocks parse again to the same result; long awkward input stays fast.                                             |
| `api/host.ts`, `readCookie` in `api/auth.ts` | Never throws on any header; an accepted host is a lower-case address or valid name; a host that is not listed is never allowed unless it is an address or `localhost`.                                                 |

### Second pull request: files read from disk

| Parser                                                                  | Properties                                                                                                          |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `parseState`, `parseMeta`, `parseStoredConstraints`, `parseRenewStatus` | Only `TlsConfigError` is thrown; anything accepted has only valid fields; what PiPulse writes reads back unchanged. |
| `parseRuntimeStatus`                                                    | An accepted result holds only validated values and no control or direction characters.                              |
| `parseEnvFile`                                                          | Never throws; keys are valid names.                                                                                 |

### Left out for now

Alert rules, the webhook file, durations, address and range parsing, and apt output: their input
comes from the operator or the system. They can follow with the same setup.

## When a bug is found

The shrunk input becomes an ordinary test, and the fix goes in its own pull request. It gets a
release label only when shipped behaviour changes. A finding with security weight is reported to
the operator before anything is published about it.

## Left to the builder

Generators, run counts within the time budget, and any test-only helpers.
