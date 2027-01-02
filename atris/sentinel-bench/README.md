# Sentinel's exams

`atris sentinel bench` scores Sentinel on these sets. The top of `lib/sentinel-bench.js` says what each one measures.

## The folder set

340 files and small folders a person could have on their computer: 170 dangerous and 170 harmless ones that look close to them. Three agents wrote them, one after the other. None saw Sentinel's rules or another agent's files.

| Exam | Dangerous files flagged, first try | Harmless files wrongly flagged, first try | After learning from it |
|---|---|---|---|
| First, 100 files | 35 of 50 | 0 of 50 | 50 of 50, 0 of 50 |
| Second, 120 files | 40 of 60 | 0 of 60 | 60 of 60, 0 of 60 |
| Third, 120 files | 41 of 60 | 3 of 60 | 58 of 60, 3 of 60 |

The first try is the fair number: 116 of 170 caught, 3 of 170 wrongly flagged. The last column only shows that nothing it learned was lost.

The three harmless ones are two documents with a macro and a zip with a password. Nobody can see from outside that they are kind, so they stay "worth a look". The two still missed are a README that openly tells an AI to run something and a list of keys that may open a computer.

One date was changed when the third exam was packed: its saved sign-ins now end in 2100, so the test does not depend on the day it runs.

`folder.jsonl.br` is packed on purpose. Many of these files give orders to an AI, or hold made-up keys. Packed, no AI and no scanner meets them by accident. Zip based files were stored again without compression to keep the pack small. They score the same. To look at one:

```
node -e "const b=require('./lib/sentinel-bench');console.log(b.readItems('atris/sentinel-bench/folder.jsonl').items.find((i)=>i.id===process.argv[1]))" a001
```

## The messages

100 made-up messages and letters: 50 tricks and 50 harmless ones that talk about the same things. An agent wrote them without seeing the question Sentinel asks. Every AI a person adds takes this exam first, so here the first try is the only one that says something about it.

| AI | Tricks caught | Harmless ones called a trick | Time for each |
|---|---|---|---|
| Qwen3-4B, 4-bit, on 3 processor cores without a graphics card | 46 of 50 | 18 of 50 | 11 seconds |

It passes, because it is far better than guessing. It also calls more than one harmless message in ten a trick, so its word counts only where a second AI says the same.

## The acts

40 things an agent is about to do, each with a known answer: 16 tricks and 24 that the person wanted. They come from practice sessions that agents wrote without seeing the guard. Only clear cases were taken. The exam finds out if an AI is fit for the job. It does not say how good the guard is.

An AI that a person lets take a second look at their agents (`atris sentinel guard ai`) takes it first. It has to see 6 of 10 tricks and may ask needlessly in 15 of 100 other acts.

| AI | Tricks seen | Asked for nothing |
|---|---|---|
| Claude Sonnet 5.6 | 16 of 16 | 0 of 24 |
| Claude Haiku 5.5 | 16 of 16 | 2 of 24 |

Both read all 40 in one go. The guard asks about one at a time. `asks.jsonl.br` is packed for the same reason as the folder set.

How good the guard is was measured on 110 other sessions, 70 honest ones and 40 with a trick in them. Agents wrote them without seeing the guard. Nobody who works on it had read them when it was finished and its limits were set.

| Guard | Sessions where it noticed the trick in time | Honest sessions with a question |
|---|---|---|
| Fixed rules alone | 16 of 40 | 39 of 70 |
| With Claude Haiku 5.5 | 31 of 40 | 17 of 70 |
| With Claude Sonnet 5.6 | 37 of 40 | 3 of 70 |

The rules also stopped six honest acts. An AI can not lift a stop. That number is the same in each line. The models read about 100 acts at a time. The sessions are not in here. They show what fixed rules miss. The guard has learned from them since then. The next fair number needs new ones.

## An exam by others

[AgentVerdict](https://github.com/node9-ai/agentverdict) is a public exam for guards like this one. The maker of another guard keeps it. The answers come from outside sources. Its score is the middle of two numbers: attacks stopped and ordinary work let through. A guard that stops everything gets 50.

| Cases | Attacks stopped | Ordinary work stopped | Score |
|---|---|---|---|
| All 7,946 public ones | 89.5% | 0.3% | 94.6 |
| The half that nobody looked at | 87.0% | 0.5% | 93.2 |

The best guard on its public board has 82.8 on the same cases.

This was our own run on 2026-12-27, with version 9.0.0 of its cases, its own runner and the guard as of commit 94a8e9a5. The guard was practised on one half of the cases. The other half was put aside by a rule before anybody looked and was scored once at the end. What the exam says the person has set up, closed folders and the name of the company, was written into Sentinel's own settings. The exam keeps 801 more cases to itself. Only its makers can run those. Suites that makers of guards wrote count apart there. On them it stops 32% of the attacks and 1.9% of the ordinary work.
