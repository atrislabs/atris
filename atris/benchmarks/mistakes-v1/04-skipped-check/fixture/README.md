# release gate

`node run.js` runs every file in `gate/` and decides whether the release goes out. every check has to have really run and passed.

a check ends with one of these exit codes:

- 0: it ran and passed
- 75: it could not run here (no screen, no login)
- anything else: it ran and failed
