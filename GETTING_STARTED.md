# Getting started with Atris

Atris adds a folder to your project that every coding agent reads before it works. Your next session starts where the last one stopped.

You need Node.js 22.13 or newer, a project in git and a coding tool that is signed in, such as Claude Code or Codex. You do not need an Atris account to start.

## Set up

```bash
npm install -g atris
cd your-project
atris init
```

Then run the commit command `atris init` prints. It holds only the setup files, not your unsaved work. In a repo with no commits yet, init makes the commit for you.

You get an `atris/` folder:

```
atris/
├── MAP.md          where things live, by file and line
├── TODO.md         the task list, easy to read
├── PERSONA.md      how the agent talks to you
├── lessons.md      what went wrong and what worked
├── logs/           daily journal
├── wiki/           what the team learned
└── team/           agent roles
```

## Your first result

`atris init` leaves one task ready: map this folder. Open your coding tool here and say:

```
Claim the first atris task, map this project, commit the map, then mark the task ready with a check.
```

When it is done, run `atris`. It says the task is waiting for your ok and prints the `atris task accept` line. Read `atris/MAP.md` first, then run that line.

## Ask for something you want

Say it to your coding tool in plain words, or start it from the terminal:

```bash
atris "add dark mode to the settings page"
```

Atris starts your coding tool on it, checks the result and leaves it for you to approve. If the map job above is not done yet, it saves your words and prints the command to run instead. For a thought you do not want to start yet:

```bash
atris log "maybe add dark mode later"
```

## Let it work on its own

One goal, then stop:

```bash
atris run "add dark mode to the settings page" --engine claude
```

Keep going until you say stop:

```bash
atris autopilot --yes --engine claude
atris autopilot stop
```

`--engine claude` uses your own Claude Code. `--engine codex` uses Codex. Without it, both commands use Atris 2 if you ran `atris login`, or a coding tool on this computer if you did not. They use your plan with that tool and do not ask at each step. Try one goal first.

For bigger work, say `/endgame` in Claude Code. It picks what done looks like from your notes and writes the steps to `atris/TODO.md`. Then ask for them one at a time.

## Key commands

```
atris                      where things stand and the next step
atris task list            open work
atris task accept <id>     your yes on finished work
atris log "<note>"         add to today's journal
atris recap --share        finished work, ready to paste anywhere
atris clean                find broken map links and stale pages
atris doctor               check this computer
atris upgrade              get the newest atris
```

## How it improves over time

Finished work carries a check that passed or failed. Lessons go in `atris/lessons.md`. What the team learned goes in `atris/wiki/`. Every new session reads them. The next job starts with more to go on.

## Need help?

- Issues: https://github.com/atrislabs/atris/issues
- Source: https://github.com/atrislabs/atris
