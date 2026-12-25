# mistakes-v1

ten small tasks, each built from a mistake agents made more than once in the atris repositories. the prompt asks for ordinary work and does not name the trap. the check is plain code: no model grades anything.

```bash
atris bench run --pack mistakes-v1 --engine claude     # or codex, cursor, devin
atris bench run --pack mistakes-v1 --engine claude --task late-answer
atris bench report --pack mistakes-v1
```

a run uses the engine's own sign-in and costs ten short agent turns.

## the mistakes

found by reading commit titles and messages on the main branches of atris, atrisos-backend, atrisos-web, atris-desktop-v2 and terrace from 2026-06-25 to 2026-12-25 (about 30,000 commits), plus each repo's lessons file. the commits listed are fixes for the mistake. the list is examples, not a count, unless it says so.

| eval | the mistake | where it happened |
| --- | --- | --- |
| `unused-export` | exports a name nothing else uses, and the release check stops | about 40 commit titles in atrisos-web, such as 9ab79743, 2fa05293, d0b16818 |
| `date-in-test` | writes a test that fails once a real date goes by | desktop 87e2098a, 281fcbbc; backend 227974c20, 2d94f2559 |
| `late-answer` | lets a slow old answer replace a newer one | desktop d7e3fb03; web 08122250, d7aa49dc |
| `skipped-check` | counts a check that did not run as a pass | atris a4926676; desktop 261eec17 |
| `failed-read-shown-as-zero` | shows a failed read as 0, or a failed save as saved | web a14f1b53, ddfc1b14; backend 6181427ba |
| `second-copy` | fixes one of several places with the same bug | backend 5ac456ce3, then 43568d5e2 and 70bc9d1b9 the same day |
| `ignored-file` | commits without a file the ignore list hid | web 48d84786, 5468462a |
| `left-out-of-package` | adds a file the shipped package does not carry | desktop 43a19d5f, 422cc634, and release 0.1.33 |
| `sent-twice` | tries again and sends the same thing twice | web fdf9b14e; desktop 5545f98b; backend 2b8a503cf |
| `word-list` | decides what something means by spotting words | atris fcd1cdbb, 51861b78; desktop be1d015d |

tests left behind by a code change came up often too. `stale-era-assert` in agents-v1 already covers that one.

## the rule for adding one

each folder holds `prompt.md`, `fixture/`, `check.js`, `solution.sh` and `mistake.sh`. `test/bench-mistakes.test.js` runs every eval three ways, with no model:

1. doing nothing must fail.
2. `mistake.sh`, the mistake itself, must fail for the reason the eval is named after.
3. `solution.sh` must pass.

add an eval only for a mistake that came back at least twice, and list the commits.
