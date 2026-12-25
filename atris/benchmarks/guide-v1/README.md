# guide-v1

a loop that makes `atris guide "<plain words>"` better and keeps a change only when the score on requests nobody tuned on went up by more than chance.

`atris guide` turns a person's own words into one atris command. each request scores 1 for a right command, 0 for "not sure" and -1 for a wrong command. when no command fits, "not sure" is the right answer.

## one round

1. `node scripts/guide-loop.js weakest` scores the matcher on `practice/` and lists the misses, worst first.
2. an agent changes `lib/intents.js` on its own branch, cut from the current commit, using only `practice/`.
3. a different agent, who has not seen the matcher or `practice/`, writes at least 80 fresh requests outside the repo. another agent labels them blind; keep only the ones both agree on.
4. `node scripts/guide-loop.js try <branch> --unseen <file.jsonl>` scores both versions and keeps or drops the change.

a kept change is left in the checkout for the normal review, tests and pull request. the loop never commits, pushes or publishes.

## what a candidate cannot do

- change anything except `lib/intents.js`: not the scoring, not the requests, not the tests.
- change what an action runs or whether it asks first.
- see the answers: it runs in a separate process that gets the requests only and can read no other file.
- try twice on the same requests: a used batch moves to `practice/`, and a batch that repeats a practice request is refused.

a person or agent who reads the fresh batch before writing the candidate still defeats all of this. so keep it out of the repo and out of the improver's instructions.

## reading the numbers

`rounds.jsonl` has one row per round, kept or dropped. the matcher is plain code, so the same requests always score the same. `range` is how far the score would move with a different draw of requests: the middle 95 percent. `chance` is how often luck alone would give a gain this large.

the requests were written by ai helpers playing different people. no real customer request is in here.
