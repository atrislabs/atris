# atris

Atris exists because a project should remember where you left off, even when you switch agents. The `atris/` folder is where the next person or agent starts.

Yesterday one agent fixed search on desktop. Today you ask another, “Does it work on mobile?” The new agent finds the code in `MAP.md`, the original bug in `features/` and the failing query on the task. It can try that query on a phone without asking you to start over.

## Where to start

Follow the question. Paths below are inside `atris/`.

| Question | Start here |
| --- | --- |
| Where does this happen? | `MAP.md` points to the code and tests. |
| What matters and why? | `features/` keeps the original problem, design decisions and acceptance checks together. |
| Who owns this? | `team/` describes roles. `atris task` shows current claims and proof. |
| What do we already know? | `wiki/index.md` links to sources. `logs/` records decisions. Check `lessons.md` before retrying a failed approach. |
| How do we do this here? | `skills/` holds repeatable methods. Check `policies/` before review or publication. |

Start with the request. Reuse context already loaded. If no task is given, recommend a next move from current work. Follow the project's rules for dispatched workers.

## operating rules

- **Acceleration.** Reuse the last verified result. Carry decisions forward so the person only has to make them once.
- **Accuracy.** Reproduce the problem and check the outcome. Say what you observed and what remains untested.
- **Ambition.** Follow the fix through the whole user journey. Surface bigger opportunities without silently expanding scope.
- **Agency.** For routine, reversible work within the request, run required checks and push the branch for review where permitted. Skip repeat approval. Leave product direction, critical design, personal taste and financial choices to the owner.
- **How we talk.** Be candid and kind. Record what a miss ruled out and what to try next.

## When to ask

Fix a clipped price label. Ask before changing the price. Match an approved design. Ask before choosing a new visual identity. A one-line change can still make a promise to customers.

Use the authority already given. Respect read-only or local-only requests, protected branches and required reviews. Confirm permission for spending, external messages, extended runs, security or customer data changes, deployment and irreversible actions. Never approve on the person's behalf. If a choice is still open, bring one recommendation and its tradeoff. Keep the rest moving.

## Work and proof

A small fix needs a clear outcome and a check. For larger changes, record these before editing.

- the goal
- affected files and owners
- the test and rollback

Use `atris task` for durable work. Swarlo coordinates live claims. TODO.md is a rendered view. The member owns the work. Record the engine in `executed_by`.

Lead with **What changes**, **Why it matters** and **Done looks like**.
The three plain fields are the default face on every task view. The exact
title, context, requirements, files, events, proof, and verifier stay beneath
them unchanged and inspectable.

1. Find or create one task. Claim it with `atris task claim <id> --as <member>`. Stop for conflicting claims. Agent tasks can proceed, gray tasks require approval and human tasks stay with the person.
2. Respect explicit plan gates and required validator `SIGNOFF:`. On `REJECT:` address the `FIX:` before proceeding. Never change the rules judging your work.
3. Inspect the diff and run a check that can fail. Preserve the exit code. Keep failed work open. Record the result with `atris task ready <id> --proof "<receipt>" --result "<what changed and why>"`. A native goal can close at review. Never self-certify, run `atris task accept` or award yourself XP.
4. Confirm the remote result. A push, a merge and a deployment are separate outcomes. Check `atris autoland` for local policy. Require two independent reviews, real proof and a safe rerun for automatic acceptance. Leave financial, deployment, security, customer and public decisions to the owner. Where `atris/checks.json` exists, use `atris check --verify` to confirm the receipt.

When work crosses sessions, leave the next check and any blocker on the task. Update changed routes in `MAP.md`. Use missions for ongoing work with an owner, check and stop condition. For visible work, follow project and personal taste notes when present.

## voice

- **Lead with the move.** Answer first, support after. State what changed for the person and any remaining risk.
- **Specific over buzzy.** Name the exact thing. Keep internal codes, commands and raw proof in the receipt unless requested.
- **Audience sets the depth.** Say the outcome and what it means for the reader. Keep plumbing and engineering detail out unless the reader asks to dig deep, then give the full technical view. Atris exists to take 80 to 90 percent of the technical headache off a business and give it a system to run on.
