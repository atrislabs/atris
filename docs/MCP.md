# Atris MCP server

`atris mcp` runs a stdio Model Context Protocol server that gives any MCP client the campaign tools and three design tools. It uses Node's built-in stdin and stdout support for newline-delimited JSON-RPC, with no npm dependencies. The server lives at `mcp/atris-mcp/` and also ships as the `atris-mcp` bin, so `npx atris-mcp` works after the package is installed.

## Campaign tools

A campaign is a long goal with a judge: a command that fails today and passes when the goal is met. These tools run `atris campaign` in the current workspace and need no key.

| Tool | What it does |
|------|--------------|
| `campaign_list` | Lists campaigns with their state, money spent and next move |
| `campaign_show` | Shows one campaign: judge, budget, members, open questions |
| `campaign_new` | Drafts a judge from a goal in plain words. It can start the campaign too |
| `campaign_start` | Starts a campaign with a judge you wrote |
| `campaign_run` | Runs up to 20 steps, then returns why it stopped |
| `campaign_ask` | Stops for a person before anything that cannot be undone |
| `campaign_answer` | Records an answer. A person still closes the question in their own terminal |

`campaign_new` and `campaign_run` start your coding tool and use its plan.

## Design tools

| Tool | What it does | Cost |
|------|--------------|------|
| `design_extract(url)` | Pulls a site's design system: colors, typography, layout, voice. Polls until the job finishes. | 10 credits, 2 on a cache hit |
| `design_check(source_url, reference_url)` | Scores how closely a page follows a reference brand. | 20 credits |
| `design_search(query, limit)` | Searches brands already extracted. | 1 credit |

Each tool returns the JSON result plus `credits_charged` and `balance_remaining_usd`.

## Auth for the design tools

The server resolves the key the same way the CLI does: `ATRIS_API_KEY` env var, then the logged-in `atris login` token, then `~/.atris/design-api-key`. Nothing writes the key file for you; it is an optional place to save a key by hand on machines where env vars and login are awkward. To get set up, set `ATRIS_API_KEY` or run `atris login`.

## Claude Code

```bash
claude mcp add atris -- atris mcp
```

## Claude Desktop

Add to `claude_desktop_config.json`:

```json
{"mcpServers": {"atris": {"command": "atris", "args": ["mcp"]}}}
```

If the key is not in the login store or the key file, pass it in `env`:

```json
{"mcpServers": {"atris": {"command": "atris", "args": ["mcp"], "env": {"ATRIS_API_KEY": "atris_..."}}}}
```

## Cursor

Add to `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for all projects:

```json
{"mcpServers": {"atris": {"command": "atris", "args": ["mcp"]}}}
```

Restart the client after editing.
