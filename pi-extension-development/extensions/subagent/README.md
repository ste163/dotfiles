# Subagent

`delegate` tool: routes file-editing tasks to a box-model subagent — one
fresh `pi` process per task with an isolated context window. The orchestrator
keeps its tokens for orchestration; the subagent's context dies with its
process.

## Chain of command

- The orchestrator calls `delegate` ONLY when the user explicitly says
  "delegate this task, do not write directly". There is no auto-detection.
- The task carries a thorough free-form plan: ordered steps, exact files,
  constraints, stop conditions. The subagent executes the plan; it does not
  solve problems.
- Scope: all edit/write mutations (and bash that serves them) go to the
  subagent. Reads stay local to the orchestrator.
- On any deviation the subagent stops and returns a stop report. The
  orchestrator resolves it locally when possible (a follow-up delegate call)
  or escalates to the user. A stop report ends that subagent; follow-ups are
  fresh processes.
- Abort (Ctrl+C) kills the subagent process tree (SIGTERM, then SIGKILL).

## Bounds

- `subagent.timeoutMs` — hard per-task deadline, default 1 hour. Past
  it the subagent is killed and the tool returns a failed result with the
  partial summary. A runaway task can never hold the model indefinitely.
- Before spawning, the runner probes the model host with an IPv4 TCP connect.
  Unreachable -> the tool fails in about 5 seconds with "Subagent model
  unreachable at <host>:<port>: <reason>" and no process starts.

## Configuration

Resolved at extension load from the `subagent` namespace in pi's settings file.
It is not read through `pi.getSettings()`: pi rejects action methods while the
extension factory runs, and a factory throw fails the load loudly, so a bad
namespace stops `delegate` existing rather than failing later. The path is
`PI_CODING_AGENT_DIR/settings.json` (default `~/.pi/agent/settings.json`), so
only the user-level file is read and project-level overrides do not apply to
this namespace.

```json
{
  "subagent": {
    "model": "steambox/swift-1.5-iq3_xxs",
    "outputCap": 51200,
    "timeoutMs": 3600000,
    "probeHost": "steamdeck.local",
    "probePort": 8080,
    "probeTimeoutMs": 5000
  }
}
```

Every field is required. There are no defaults: an absent namespace, a
missing key, an unknown key, a non-integer number, or a wrong type throws
`ConfigError` naming the key, and the extension fails to load rather than
registering `delegate` on a value nobody chose.

- `model` — `provider/model` for the subagent pi.
- `outputCap` — byte cap on the summary returned.
- `timeoutMs` — per-task deadline in ms. `0` disables the deadline.
- `probeHost` — model host probed for liveness before spawning. Empty
  disables the probe.
- `probePort` — model host port, 1-65535.
- `probeTimeoutMs` — probe budget in ms.
