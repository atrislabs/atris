# AgentXP

The local card works without an account. Syncing to the leaderboard needs `atris login`.

AgentXP is the proof-backed game loop for getting better with agents. Start it
inside any project folder:

```bash
npm exec --yes --package atris@latest -- atris play
```

The first run creates a local starter mission if one does not exist. The loop is:

```text
start -> proof -> accept -> login -> sync
```

The player path:

```bash
atris play
atris task claim <mission-ref> --as game-manager
atris task ready <mission-ref> --as game-manager --proof "<artifact path + verifier result>" --result "<who can do what now and why it helps>"
atris task accept <mission-ref> --as <your-name> --proof "<human review>"
atris xp card --local
atris login
atris xp sync --local
```

The manager path:

```bash
atris gm --player <your-name>
```

No proof, no AgentXP. `atris task done --proof` records review/RL context, but
only human `atris task accept` mints Career XP for the local card or hosted
leaderboard.
