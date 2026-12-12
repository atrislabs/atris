# Taste lead handoff

Last updated 2026-12-11. Start here.

## The goal

The owner asked on 2026-12-11: "i want this to be our design style forever like if we ever one shot any type of design our engineers (agents) just know how to do it ... even cheap models can be good ... lets solve design once and for all".

Done looks like: a cheap model in one pass on any kind of design job. The owner keeps the result without changes.

## What shipped (all on master)

- `atris taste learn <url>` measures a live site and starts a canvas (a look rebuilt in code). `--finish` has a worker fill it in. The old name `extract` still works until 4.0.
- `atris taste remix <a> <b> [--recipe "..."]` mixes saved looks into a new canvas. Default recipe: sizes and layout from the first, colour and depth from the second.
- `atris taste make <canvas> "<about>" [--words "..."]` designs three pages in a look, each a different shape, each worker shown pictures of its page and asked to improve it twice.
- `atris taste open`, `show`, `list [words]`, `use`, `match`, `canvases`, `check`.
- The design guide `atris/skills/design/SKILL.md` 4.0.0: eight-step method, depth moves, app screen rules, Never list. Details moved to `interface.md` and every typed lesson to `lessons.md`.

## What the tests showed

- The owner rejected the first test pages: "too much text less differences ... the visual depth". The cause was the brief, not the looks: wordy copy, one layout forced on all versions, alike parent looks and a weak worker.
- Pages built with the method (few words, a named shape, depth on purpose, look at your own picture) were loved: "damn i fucking love these designs". Copies are in the owner's taste folder under `loved/2026-12-11-learn-any-look/`.
- Old guide against new guide on the cheapest model, four jobs (landing page, app screen, talk slide, overdue customer table): the new guide gave fewer words, one thing in charge and layers each time. The owner saw round one. He has not judged round two.
- In round two every new-guide page picked a cream ground, a rust button and a serif headline over sans. These are now in the Never list, not yet retested.
- `taste make` with the strongest model clearly beat the everyday design worker on the same look and words, as read by the agent, not yet by the owner.

Test pages, pictures and the side by side sheets are kept in `~/.atris/taste/lab/2026-12-11/` (`design-guide-test/compare.html`, `compare2.html`, `make-command-test/compare.html`).

## Open, in order

1. Show the owner round two and the make sheet. Write his words into his taste files.
2. Retest the three new bans on the cheapest model. Then test job kinds not yet tried: a deck of several slides, a card, a chart screen, a settings screen.
3. Turn the Never lines a machine can see into `atris slop` checks. About half have none yet. Keep "quiet" and "real" a judgment call, since a word scan would flag "real time".
4. Teach `atris taste match` to read piece colours, sizes and spacing, not only the canvas root values.
5. Decide which worker designs by default. Today it is the roster's ui edits worker (Opus at low effort). The owner's routing puts design with Fable. That choice is his.
6. Smaller: `taste open` is untested off Mac, word search skips two-letter words, a three-look remix has only been run on stubs, canvases carry colour and type better than layers and scale.

## Rules that bit

- Never say "do not open a browser window" in a test brief. Cheap models read it as "do not take pictures" and skip the look step. Say the hidden picture tool is allowed.
- Read the owner's taste files before writing any brief. Give each version its own named shape. Words on a first screen: brand, one headline, one button.
- Briefs to builders forbid publish, deploy, upload, send, commit and push by name.
