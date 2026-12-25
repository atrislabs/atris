# Agents that sign in on their own

`atris login` signs a person in. An agent can sign itself in with an agent
client, so no one has to hand it a login token.

The owner makes the client once. The secret is shown one time, or written to a
private file with `--secret-file`:

```bash
atris agent-client create --name nightly-bot --scopes mcp:workspace:read,x-search --secret-file ./bot.secret
atris agent-client list
atris agent-client rotate <client_id>
atris agent-client revoke <client_id>
```

The agent signs in with the id and the secret file. Its short token renews on
its own; the secret and token are never printed:

```bash
atris login --client-id atc_... --client-secret-file ./bot.secret
```

Or set `ATRIS_CLIENT_ID` plus `ATRIS_CLIENT_SECRET_FILE` (or
`ATRIS_CLIENT_SECRET`) and run `atris login` once. It reads them, no flags
needed, and opens no browser. After that every command renews the token on
its own. `ATRIS_TOKEN`, when set, still wins.
