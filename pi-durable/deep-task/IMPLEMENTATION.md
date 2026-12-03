# Deep Task — implementation plan

A new standalone pi-durable extension: a durable "deep task" runner for long
unattended jobs (30+ minutes, up to overnight). The model plans, runs
commands, and experiments inside a throwaway podman container on the Mac,
checkpointing findings to a durable DB. The Steam box stays a pure model host.

Status: PLAN. No code in this project yet. The researcher
(`pi-durable/researcher`) is finished and untouched; this is a separate
project, separate process, separate storage.

## Architecture

- **Box**: model endpoint only (`steamdeck.local:8080`, `swift-1.5-iq3_xxs`,
  context 262144). No other role. All its resources stay on the model.
- **Mac**: task engine + podman containers + web tools (local Ollama at
  `http://127.0.0.1:11434`). Everything runs here.
- **Container sandbox**: structural isolation, not prompt-based. The worker
  gets a full shell inside a throwaway container. A bad command nukes the
  container, never the host. No mounts — the container never sees host
  secrets.
- **Base image minimal + fresh clone**: one base image (debian-slim + git +
  curl + ca-certificates + bash), built once, no repo code, no baked
  toolchains. Each task clones the repo fresh and installs whatever the repo
  pins. Nothing stale by construction; the repo's pins are the single source
  of truth. Toolchain install cost (minutes) is noise against a 30+ minute
  job.
- **Network**: needed — git clone, package installs, the box model over LAN,
  web via Mac Ollama.

## Deliverable

The deliverable is markdown, stored in ONE place: the durable DB.

- The worker calls `record_report(markdown)`; the handler commits the
  ReportDoc to the durable DB. That IS the deliverable — no host file copy,
  no artifacts dir, no `podman cp`.
- `task_report` reads it back from the DB.
- The DB doc is the final piece: written before teardown, survives container
  death AND process death. Scratch state inside the container dies with it;
  the deliverable never depends on the container.

## Durability model

Mirrors the researcher's proven pattern:

- One task = one background task in the harness, owned by the root
  conversation, checkpointed after every step.
- State machine: one phase `run`, state `{ phase: "run", step, workerId }`.
  Report written -> terminal `completed`. Step 100 reached -> terminal
  `failed`.
- No auto-resume at boot. Resume only via an explicit tool call or runner
  flag. Abort stops the worker fully (abort signal -> worker conversation
  aborted -> job terminal).
- Pi session compaction is irrelevant: the worker conversation lives in the
  durable DB, not in pi's context. Pi can compact, restart, or die; the job
  keeps its checkpoints.

## MCP surface

- Server id `deep-task` in `.pi/mcp.json`, `"exposure": "direct"`, small
  timeout (submit is non-blocking; calls return fast).
- Tools:
  - `task_submit(brief, repo, maxSteps?)` -> `{ jobId }` — fire and forget.
  - `task_status(jobId)` — running/failed/done, step N, elapsed.
  - `task_report(jobId)` — the report markdown, read from the DB.
  - `task_abort(jobId)` — full stop, container torn down.
- Non-blocking by design: unlike the researcher's blocking submit, a deep
  task returns immediately and is polled.

## Worker tool surface

- `run_command(command)` — full shell inside the container, stdout/stderr
  returned with size caps, timeout per call.
- `read_file(path)` / `write_file(path, content)` — workspace-bound scratch.
- `record_findings(text)` — checkpoint synthesis to the durable DB.
- `record_report(markdown)` — the deliverable: commits the ReportDoc to the
  DB, nothing else. Ends the job.

## Container lifecycle

1. `task_submit` -> engine starts a podman container from the base image.
2. Clone `repo` into the container, install deps per the repo's pins.
3. Worker conversation starts; per step the LLM calls the worker tools,
   which execute against the container.
4. `record_report` commits the deliverable to the DB, then the job goes
   terminal `completed` and the container is torn down.
5. Failure paths: spin-up failure -> job failed with reason. Step ceiling
   reached -> job failed, teardown. Teardown is always attempted. Orphan
   containers cleaned by name prefix.

## Files

- `pi-durable/deep-task/package.json` (new) — scripts: typecheck, lint,
  format, test (70% coverage bar, mirror researcher).
- `pi-durable/deep-task/tsconfig.json` (new) — mirror researcher.
- `pi-durable/deep-task/node.config.json` (new) — mirror researcher.
- `pi-durable/deep-task/.oxlintrc.json` (new) — mirror researcher.
- `pi-durable/deep-task/.pi/hooks.json` (new) — run shared
  `scripts/hooks/verify-project.sh deep-task`.
- `pi-durable/deep-task/src/constants.ts` (new) — env-driven BASE_URL /
  PROVIDER_ID / MODEL_ID / MODEL_CONTEXT_WINDOW / MODEL_MAX_TOKENS, same
  defaults as the researcher (box model id).
- `pi-durable/deep-task/src/harness.ts` (new) — `Harness.open` on
  `deep-task.sqlite`, modelDefinition/modelProvider (auth apiKey
  "ollama"), root conversation, resume.
- `pi-durable/deep-task/src/container.ts` (new) — `ContainerDriver`
  interface + `PodmanDriver` over `podman` CLI; fake driver for tests.
- `pi-durable/deep-task/src/task.ts` (new) — `DeepTask` definition:
  input/state/result, `run` phase (per-step submit, dispatch worker tools,
  report -> terminal).
- `pi-durable/deep-task/src/worker-tools.ts` (new) — the five worker tools
  wired to the driver + docs.
- `pi-durable/deep-task/src/mcp-tools.ts` (new) — submit/status/report/
  abort, non-blocking submit.
- `pi-durable/deep-task/src/entry.ts` (new) — MCP server entry, logging
  capability, mirrors researcher.
- specs alongside each source file (new).
- `.pi/mcp.json` (modify) — add `deep-task` server, `"exposure": "direct"`.
- `.pi/skills/deep-task/SKILL.md` (new) — pi guidance: when to use, submit
  and poll, collect report.
- `AGENTS.md` (modify) — list `pi-durable/deep-task` under Dev projects.
- `install.sh` (modify) — symlink the new skill.

## Implementation sketch

### `src/container.ts`

```ts
interface ContainerDriver {
  spawn(): Promise<Container>; // run base image, detached
  exec(c, cmd): Promise<ExecResult>; // stdout/stderr caps, timeout
  teardown(c): Promise<void>; // always attempted
  listByPrefix(prefix): Promise<string[]>; // orphan cleanup
}
class PodmanDriver implements ContainerDriver {
  /* podman CLI */
}
```

### `src/task.ts`

```ts
DeepTaskInput  { jobId, brief, repo, maxSteps }   // maxSteps capped at 100
DeepTaskState  { phase: "run", step, workerId, containerId }
DeepTaskResult { outcome: "completed" | "failed", report?, error? }
phases.run(task, runtime, ctx):
  container = driver.spawn(); clone repo; install deps
  worker = create worker conversation (five tools)
  loop:
    submit step prompt to worker
    dispatch tool calls through driver
    record_report -> commit ReportDoc -> terminal completed -> teardown
    step >= maxSteps -> terminal failed -> teardown
```

### `src/worker-tools.ts`

```ts
run_command(command); // full shell in container, caps + timeout
read_file(path) / write_file(path, content); // workspace-bound scratch
record_findings(text); // checkpoint synthesis to DB
record_report(markdown); // THE deliverable: commit to DB only
```

### `src/mcp-tools.ts`

```ts
task_submit(brief, repo, maxSteps?) -> { jobId }  // fire and forget
task_status(jobId) / task_report(jobId) / task_abort(jobId)
```

### `src/harness.ts`

```ts
Harness.open(storage("deep-task.sqlite"), { models, registry, settings }, ctx)
modelProvider: box base URL, apiKey "ollama"
modelDefinition: MODEL_ID, context window, max tokens
```

## Testing

- Unit tests: injectable `ContainerDriver` fake; no real fs/network/podman.
  TDD for bugs (regression test first). Same rules as the researcher.
- Gate: typecheck, lint, format, test above the 70% coverage bar via the
  shared verify script. The hook runs it; never run it manually.
- e2e (after implementation, pi-driven): submit a real small task, e.g.
  "benchmark three npm test approaches in this repo and report measured
  numbers". Verify: report read back from the DB via `task_report`,
  `podman ps` empty after teardown, per-step token/elapsed metrics in the
  researcher's log format.

## Decisions recorded

- Box = model host only; containers on the Mac; podman (fully open source).
- Base image minimal (debian-slim + git + curl + basics) + fresh clone per
  task; nothing stale; repo pins drive everything.
- Structural sandbox: no mounts, no allowlists.
- Deliverable = markdown in the durable DB only; no host copy, no artifacts
  dir, no `podman cp`.
- maxSteps default/cap 100; steps-only budget, no wall-clock cap.
- Non-blocking submit + polling; no auto-resume; abort = full stop.
- Direct tool exposure for pi; no codemode scripts.
- Coverage bar 70%.
- New project, new DB, new MCP server; researcher untouched.
