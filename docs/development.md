# Development

Building, testing and running PiPulse from a checkout. Requirements and variables are in [Configuration](configuration.md).

Requires **Node.js >=22.13.0** (for built-in `node:sqlite` support with no experimental flag).

```bash
git clone https://github.com/<your-username>/PiPulse.git
cd PiPulse
npm install
npm run build     # storage -> collector -> alerts -> api -> web, in dependency order
npm test          # builds, then runs the Vitest suites across all packages
npm run test:coverage   # the same with coverage; writes coverage/lcov.info (CI sends it to Codecov)
npm run dev       # runs the server (collector + API) in watch mode
```

The end-to-end tests (Playwright, Chromium only) live in the standalone `e2e/` folder and drive the real built server with fake plugins. Install their dependencies and the browser once, then run them (this builds first):

```bash
npm ci --prefix e2e
npx --prefix e2e playwright install chromium   # add --with-deps on Linux
npm run test:e2e
```

To run the server (collector + dashboard + REST API + WebSocket feed) from a build, then open `http://<host>:8889/` (an installed PiPulse reads the same variables from `/etc/pipulse/pipulse.env`):

```bash
PIPULSE_DB_PATH=~/pipulse-data/pipulse.sqlite PIPULSE_PORT=8889 \
  node --disable-warning=ExperimentalWarning packages/api/dist/server.js
```

To run only the collector daemon, without the API (writes to `PIPULSE_DB_PATH`, default `./pipulse.sqlite`; stop with Ctrl-C):

```bash
PIPULSE_DB_PATH=~/pipulse-data/pipulse.sqlite npm run start --workspace=packages/collector
```

> For dashboard development, run the server (`npm run dev`) and, in a second terminal, `npm run dev --workspace=packages/web`. Vite serves the dashboard on port 5173 and proxies `/api` and the WebSocket to the server (`PIPULSE_API`, default `http://localhost:8889`).

## Naming tests

A test file is named after the module it tests, so it sorts next to it: `ca/lock.test.ts` for `src/ca/lock.ts`, `cli-edges.test.ts` (or `lock-race.test.ts`) for a part of its behaviour that needs its own file, and `lock.mutation.test.ts` for the cases added to kill surviving mutants. Coverage is collected per package, so the tests for a module live in that module's package, never only in another one's.

## Fuzz tests

The parsers written by hand (PEM files, the certificate constraint reader, the TLS state files, the env file, the `Host` and `Cookie` headers, durations, alert rules, the webhook file, IP addresses and subnets, and the output of `apt-get`) also have property tests: [fast-check](https://fast-check.dev/) generates and damages inputs and checks what must hold for all of them. They are the `*.fuzz.test.ts` files beside each package's other tests, and `npm test` runs them with a fixed seed and run count, so every run sees the same inputs. Each package that has them has its own copy of the settings in `test/fuzz.ts`.

For a long pass over new inputs, from the repository root after `npm run build`:

```bash
PIPULSE_FUZZ_RUNS=200000 PIPULSE_FUZZ_SEED=$RANDOM npx vitest run fuzz --testTimeout=0
```

`PIPULSE_FUZZ_RUNS` replaces the run count of every property (a value that isn't a positive integer is an error, as is a seed that isn't an integer). A failure prints the seed and the smallest input that still fails: run it again with that seed and the same run count, and turn the input into an ordinary test.

## Mutation testing

Coverage says which lines the tests ran; mutation testing says whether they would notice a change. [StrykerJS](https://stryker-mutator.io/) makes small edits to a source file (a `<` turned into `<=`, a condition forced to `true`, a string emptied), runs the tests for each edit, and reports the ones no test failed on ("survived").

```bash
# npm run mutate -- <package> <src-file[:from-to]> <test-file>...
npm run mutate -- tls src/ca/runtime-status.ts:100-126 test/ca/runtime-status.test.ts
```

Give it one file (or a line range) and the tests that cover it: every mutant runs those tests once, so a whole package takes a long time. The report prints in the terminal and as HTML in `packages/<package>/reports/mutation/index.html`. Neither `reports/` nor `.stryker-tmp/` is committed. The terminal prints nothing until the end, so a long run looks stuck: add `--bail=1` after the test files (`npm run mutate -- tls src/journal.ts test/journal.test.ts --bail=1`) so a mutant that is caught stops at its first failing test. The 236 mutants of `journal.ts` still took about 74 minutes; avoid running other test suites meanwhile, because a slowed mutant that hits the 60 s timeout counts as caught.

A surviving mutant is either a missing test or an _equivalent_ mutant that cannot change behaviour (the text of an error message a caller never reads, a type check that the next check makes redundant). Only the first kind is worth a test.

Stryker's own Vitest runner does not work with Vitest 5 yet (mutants never switch on and everything "survives"), so `scripts/mutate.mjs` uses its command runner, which runs `vitest run <test-files>` for each mutant. It is not part of CI.

## Lock stress test

Breaking a stale `pipulse tls` lock is a run of syscalls, so a race in it can only show between processes. `packages/tls/test/lock-stress.mjs` starts several processes that queue on the lock and mark a critical section with an `O_EXCL` file, while another keeps putting the lock of a dead process on the path (`STALE=1`); it prints how many times two were inside at once. It is opt-in, since it runs for tens of seconds (`LEFTOVERS=1` also plants the mutex files of breakers that died):

```bash
npm run build
PIPULSE_LOCK_STRESS=1 npx --prefix packages/tls vitest run --root packages/tls test/lock-stress.test.ts
node packages/tls/test/lock-stress.mjs 6 20   # the script alone, no stale locks; STALE=1 adds them
```
