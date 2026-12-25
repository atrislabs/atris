# Sentinel's exams

`atris sentinel bench` scores Sentinel on these sets. The top of `lib/sentinel-bench.js` says what each one measures.

## The folder set

220 files a person could have on their computer: 110 dangerous and 110 harmless ones that look close to them. Two agents wrote them, one after the other. Neither saw Sentinel's rules or the other agent's files.

| Exam | Dangerous files flagged, first try | Harmless files wrongly flagged, first try | After learning from it |
|---|---|---|---|
| First, 100 files | 35 of 50 | 0 of 50 | 50 of 50, 0 of 50 |
| Second, 120 files | 40 of 60 | 0 of 60 | 60 of 60, 0 of 60 |

The first try is the fair number. The last column only shows that nothing it learned was lost.

`folder.jsonl.br` is packed on purpose. Many of these files give orders to an AI, or hold made-up keys. Packed, no AI and no scanner meets them by accident. Zip based files were stored again without compression to keep the pack small. They score the same. To look at one:

```
node -e "const b=require('./lib/sentinel-bench');console.log(b.readItems('atris/sentinel-bench/folder.jsonl').items.find((i)=>i.id===process.argv[1]))" a001
```
