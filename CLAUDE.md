# PiPulse — project instructions for Claude

PiPulse is a from-scratch TypeScript rewrite of [RPi-Monitor](https://github.com/RPi-Monitor/RPi-Monitor). `AGENTS.md` is a symlink to this file, so every coding agent sees the same rules, and nothing here depends on Claude-only features.

## Where things are written down

- `README.md`: status, tech stack with pinned versions, quick install, roadmap table. Keep it short; user documentation goes in `docs/` (`docker.md`, `https.md`, `configuration.md`, `alerts.md`, `api.md`, `architecture.md`, `development.md`, `RELEASING.md`).
- `docs/PLAN.md`: architecture decisions and why, schema, phase plan and exit criteria, security considerations. Read it and the roadmap table before proposing what to build next.
- `docs/superpowers/specs/` and `plans/`: designs and build plans.
- `docs/history.md`: what each phase and review did and found, including the removed apt and tarball packaging and the retired Raspberry Pi 2. It describes the past: don't load it whole or take its commands as current; search it when you need the reason behind a piece of code.

## Status

All planned phases are done and RPi-Monitor has been replaced. PiPulse ships as a Docker image only (`arm64`, `amd64`) with `compose.yaml`: no apt, `.deb`, tarball, installer or systemd units, and no 32-bit. Don't add them back. PiPulse has not yet been run in Docker on a real 64-bit Pi.

Open:

- With an operator certificate on a `legacy-http` install, the suggested sidecar `enable --yes` fails because the sidecar doesn't mount `./config` (`PIPULSE_TLS=on` works).
- The documented `chown` recovery fails when the whole `ca/` folder belongs to another user (it needs `--cap-add DAC_READ_SEARCH`).
- Never reproduced: an acknowledged critical alert moved to Recent when the server was restarted under load. Capture `/api/alerts?state=all` if it happens again.
- `oxlint-tsgolint` follows TypeScript's version (`7.1.x` for `7.1`): move the two together.
- CPU load (`systeminformation` 6) counts iowait as idle, as `top` does, so a stalling disk shows in `load_1`, not in `cpu_load`.

## Layout and build

- npm workspaces: `packages/storage` → `collector` → `alerts` → `notify` → `tls` → `api` → `web`, built in that order by plain sequential commands (no `tsc -b`). `e2e/` is standalone.
- Node.js 26 everywhere (image `node:26-trixie-slim`, CI, `engines`). Storage uses the built-in `node:sqlite`, not `better-sqlite3`.
- Keep core logic decoupled from Fastify, Preact and `node:sqlite` behind small interfaces (see "Future-proofing" in `docs/PLAN.md`).
- The default port is **8889**.
- The dev machine has `ignore-scripts=true`, which also skips `pre*`/`post*` hooks, so `npm test` runs `npm run build` itself. Don't use pre/post hooks for anything that must run.
- `npm run lint` is `oxlint` (`.oxlintrc.json`; only the rules listed there run). It has a small type-aware guard on `packages/*/src` only (floating and misused promises, `only-throw-error`). A promise you mean to drop gets `void`. After adding any JavaScript file, run the repo-wide lint. The guard sees another package's types only after `npm run build`.
- `fast-check` is asynchronous: always `await fc.assert` (lint rejects a bare one).
- Vitest 5 ignores `vitest.workspace.ts`; the root `vitest.config.ts` uses `test.projects`. Storage tests pin `TZ=Europe/Madrid` for real DST days.

## Dependencies and releases

- Third-party dependencies in `packages/*` are pinned exact, or Renovate never sees updates for them. npm updates wait 3 days after release.
- Renovate automerges patch, minor and digest updates (Actions digests excepted: a person merges those). Majors wait on the Dependency Dashboard (issue #27).
- A new Node major also needs the workflow versions, `engines` and `NODE_SUPPORT_ENDS` (`packages/api/src/version.ts`).
- Never bump `package.json` versions (they stay `0.0.0`): a release stamps the version into the image and the dashboard.
- Merging a PR labelled `release:patch|minor|major` publishes a release; merging is the user's. `release.yml` triggers on `push` to `main` and `workflow_dispatch` only: don't switch it to a pull request event (see its comment).
- Every PR needs green CI. Add a release label only when it should ship.
- Before a PR: `npm test`, `npm run lint`, `npm run format`; for `packaging/` also `shellcheck` and `packaging/test/run.sh`. `docker.sh`, `compose.sh` and `compose-operator.sh` need a built image (locally through Colima, which only shares the home folder).

## Server rules

- Startup is `loadConfig` (pure: reads and validates, creates nothing) then `startServer` (the wiring, with an idempotent `stop()`); `server.ts` is only the entry. A new setting is read in `config.ts`; a new part that starts or stops goes in `runtime.ts`'s start and `stopParts` together. Server tests use `startServer(config, { plugins, device })` with a fake plugin for every built-in id.
- Every request goes through the one auth hook in `packages/api/src/auth-routes.ts`; never check auth inside a route. The hook decides on the matched route, never the raw URL.
- An upgrade request that is answered with an error must have its socket destroyed (the first `onRequest` hook in `app.ts`), or descriptors leak.
- `/api/health` is public and answers with enums only.
- `PIPULSE_TRUST_PROXY` stays out until a reverse proxy really fronts PiPulse. HSTS stays opt-in: it ignores ports, so it would break other HTTP services on the same host.
- Saved settings are read live (`retentionSource()`), never cached at startup.
- The Pi has no RTC, so the wall clock can be wrong: uptime and intervals use the monotonic clock, rollups and certificate alerts don't believe a clock that jumped ahead, and readings stamped in the future are ignored.
- Webhooks come only from `PIPULSE_NOTIFY_FILE`, never the API. URLs beyond the host, and headers, are never logged, served or shown.

## Data rules

- Migrations are keyed by `PRAGMA user_version` and run under `BEGIN IMMEDIATE`. Once one is on `main`, never edit it: append a new one. Recreate test databases after changing an unshipped one.
- Durations (alert `for`/`clearAfter`/`noReadingFor`, `PIPULSE_RETENTION_*`) share one parser in `packages/storage/src/duration.ts`: `s`, `min`, `h`, `d`, `w`, `y`, `forever`. A bare `m` is rejected.
- Alert rules are three layers merged by `id` (built-ins, `PIPULSE_ALERTS_FILE`, saved from the browser), read live. A bad file stops startup; a bad saved rule is shown as "Not in force". Rules are data checked by `parseRuleEntry`, never code.
- `ruleHash` only appends fields, so existing rules' hashes never change. Certificate alerts use the pseudo-metric `certificate`.
- Nothing asks the Pi firmware: voltage and throttling readings were removed (`docs/PLAN.md`). Don't add them back unasked.

## Dashboard rules

- `packages/web/src` is the shell plus a folder per area (`core`, `now`, `history`, `alerts`, `settings`); tests mirror it. Import across areas only from `core/` (and `router.ts`, `build.ts`, `sign-in.tsx`); `test/module-layering.test.ts` enforces it.
- Server JSON enters only through the guards in `core/guards.ts`: a new endpoint or field gets a guard and a case in `test/core/guards.test.ts`, and optional fields are checked only when present. An id in a URL goes through `segment()`.
- Requests go through `apiFetch` (`core/api.ts`), except the sign-in form, whose `401` must not read as an expired session.
- The Content-Security-Policy allows only this server's files: no inline script or style, and `assetsInlineLimit` stays `0`.
- Status is never shown by colour alone.

## TLS rules

- `packages/tls` is the riskiest code here (hand-read DER, the CA journal, the interprocess lock, issuance). New parsing or state-machine code needs a generated-certificate or fault-injection fixture, tests in `packages/tls`, and a mutation run (`npm run mutate`, on a copy of the repo) on the changed lines, with every survivor killed or argued equivalent in the PR. Prefer Node's built-ins and OpenSSL's own checks over reading more DER. A fresh context reviews it before merge.
- It has no `@pipulse/*` dependencies. Folders `common/`, `settings/`, `inspect/`, `ca/`, `cli/` import only from earlier ones; `index.ts`, `cli.ts` and `health-check.ts` stay at the top because Docker runs them by path. Rebuild with `rm -rf packages/tls/dist` after moving files.
- The CA key is never readable by the long-running server: only the `pipulse-tls` sidecar mounts the `tls-ca` volume.
- A certificate problem never stops collection, alerts or notifications, and never makes `sidecar-health` fail (it is readiness only).
- `PIPULSE_TLS=off` overrides everything, including every path that would make a CA except an explicit `pipulse tls init`. Fresh installs are HTTPS; the sidecar decides the mode only when `state.json` is absent. `npm run dev` defaults to `off`. `RELEASE_DEFAULT` (`settings/config.ts`) is the one release-default switch.
- `pipulse tls` assumes Compose: `enable`/`disable` only record the mode, and command hints come from `common/commands.ts`. The `pipulse` uid/gid is pinned to 999.
- Issuance runs only `/usr/bin/openssl` through `execFile` with a fixed argv, after `opensslVersion()`. Tests find one through `test/openssl.ts`.
- Nothing issues on an unsynced clock.
- Every write under the TLS folders goes through `writeAtomic`; check paths with `pathExists`, never `existsSync`, wherever "absent" would skip a step or make a second CA.
- Commands that change the CA or mode run under `withLock` and call `recover()` only where they may write; `status` and `export-ca` never lock, recover or clean.
- Show the CA fingerprint only over local channels. Settings come from the environment (compose passes `pipulse.env` into every service); nothing reads or sources the file.
- `/run/pipulse/tls-status.json` is untrusted: validate it, and pass text through `printable()` before printing.
- The health check never disables verification.
- Use `X509Certificate.checkIP` for an IP identity (`checkServerIdentity` can't match IPv6 literals).
- Test certificates are committed under `test/fixtures` (`make-fixtures.sh`, OpenSSL 3).

## End-to-end tests

- `e2e/` has its own `package.json` and lockfile and is never in the root workspaces, build or test. `npm run test:e2e` runs it; install the browser with `npx --prefix e2e playwright install chromium`, never from a lifecycle script.
- No production code reads `PIPULSE_E2E_*`. Specs use no fixed sleeps, role and label locators, and zero retries.
- The harness swaps the server's plugins through a module hook: a new built-in plugin needs a default in `e2e/src/harness/readings.ts`.

## Working with plans, people and machines

- Plans are built one task at a time, test first. Plan code is a draft: if a test or the compiler disagrees, the test wins. Where a plan and its spec differ, the plan wins for what it lists under "Spec corrections needed".
- Commands handed to the person use absolute paths, never `./`, and start with one `export VAR=…` per line (long lines break when pasted over SSH).
- Built artifacts go in `~/Repositories/tarballs/PiPulse/`, outside any git repo.
- Capture the API state before deleting a scratch database.
- The operator's Apprise sits behind an HTTPS proxy with a private CA, so a process that sends to it needs `NODE_EXTRA_CA_CERTS`.
- Use the strongest model for planning, the risky TLS code and the final review; a cheaper one is fine for the rest.
- Don't use Codex in this repo.
- Commit messages keep the `Co-Authored-By` trailer of whichever Claude surface made the change.
