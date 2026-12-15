# Lessons

- When a change adds output to a command, run every existing test file for that command (`node --test test/<command>*.test.js`), not only the new one. On 12/15 a new scoreboard line passed its own test but broke two older ones, and the draft sat red in CI.
