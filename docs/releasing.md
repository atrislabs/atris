# Working on Atris itself

These steps need a clone of this repo. They are for people who change Atris, not for projects that use it. To find code, start with [atris/MAP.md](../atris/MAP.md).

After an edit, run `node bin/atris.js <command>` to try it, or `npm link` once so `atris` on your PATH is this copy.

## Tests

```bash
node --test test/<file>.test.js   # the tests for what you changed
npm run test:fast                 # the quick set, listed in test/fast-tests.txt
npm test                          # everything
```

Do not pipe a test run into `tail` or `grep`. That hides a failing exit code.

On a pull request, CI runs the changed tests, the tests that cover the changed code and two quick repository checks. Changes to shared code, or to files with no known owner, also run the full suite in the merge queue. The full suite runs every day too.

`node scripts/merge-time.js <pull request number>` shows how long a merged change took. It needs the GitHub CLI signed in.

## Release

Pushing a `v*` tag from master starts `.github/workflows/publish.yml`, which tests and publishes to npm. Never publish from a feature branch.

```bash
atris release --dry-run     # print the planned version, change nothing
atris release preflight     # master, clean, level with origin, tag free, full tests
atris release               # bump, commit, tag, push and make the GitHub release
```

`atris release` runs the preflight itself first. npm can take up to an hour to show a new version. Check with `npm view atris version` before calling a release failed.

## Benchmark

The repo ships one public benchmark that compares a single model with a team of agents on the same task.

```bash
node bin/atris.js experiments validate endstate-baseline
node bin/atris.js experiments validate endstate-stack
node bin/atris.js experiments compare endstate
```

The runs themselves (`experiments replay endstate`) also need the Atris backend. The rules are in [the contract](../atris/features/endstate/contract.md).
