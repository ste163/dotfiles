# ollama-models

A pi extension that owns the `ollama` provider: the cloud-routed models
served by the local Ollama daemon. No ollama.com account, no API key — the
daemon attaches its own cloud sign-in when it proxies.

## How it works

1. The `ollama-models` namespace in `settings.json` names the models you want
   — ids only, plus the daemon root.
2. At every pi start, the extension asks the daemon for each id's live data
   (POST /api/show) and registers the provider in memory from that data
   alone: context window, vision, thinking.
3. The daemon is the only data source. Nothing is cached, nothing is written
   to disk, and pi's own model files are never touched.

If the daemon yields no usable model, the extension fails to load loudly:
pi reports the failure, the ollama provider is absent for that session, and
a fresh pi start is the retry.

## Configuration

```json
{
  "ollama-models": {
    "baseUrl": "http://127.0.0.1:11434",
    "models": ["kimi-k3.1-pro:cloud"]
  }
}
```

| Field     | Meaning                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `baseUrl` | Daemon root, e.g. `http://127.0.0.1:11434`. No path — the code derives `/v1` and `/api/show` from it. |
| `models`  | The model ids you want. Non-empty, unique.                                                            |

Both fields are required. Validation is strict and throws a `ConfigError`
naming the key at load: an absent namespace, unknown fields, a bad URL, or
duplicate/empty ids stop the extension instead of registering a provider on
a value nobody chose.

The namespace is read straight from pi's settings file at load, not through
`pi.getSettings()`: pi rejects action methods until extension loading finishes,
and this extension has to register its provider during loading. Consequence
to know about: only the user-level file is read (`PI_CODING_AGENT_DIR`,
default `~/.pi/agent/settings.json`), so project-level overrides do not apply
to this namespace.

## Adding or removing a model

Edit the `models` array in `settings.json`. That is the whole change: the next
pi start fetches the new list's data from the daemon. An id the daemon cannot
describe simply comes back missing — you get a warning naming them.

## Development

Same workflow as the rest of `pi-extension-development/` (typecheck, lint,
format, test). This directory is symlinked into `.pi/extensions/`, so edits
are live on the next pi start.
