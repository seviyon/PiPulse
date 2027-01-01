# Releasing PiPulse

How versions get made, what a release publishes, and the one-time GitHub setup it needs. PiPulse ships as a Docker image only (the apt, `.deb` and tarball builds of `docs/superpowers/specs/2026-09-28-packaging-design.md` were removed).

## How releases happen

- **A release is a merged PR with a label.** Merging a PR into `main` with `release:patch`, `release:minor` or `release:major` makes the next version from the newest `v*` tag (the first release is `v0.6.0`). A PR without one of those labels releases nothing. Phase 6b ships as four PRs: 6b-1 (TLS core, own certificate) merges with `release:patch` (→ v0.6.3); 6b-2a (generated CA, opt-in) with `release:patch` (→ v0.6.4); 6b-2b (status, expiry alerts, Settings) with `release:patch` (→ v0.6.5); and 6b-2c (HTTPS by default) with `release:minor` (→ v0.7.0).
- **Release-note hint for v0.6.3:** `/api/health` now reports `"status":"degraded"` (still HTTP 200) on an install that has a sign-in password but serves plain HTTP. Uptime monitors that match `"status":"ok"` should match `"monitoring":"ok"` instead.
- **Renovate releases only what ships.** Its PRs for runtime `dependencies`, the Docker base image, and every security alert carry `release:patch`, so they ship in a release of their own. Development tools, test libraries and action pins still update, but release nothing: they ride along with the next release. Patch and minor updates merge themselves once CI passes; majors wait for review.
- **Or by hand:** Actions → _Release_ → _Run workflow_, from `main` (a run from any other branch stops before building anything), with a version (e.g. to redo a release whose run failed; the version must not be tagged yet).
- **Releases queue one at a time** (the `publish` job holds the `release` concurrency group; builds run in parallel, and a run that releases nothing never waits). GitHub keeps one pending run per group, so when two releases wait behind a third, the older shows as _cancelled_: run it again with _Run workflow_ and its version. A run whose version was taken while it waited fails at the start of `publish`, before anything is published.
- **Only plain `X.Y.Z` versions** are released: `packaging/next-version.sh` refuses a pre-release like `0.7.0-rc.1`.
- **Writing and testing are separate.** The release's `build` job (npm and project code) has a read-only token and no secrets. The jobs that only pull base images (`image`, the dry run and CI's `docker` and `packaging`) log in to Docker Hub with a read-only, public-repositories token, because anonymous pulls from the shared runners often hit Docker's rate limit. The Dockerfile installs with `--ignore-scripts`.
- **Versions exist only in releases.** The `package.json` files stay at `0.0.0`; the release build writes `version.json` into what it ships, and nothing commits to `main`.

`.github/workflows/release.yml` then, in one run:

1. tests and builds once;
2. pushes `ghcr.io/seviyon/pipulse:<version>` (`linux/arm64`, `linux/amd64`);
3. tags `v<version>`, publishes the GitHub Release with `compose.yaml` (rewritten to this release's image tag; the repository copy follows `:latest`, so a Renovate digest PR opened before the release finishes would pin the old image: close it), and moves `:latest`;
4. runs the published image and checks that it and its dashboard report the version, then scans it.

A PR that changes `packaging/`, the Dockerfile, `compose.yaml` or a workflow also runs _Release dry run_, which builds the image for both CPUs without publishing.

## One-time setup

Do these once, before merging the Phase 6 PR.

1. **Renovate.** Install the app at <https://github.com/apps/renovate> → _Configure_ → _Only select repositories_ → `PiPulse`. It opens an onboarding PR; merge it (it only confirms `renovate.json`).
2. **Protect `main`.** Settings → Branches → add a rule for `main`: require a pull request, require status checks `build-and-test (22.x)`, `build-and-test (24.x)`, `shellcheck`, `packaging`, `docker` and `e2e`. Settings → General → _Allow auto-merge_ (Renovate merges through it, so only green PRs merge).
3. **Labels.**

   ```bash
   gh label create release:patch --color 0e8a16 --description 'Merging releases a patch version'
   gh label create release:minor --color 1d76db --description 'Merging releases a minor version'
   gh label create release:major --color d93f0b --description 'Merging releases a major version'
   ```

4. **Docker Hub login (CI only, read-only).** Create an access token at Docker Hub → Account settings → Personal access tokens with permission _Repo Public Read-only_ (nothing is ever pushed to Docker Hub: release images go to GHCR), then store it:

   ```bash
   gh secret set DOCKERHUB_USERNAME              # your Docker Hub username
   gh secret set DOCKERHUB_TOKEN                 # paste the token
   ```

   Without these, the jobs above fail at their login step. If the token has an expiry, replace the secret before it passes.

`release.yml` runs on a push to `main` (and `workflow_dispatch`), not `pull_request` or `pull_request_target`, which GitHub's policies block or run on the PR's branch. The `version` job asks the API which PR was merged as the pushed commit (`packaging/pr-bump.sh`) and reads its labels when the run starts, so set the label before merging.

## A new Node major

Renovate proposes it as a major update (it waits for review). Before merging:

- add the line's end of security support to `NODE_SUPPORT_ENDS` in `packages/api/src/version.ts` (from <https://github.com/nodejs/Release>), so the About section and the startup log know it;
- check `allowedVersions` in `renovate.json` still covers it;
