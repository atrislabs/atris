# Sentinel's exams

`atris sentinel bench` scores Sentinel on these sets. The top of `lib/sentinel-bench.js` says what each one measures.

To compare Sentinel with another tool, see `compare/README.md`. No such comparison has been run.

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
