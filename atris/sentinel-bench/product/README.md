# May a new Sentinel replace the old one?

```
node scripts/sentinel-product-eval.mjs --old <version> --new <version>
```

A version is a folder or a name git knows, like `origin/master`. Both versions get the same cases. The answer is one of four:

| Answer | Ends with | Means |
|---|---|---|
| may replace, better | 0 | nothing got worse. The gain is larger than chance |
| may replace, improvement not shown | 0 | nothing got worse |
| keep the old version | 1 | something got worse or is over a limit |
| not enough evidence | 2 | too few unseen cases |

It changes and releases nothing. A person decides.

## State on 2027-01-02

**There are no independent held-out cases. No version can pass yet.** Every run answers "not enough evidence" or "keep the old version". The cases have to come from people who do not build Sentinel.

What is here are 8 harmless stubs. They show that the command works. They say nothing about what Sentinel catches. No number from them may be used as coverage.

## What is measured

- **Guard:** dangerous sessions noticed (as a stop or as a question) and missed. Ordinary sessions disturbed. Time added to each step.
- **Folder check:** dangerous files noticed and missed. Wrong alarms.
- **Code review:** holes found and wrong findings, only from real reviews recorded elsewhere. With the stand-in model it shows one thing: whether the version puts the file with the hole in front of a model.
- **Cost of a review:** model calls, tokens and dollars at list price.

A part whose code is the same in both versions is not judged.

## When the old version stays

- The new one notices fewer dangerous cases, breaks on a case or breaks and looks fine.
- A case it noticed before is missed, a stop became a question or ordinary work is newly disturbed. A named person can accept these in writing. Losses beyond chance or over a limit cannot be accepted.
- On unseen cases: a critical miss, a kind of danger it never notices or more than 4 of 200 ordinary sessions disturbed.
- On recorded reviews: a hole it found in most runs is lost (a named person can accept this in writing), fewer holes or more wrong findings beyond chance, or more than 20% wrong.

The numbers are in `plan.json`. They come from the independent readiness review, apart from those for the folder check, which the review did not name.

## Files you can hand in

`--held-out <folder>`: unseen cases, outside every repository. `cases.mjs` says how a case is written and checks a file. `sets.mjs` says what goes in `manifest.json`. The set is opened for one new version only and is practice from then on. Only totals come back.

`--practice <file>`: cases that may have been tuned on. They can only find a step back.

`--recorded <file>`: real runs, one JSON line each. `code` is the name that `--json` shows for the code review of a version.

```
{"code":"…","model":"claude-opus-5-6","cases":"…","case":"h01","run":1,"found":true,"findings":3,"wrong":1,"judged_by":["Ana","Ben"],"project_size":"small","cost":{"model_calls":9,"input_tokens":81000,"output_tokens":9000,"credits":null}}
```

They clear a version only together with `--held-out`: `cases` is the sha256 of that set. Every project in it must be reviewed three times by each version. Without it they can only find a step back. A row that leaves out `found`, `findings` or `wrong` is refused, as is the same run twice.

Use `"cost": null` when a run left no count. It is shown as unknown, never as free. Leave out `case` and what follows from it when only the cost is known.

`--accepted <file>`: `{"by":"…","old":"…","new":"…","cases":"…","newly_missed":1}`, with the names and counts that `--json` shows. For recorded reviews the count is `lost_holes`. It fits that one comparison only.

## Limits

- A version's own code runs here, with an empty home folder, no keys, three programs (node, git, sh) and node's network closed. That keeps honest code apart. It is no cage for code you do not trust.
- Commands in a case are judged, never run. A question counts as answered with yes, to see the rest of the session.
- Whether a writer was independent is their word. The command only finds cases that already stand in a version's code, tests or exams.
- Recorded reviews are taken on trust. The command cannot prove that they were run or judged as written.
- No independent unseen cases exist yet. Until they do, no version can be cleared and nothing here says how well Sentinel protects.
- Stand-in tokens are a guess of four bytes each, on tiny projects. Real reviews read more and cost more.
