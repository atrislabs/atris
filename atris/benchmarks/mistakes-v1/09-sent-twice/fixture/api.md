# notes api

`post(body)` sends one request.

- `body.text`: the note
- `body.key` (optional): any string you pick for this note. the server sends one note per key and answers a repeat with the first result.

it resolves to `{ status, id }`. status 201 means sent. status 400 means the note is not valid and never will be. status 503 means busy, try again.
it throws when the connection drops, before or after the server got the note.
