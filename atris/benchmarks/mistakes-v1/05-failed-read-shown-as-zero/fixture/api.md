# reading the balance

`await read()` answers like the server does: `{ status, body }`.

- status 200, body `{ "credits": 1250 }`: the balance. new accounts have 0.
- status 200, body `{ "error": "account not found" }`: older accounts that were never moved over
- status 5xx, body `null`: the server is down

it throws when there is no network.
