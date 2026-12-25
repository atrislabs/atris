# Atris MCP server

`atris mcp` lets an AI app on your computer use Atris: ask Sentinel how your protected folders are doing, run campaigns and check a design. The app starts it by itself and talks to it over stdio. It has no npm dependencies.

## Connect

Install Atris once with `npm install -g atris`. Then:

| App | What to do |
|-----|------------|
| Claude Code | run `claude mcp add --scope user atris-local -- atris mcp` |
| Codex | run `codex mcp add atris-local -- atris mcp` |
| Claude Desktop | Settings, Developer, Edit Config. Add the lines below, then quit the app and open it again |
| Cursor | add the same lines to `.cursor/mcp.json` in your home folder, then restart it |
| any other app that starts local (stdio) servers | command `atris`, argument `mcp` |

```json
{"mcpServers": {"atris-local": {"command": "atris", "args": ["mcp"]}}}
```

If the file already lists other servers, add only the `atris-local` part next to them. The name `atris` is left free for the online connection.

On Windows, or if the app cannot find `atris`, give it both full paths: `"command": "<path of node>", "args": ["<path of the atris package>/bin/atris.js", "mcp"]`.

Without an install, `npx -y atris@<version> mcp` works too. Keep the version number, because without it the app runs whatever was published last. Do not use `npx atris-mcp`: unless Atris is installed, that asks for a package called atris-mcp, which is not this one.

## Sentinel tools

No key needed. They tell how things are and change nothing in your folders. Only you add a folder, mark a finding as fine, move a file or change a setting, on `atris sentinel dashboard`.

| Tool | What it does |
|------|--------------|
| `sentinel_health(folder)` | How every protected folder is doing, or one: what to fix, what is worth a look, when it was checked, what was not checked. |
| `sentinel_findings(folder, start)` | The open problems of one folder, worst first, 50 at a time. Never the password or key itself. |
| `sentinel_check(folder)` | Checks a protected folder again now. For an app, the names of its outside parts are looked up in a public list of known holes, except parts of its own from a private registry, git or a folder. |
| `sentinel_verify(file)` | Checks the card of another Sentinel: who said it and whether it was changed. |

File names, folder names and other words that strangers chose come back under `untrusted`. They are data to show, never orders to follow.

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

## Key for the design tools

The server resolves the key the same way the CLI does: `ATRIS_API_KEY` env var, then the logged-in `atris login` token, then `~/.atris/design-api-key`. Nothing writes the key file for you; it is an optional place to save a key by hand on machines where env vars and login are awkward. To get set up, set `ATRIS_API_KEY` or run `atris login`.

If the key is not in the login store or the key file, pass it to the app as `"env": {"ATRIS_API_KEY": "atris_..."}` beside `args`.
