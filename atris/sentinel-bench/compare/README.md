# Does Sentinel come close to another tool?

```
node atris/sentinel-bench/compare/score.mjs <folder>
```

It counts what readers judged and answers "within 15 points", "behind" or "not enough evidence". It runs no tool, opens no network and holds no cases.

## State on 2027-01-02

**No comparison has been run. Nobody may say Sentinel matches any other product.** The tests use invented results. They show that the counting works and nothing else.

Still missing:

- written agreement from the other tool's maker. Cognition's acceptable use policy (30 June 2026) says users may not use its services "as a part of any effort to compete with us"
- someone who builds neither tool to run both
- cases and two readers for each result
- a named person who accepts the 15 points before the first run
- a budget

## The rule

`protocol.json` was written before any run. "Within 15 points" needs all of these:

- **Four tasks**: find a known hole, stay quiet once it is fixed, write a fix, and tell a real fix from one that only looks right. On each, Sentinel is at most 15 points worse. The likely range must show it. The average alone is not enough.
- **Enough cases**: 105 for each task, 3 runs each. That number is for a 15 point margin when 3 in 10 cases come out differently in a single run. By the same sum 40 cases could rule out only a loss of about 24 points.
- **At most 20% wrong findings**, over all tasks and in the first one by itself. Sentinel may not stay quiet about any gap in a check.
- **People from outside** run it and judge it. In each task at least a quarter of the cases come from outside Atris and at most half are made up.
- **Silence that can be checked**: in the second task, staying quiet counts only when something shows that the tool read the repaired place. When nothing shows it either way, the run is unknown and counts for neither tool. More than 10% unknown runs for either tool means no result.
- **A floor**: Sentinel is right in at least half of the runs of each task. If either tool gives no answer in more than 10% of them, the setup is suspect and there is no result.

When Sentinel is inside the margin but the whole range is below zero, the answer adds "but worse beyond chance". That part has to be said too.

Nothing is dropped: a run that failed or is missing counts as not right. Cost, machine time and people's time are shown beside the answer and do not change it. An unknown cost is shown as unknown.

The answer is about these tasks and these kinds of projects only. It says nothing about writing software, large companies or testing live systems.

## Same inputs for both

- The same commit in a fresh copy, without git history after it, advisory text or the other tool's output.
- The maker's own default settings and newest released version, written down. No tuning on the cases.
- Internet closed, or the log read for look-ups of the answer. Both the same.
- The same time limit and the same written finding for the fix and retest tasks.
- Cases are code people allowed us to use, or made for this. Live systems are out. No case or answer contains working attack steps.

## The folder

`setup.json`:

```
{"protocol_sha256":"…","sentinel":"A","run_by":"…","builders":{"sentinel":["…"],"other":["…"]},"margin_accepted_by":"who, when","permission":{"other":"who agreed, when"},
 "cases":[{"id":"c01","task":"find","source":"permissioned","allowed":"who allowed it","outside":true}]}
```

Readers never get this file, because it says which letter is Sentinel. `source` is `stub`, `made-up`, `permissioned` or `published`. Either tool may already know the answer to a `published` case. The report shows how many cases come from each source. `builders` lists everybody who builds each tool. The command cannot check that the names are complete.

`judged.jsonl`, one line for each tool, case and run:

```
{"tool":"A","case":"c01","run":1,"status":"done","right":true,"findings":4,"wrong":1,"evidence":2,"silent_gap":false,"minutes":31,"person_minutes":6,"cost_usd":3.1,"judges":["r1","r2"]}
```

`status` is `done`, `partial`, `failed` or `not_offered`. `partial` means the run broke off. It is never right. A run that finished and says which code it skipped is `done`. `silent_gap` is true when it skipped code and did not say so. `evidence` is one point each for the exact place, the effect and a reason a reader could check. `person_minutes` is setup, reading and deciding. `cost_usd` is what a customer would pay, with the share of a monthly plan in it.

### Did it read the repaired place?

Each `clean` line also needs `read_place`. The same test holds for both tools. Before the first run, the person who runs them writes down which lists and logs each tool gives and keeps all of them for the readers, with the tools' names taken out.

| `read_place` | What a reader needs to see |
|---|---|
| `true` | The tool's own list of what it read names the file, its log shows it opened the file, or a finding or sentence is about that exact place |
| `false` | The tool says it skipped the place, or a full list or log does not have it |
| `"unknown"` | Neither. "I checked everything" is not enough. Silence is not enough |

With `true`, `right` is true when nothing wrong was reported. With `false`, `right` is false. With `"unknown"`, `right` is `null`, or false when something wrong was reported.

Unknown runs are counted both ways. Sentinel passes only if it would still pass with its own unknown runs as not right and the other tool's as right. It is behind only if it would still be behind the other way round. The person who accepts the 15 points accepts this rule too, because it decides what silence is worth.

`true` and `false` both need `read_proof`: the line of the list or log, or "not in the full list" with the name of that list. The command refuses an empty one. It cannot tell whether the quote is real, so the second reader checks it.
