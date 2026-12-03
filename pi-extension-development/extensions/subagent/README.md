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

- `SUBAGENT_TIMEOUT_MS` — hard per-task deadline, default 30 minutes. Past
  it the subagent is killed and the tool returns a failed result with the
  partial summary. A runaway task can never hold the model indefinitely.
- Before spawning, the runner probes the model host with an IPv4 TCP connect.
  Unreachable -> the tool fails in about 5 seconds with "Subagent model
  unreachable at <host>:<port>: <reason>" and no process starts.

## Configuration

Env-driven, read at load time:

- `SUBAGENT_MODEL` — `provider/model` for the subagent pi, default
  `steambox/swift-1.5-iq3_xxs`.
- `SUBAGENT_OUTPUT_CAP` — byte cap on the summary returned, default 50 KiB.
- `SUBAGENT_TIMEOUT_MS` — per-task deadline in ms, default 1800000.
- `SUBAGENT_PROBE_HOST` — model host probed for liveness before spawning,
  default `steamdeck.local`. Empty disables the probe.
- `SUBAGENT_PROBE_PORT` — model host port, default 8080.
- `SUBAGENT_PROBE_TIMEOUT_MS` — probe budget in ms, default 5000.

## Coverage

100% line/branch/function coverage. The remaining tests were written by the
delegated agent itself as its first dogfood task.
