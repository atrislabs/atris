# Atris roadmap: mission run to Valhalla

The goals the Atris CLI is built toward, and what comes next.

## What we seek

The product, deep down, is the collapse of the distance between wanting and having.
You feel something at 3am, you say it badly, and a machine takes custody of it,
makes it falsifiable, and works it until it exists or you get one honest sentence
about why not. The product is kept promises at machine speed.

The desire under every stage below: the day the loop closes without the founder
inside it. Not because he leaves, but because his job upgrades from operator to
source of wants. Taste becomes sufficient.

The unit of progress is the receipt. First tests pass and changes land. Then a
person's day runs itself, in plain English, with nothing sent back. Then something
real changes for someone who has never met us.

## The one goal

`atris mission run "<intent>"` becomes the dream product: one command turns messy intent into a visible mission, a functional team, a proof-backed change, a human-readable landing, and the next move. The loop keeps going until the product is obviously useful, tasteful, and self-improving, with no stale proof and no slop in durable memory.

The horizon: this loop gets strong enough that a lab can point it at cancer research and a founder can point it at building a billion-dollar company, and it just runs.

The near horizon: anyone with a want can be set up in one sitting. `atris meet`
interviews them, their folder appears, and the loop starts on what they asked for.

## Three jobs (everything fits under these)

1. Draw out clarity (the front door, the real magic)
   - interview the user for style and how they work
   - interactive modes that move 1 or 2 ideas at a time so you stay in flow (writing, feature ideas)
   - payoff: once the human is clear, agents can prompt themselves well, and that is what lets it self-improve

2. Set up anything fast
   - messy input becomes a working setup
   - integrations on demand; if one does not exist, build it on the spot

3. Run the loop
   - overnight, local-fast (ax / atris2 + local models) and on cloud computers
   - recursively self-improving, provably
   - the blocks are the output: card, reel, deck, site, plus weekly reports and data answers; saved local or cloud, the atris way

## Valhalla gates

1. One command, zero confusion: `atris mission run "<intent>"` starts or resumes the right loop, mirrors the visible goal, attaches task context, and prints Landing / Changed / Proof / Next.
2. Roadmap-fed autonomy: when inbox and tasks are empty, the loop pulls from this roadmap, not from stale TODO markdown or random housekeeping.
3. Proof economy: every done state has a fresh verifier, every review lane item is accepted or sent back, and stale receipts cannot land.
4. No-slop interface: operator output is short, human-readable, and free of runner plumbing unless debugging is requested.
5. Dream-product surface: the operator can see active mission, current blocker, next action, proof, and accept/revise in one glance.
6. Durable cloud loop: the same mission spine runs on a local checkout or a remote computer without changing product semantics.
7. Self-improving taste: scorecards change future behavior; low-value loops, stale docs, and cosmetic grind get killed automatically.

## Non-negotiable, cross-cutting

- productive language, zero jargon. we read the agent so the human does not. this is the product.
- Fable-ready: a strong model should drive this repo and 10x it. clean map, tight loop, no sprawl.
- phenomenal terminal UX. people live in an agentic chat, an IDE terminal, or tmux. mission must feel great there.
- onboarding that is alive, not a static MAP/TODO wall: show the 3 next moves, human approves or kills, it suggests. seed of proactiveness.
- multiplayer, when the base is solid.

## The plan, finalized 2026-10-26

Each item has a done check that someone other than the worker runs.

1. **A newcomer gets a useful answer alone.** Someone who is not an engineer goes
   from install to one finished task without help. Done: a recording under 15
   minutes, plus a weekly run of the same steps on a clean machine.
2. **Pick the orb's model.** The orb page lists every model signed in on this
   computer, saved per project, and falls back if the pick fails.
3. **See every loop.** One card shows every mission and member running, what each
   landed last and what each is stuck on. Done: it matches the mission log and task
   list line for line.
4. **Finish the proof rule.** Test the parts on mocks and self-grading, and keep
   each part only if blind runs show it cuts the bad behavior.
5. **Green on the first try.** 20 CI runs in a row pass, with checks as strict as
   today.
6. **One clean queue.** Each theme is filed once, and every change older than 7 days
   is merged or closed with a reason.
7. **A night with no revisions.** Overnight work lands itself and holds up. Done:
   at least 10 landings in one night, each with proof, checked by a second model.

Later: the same loop on a cloud computer, multiplayer, and voice on the orb.

## The blocks plan

A capability becomes a pack: one markdown file (name, metric, questions, mission
template, check, schedule) that compiles into a page, an intake, a loop and
receipts. Packs are written, not built. Every claim traces to a check that did not
do the work.

The seven blocks (each kills a class of repeated code):
1. receipt block: one receipt schema rendering to card / page section / email
   line / morning card
2. verifier block: typed verifier (command OR adapter query + predicate,
   currency label, freshness rule) replacing shell strings
3. intake block: generic interview engine driven by question packs as data
   (meet, theme create, wish drill collapse into configs)
4. adapter block: one read-only contract for external surfaces,
   ask(question) -> rows + provenance
5. cadence block: schedule + condition + escalation + TTL (pulse, day loop,
   outreach follow-ups, close TTLs collapse into configs)
6. policy gate: no-send / human-accept / scope limits, embedded in the
   compiler, not optional
7. compile contract (keystone): manifest -> surfaces, golden fixture test,
   proven by a stranger-run receipt

Order: receipt, verifier and intake first, then adapter, cadence, policy gate and the
compile contract. Packs come after the compiler works.

## Leash (current)

Reviewed and green work merges and releases without asking (standing yes from
Keshav, 2026-10-22). Spending, sending to people, and anything public outside npm
still wait for Keshav. Every commit says what changed in plain English.
