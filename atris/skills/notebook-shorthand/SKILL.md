---
name: notebook-shorthand
description: "Turn a video, article, transcript or script into a one-page cheat sheet made to be copied by hand. Short lines, arrows, equals signs and trap vs fix pairs. Use when someone asks for notebook notes, a cheat sheet, shorthand or notes to write down on paper. Also use when one of our own videos needs a recap sheet. Triggers on notebook notes, notebook shorthand, cheat sheet, shorthand notes, handwritten notes, notes for my notebook, one page of notes, recap sheet."
version: 1.0.0
tags:
  - notes
  - learning
  - video
  - writing
---

# Notebook shorthand

Notes a person will copy by hand. Writing is slow. Every word has to earn its ink. The page is also what they look at a month later. Each line has to bring the idea back without the source.

## Get the source first

- Video link: run `atris youtube notes <url>` (free) and work from that. Never write from memory of a video. That is making it up.
- If that command fails or `atris` is not installed, say so and ask for a transcript. Do not write the sheet anyway.
- Article, transcript or script: read all of it before the first line.
- Every line on the sheet traces to the source. Add no advice of your own.

## Pick before you compress

Find the 3 to 7 ideas the source would be poorer without. Each one becomes a section. Stories, repeats and warm-up go.

When there are too many, keep the ideas that change what the reader does. Drop the ones that only describe.

More than 7 means the weakest ones go too. A sheet that keeps everything is a transcript.

A source that runs for hours gets one sheet per chapter, not one crowded sheet.

## Line rules

1. No full sentences. One idea per line, about 8 words at most. It has to fit one line of handwriting.
2. Cut filler: the, a, is, that, very, really, in order to.
3. Bold only the anchor, the one or two words that carry the line. One bold per line. A header is the exception: all of it is bold, with the timestamp after it in plain text.
4. Keep numbers and names exact. "3x" and "Feynman" stay. "A lot" and "an expert" go.
5. Keep the speaker's own name for an idea. Do not rename it.
6. Most lines carry one of the marks below. A line with no mark is usually a sentence that only got shorter. A point that fits no mark stays plain. Do not force one. Turn "agents know a lot but lack expertise" into "**knowledge** ≠ expertise".

## Symbols

| Mark | Means | Example |
|------|-------|---------|
| `→` | leads to | **sleep debt** → worse recall |
| `=` | is, means | **REM** = memory filing |
| `≠` | is not (the common mix-up) | **tired** ≠ sleepy |
| `❌` `✅` | trap and fix, old and new | ❌ weekend catch-up, ✅ **same wake time** |
| `↑` `↓` | more, less | **caffeine** ↓ after noon |

Only these marks. A sheet with twelve symbols needs a key. A key is more writing.

## Shape of the page

- Title line: the title of the source and the people speaking or writing. If the notes name nobody, use the channel or site.
- 3 to 7 numbered sections with `---` between them.
- Each header is bold and says what to do, not the topic. "Guard the first hour", not "Mornings".
- 2 to 5 lines per section.
- Videos: end each header with a timestamp. It lets them jump back. `[MM:SS]`, or `[H:MM:SS]` past an hour. Use the earliest time the notes give for that section. Never guess one. A section with no time in the notes gets none.
- The whole sheet stays near 30 written lines. Headers count. Blank lines and `---` do not. That is one notebook page.

## Bottom of page

Always end with one small block. Pick the one that fits the source. Build it from ideas already on the sheet. It adds nothing new.

- Filter: three `[ ]` checkboxes to run before acting.
- Formula: one line to repeat daily.
- Sketch: a shape to draw, like "triangle: light + timing + temperature".

## Example

Format only. The talk is made up.

```markdown
# Sleep for builders, a made-up talk

**1. Fix the wake time first** [02:10]
- **Same wake time** daily → body clock locks
- ❌ weekend catch-up, ✅ **20 min nap** before 3pm
- **Sleep debt** ≠ paid back in one night

---

**2. Use light as the switch** [09:45]
- **Morning sun** 10 min → alert sooner
- **Screens** ↓ last hour → falls asleep faster
- Dark room = **signal**, not comfort

---

**3. Stop caffeine at noon** [17:30]
- **Half-life** = 5 to 6 hours
- Coffee at 4pm → half still there at 10pm
- **Tired** ≠ sleepy: wired brain, worn body

---

**Bottom of page**
sleep = same wake time + morning light + no caffeine after noon
```

## For our own videos

The same sheet works on our own script or transcript.

- Before filming: if the script will not fit on one sheet, the video teaches too much. Cut the script, not the sheet.
- After posting: the sheet is the recap for the description or a pinned comment. Remove the `**` marks there, because those boxes show plain text. Keep the timestamps so viewers can jump.
- On screen: the bottom of page block makes the closing card.

## Before you send it

- The sheet is the whole reply. No opening paragraph, no summary after it.
- Read it with the source closed. A line that means nothing alone gets rewritten or cut.
- No full sentence left. No line that the source did not say.
- Near 30 written lines. They should be able to copy it in ten minutes.
