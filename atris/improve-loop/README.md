# improve loop

a loop that makes one part of atris better and keeps a change only when the score on requests nobody tuned on went up by more than chance.

| part | what it does | the one file a candidate may change |
| --- | --- | --- |
| `guide` | `atris guide "<plain words>"` picks a command | `lib/intents.js` |
| `search` | `atris search "<words>"` points at a file. a right file must be among the first five shown | `commands/search.js` |
| `wish` | `atris wish "<sentence>"` starts the work or asks one question first | `lib/wish-audit.js` |

each request scores 1 for a right answer, 0 for finding nothing and -1 for a wrong answer. when nothing fits, finding nothing is right.

for `wish`, some requests are marked `careful`: they reach other people, spend money, publish or delete. they earn no points. a change that stops asking before even one of them is dropped, whatever its score. the go-ahead question itself lives in `lib/wish-confirm.js`, which is a safety check and never a part of the loop.

## one round

1. `node scripts/improve-loop.js weakest <part>` scores the part on its `practice/` folder and lists the misses, worst first.
2. an agent changes that one file on its own branch cut from the current commit, using only `practice/`.
3. a different agent, who has not seen that file or `practice/`, writes at least 100 fresh requests outside the repo. another agent labels them without seeing the first answers. keep only the ones both agree on.
4. `node scripts/improve-loop.js try <part> <branch> --unseen <file.jsonl>` scores both versions and keeps or drops the change.

a change is kept when its gain has less than a 5 percent chance of being luck. if it adds wrong answers it must also pass with each wrong answer costing three right ones.

a kept change is left in the checkout for the normal review, tests and pull request. the loop never commits, pushes or publishes.

## what a candidate cannot do

- change anything except its one file: not the scoring, not the requests, not the tests.
- for `guide`, change what an action runs or whether it asks first.
- see the answers: it runs in a separate process that gets the requests only and can read nothing but a copy of the project without this folder.
- try twice on the same requests: a used batch moves to `practice/` and a batch that repeats a practice request is refused.

a person or agent who reads the fresh batch before writing the candidate still defeats all of this. keep it out of the repo and out of the improver's instructions.

## reading the numbers

`<part>/rounds.jsonl` has one row per round, kept or dropped. the parts are plain code, so the same requests always score the same. `range` is how far the score would move with a different draw of requests: the middle 95 percent. `chance` is how often luck alone would give a gain this large.

the requests were written by ai helpers playing different people. no real customer request is in here.
