# claude-chatter-ts

TypeScript port of the Python `claude-chatter` 0.6.0 package (Claude Code peer messaging over UNIX sockets, SQLite mailbox, CLI), published to npm as `claude-chatter`. It is a reference implementation of the protocol: the Python package is the source of truth. The README is for users of the package; process for contributors and agents lives here.

## Rules for the code

- Every module mirrors its Python counterpart one-to-one. Keep the snake_case method names, wire formats, SQL statements and result dictionaries as they are, so the two implementations can be traced side by side and databases stay interchangeable. Do not rename or tidy them.
- A difference from the Python behavior gets an inline `DEVIATION:` comment and a line in the README section "Notable deviations from the Python original".
- One runtime dependency, `so-peercred`, the default `ClaudeWire.peerPidResolver`: it stands in for Python's `getsockopt(SO_PEERCRED)`, so Node keeps parity on `peer_pid` and `sender_verified`. Keep it in `dependencies`, not `optionalDependencies`, so `--omit=optional` cannot silently drop sender verification. Add no other runtime dependency. Node >= 22.13 (`node:sqlite` needs no flag from 22.13). Linux only for the process liveness logic.
- The package ships `dist/src` and `bin` only (`files` in `package.json`). `exports` exposes the entry point and `package.json`, so deep imports are not supported.

## Layout

| What | Where |
|---|---|
| Library and CLI source (module map in the README) | `src/` |
| Tests (`node:test`, compiled to `dist/tests`) | `tests/test_suite.test.ts` |
| CLI entry point for the `chatter` and `claude-chatter` commands | `bin/cli.js` |
| Tarball content and install check | `scripts/check-package.sh` |
| Build image, compose file, entry points | `Dockerfile`, `docker-compose.yml`, `Makefile` |

`dist/` and `pack/` are generated and git-ignored.

## Build, test, package

Everything runs in a throwaway non-root container with networking off (the tests only use UNIX sockets). Do not install Node or run npm on the host for these.

```
make build      # image with the dev dependencies (baked in at /node_modules)
make lint       # tsc --noEmit
make test       # tsc, then node --test over dist/tests
make package    # npm pack into pack/, then check-package.sh
```

`NODE_VERSION` (default 22) picks the Node major; CI runs 22 and 24. Each test gets its own fake `HOME`, so nothing touches the real `~/.claude`.

`make package` fails unless the tarball holds the compiled library and the CLI and no sources or tests, and it installs the tarball in a scratch directory to load the entry point and both commands.

## Commits, PRs, CI

- Conventional Commits; the scope names the area (`fix(client):`), never the product. Dependabot uses `deps`.
- Merge commits only, and a PR is required on `master`. release-please reads every commit that lands, so each one must conform; CI checks the PR title and every commit.
- Workflows in `.github/workflows`: `build` (Node 22 and 24: lint, test, package), `pre-commit` (config plus PR title), `lint` (shared actionlint), `conventional-commits`, `release-please`, `release-please-preview` (forecast and `RELEASE` label), `release`.
- Repo settings are declarative in `.github/repo-config.json`; `gh repo-config push --dry-run` printing "No changes" is the drift check.
- Test a workflow with `act` on a throwaway copy of the repo, never with `--bind` on the working tree: the checkout step can delete the tree. Jobs that attest, sign or publish need real OIDC and only run on GitHub.

## Versioning

Major.minor follows the reference (the Python `claude-chatter` on PyPI), and the reference ships first: reference 0.6.x means port 0.6.y, reference 1.2.x means port 1.2.y. Only the patch is this port's own, and a port-only fix or feature bumps just that.

- The port never runs ahead: its major.minor must not exceed the reference's latest. `scripts/check_reference_version.py` checks this, and `release.yml` runs it before publishing and fails if the port is ahead. When the reference is ahead, it only prints a warning, since patching the older release line stays allowed.
- When the reference reaches a new major.minor, port the whole range, then release with a `Release-As: X.Y.0` footer in the body of the parity commit (release-please forces that version). Do not rely on a `feat!:` to get there.
- `bump-patch-for-minor-pre-major` keeps a `feat` at major 0 from bumping the minor. From 1.0 on, a port-only feature would bump the minor and run ahead of the reference, so give it a `fix:` type or a `Release-As` footer.
- **Reference sync point:** the port's content matches reference 0.6.0 (the "claude-chatter 0.6.0" in each `src/*.ts` header, `package.json`, README and this file). Check every reference release against it with `gh api repos/non7top/claude-chatter/compare/v<synced>...v<latest>`: port the whole range, not only the issue at hand, then move that version everywhere it appears (`grep -rn "claude-chatter 0\.6\.0" src tests`).

## Releasing

release-please opens a release PR from the commits; merging it tags `vX.Y.Z` and updates the version in `package.json` and the manifest (do not edit those by hand). `release.yml` then builds the tarball, attests and signs it, attaches it to the GitHub release, and publishes to npm with trusted publishing: no token, provenance is automatic.

npm side, already configured for this package:

- A GitHub Actions trusted publisher on `claude-chatter`: repository `non7top/claude-chatter-ts`, workflow `release.yml`, environment `npm`, `publish` allowed. `npm trust list claude-chatter` shows it; `npm trust github claude-chatter --file release.yml --repo non7top/claude-chatter-ts --env npm --allow-publish` recreates it.
- npm matches the workflow file name and the environment. Renaming `release.yml` or the `npm` environment breaks publishing until the trusted publisher is updated.
- Trusted publishing needs npm 11.5.1+ and Node 22.14+ on a GitHub-hosted runner, and `id-token: write` on the job.
- A new trusted publisher must complete its first publish within 2 days or it expires and has to be recreated. Merge the first release PR inside that window.
- Publish a tarball with a leading `./` (`npm publish ./pack/x.tgz`). Without it npm reads `pack/x.tgz` as a GitHub `owner/repo` and fails.
- After the first CI publish, optionally set the package to require 2FA and disallow tokens.

Check a release: `gh attestation verify claude-chatter-X.Y.Z.tgz --repo non7top/claude-chatter-ts` and `npm audit signatures`. A failed upload is repaired by running `release.yml` with `workflow_dispatch` and the tag, not by editing the release by hand.
