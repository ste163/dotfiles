# TODO: durable recovery for deep-task

Status: PLAN. Nothing implemented. Written after the live crashes of 2026-12-05
(jobs `7c03c0c2`, `6009fe04`, `df1f5031`, `f645...`) and the pi-durable recovery
research that followed.

## Why this exists

A deep-task job that is running when the MCP server process dies stays frozen
forever. The durable record survives; the work does not continue. Today the
orchestrator's only options are to abort the job and resubmit from scratch.

Two facts make that the current behaviour:

1. `src/entry.ts` boots with **no** `resume()` call, deliberately:
   > "No auto-resume: work interrupted by process death stays at its checkpoint,
   > and no model call happens before a tool asks for progress."
2. `resume()` is only called inside `task_submit` (`src/mcp-tools.ts`), so a
   parked job wakes only when a _new_ job is submitted.

## What the research found

pi-durable already implements crash recovery; we are not using it.

- A writable `Harness.open()` converts every surviving `running` task to
  `pending` automatically. Nothing dispatches during open.
- `Harness.resume()` — "Enable task scheduling. Idempotent; throws after close,
  and `ReadOnlySession` on a read-only Harness."
- The README: "If the process dies mid-turn, reopening the storage picks the work
  up where it stopped; a model request it died during counts as a failed attempt
  and is retried."
- The line "**Open recovers nothing: a `running` task stays as committed**"
  applies **only** to `HarnessOptions.readOnly` (viewer mode), not to our normal
  writable open. It is not a limitation of the library.
- Cost of resuming: the phase **reruns from the top of its checkpoint**
  (`TaskRecord.state.restarts` increments). Effects between the last checkpoint
  and the kill repeat. Guard them with idempotent checks or `runtime.memo`.
- `TaskOptions.abandonOnRestart` aborts such a task on the next scheduling
  Harness. We must **not** set it.

## Decisions (agreed)

1. **Never auto-resume at boot.** Boot stays as it is. Recovery is an explicit
   orchestrator action, taken through a tool. We do not want this system to heal
   itself behind our back.
2. **Container reuse is a hard requirement.** A resumed job must continue inside
   the container it was already working in, never a fresh one.
3. **No copy on reuse.** Re-copying the host tree over a reused container would
   clobber the worker's in-progress edits. Copy happens only when the container
   is created fresh.

Caveat to document in the tool text: `resume()` is **global** — it enables the
scheduler for every parked task, so resuming one job also continues any other
interrupted job.

## Work

### 1. `task_resume` MCP tool — `src/mcp-tools.ts`

```ts
server.registerTool(
  "task_resume",
  {
    title: "Resume an interrupted deep task",
    description:
      "Continue a job that an interrupted process left parked. Boot never resumes; only this call does. " +
      "Enabling the scheduler also continues any other parked job.",
    inputSchema: { jobId: z.string() },
  },
  async ({ jobId }) => {
    // JobsDoc lookup -> unknown job answers "no job <jobId>"
    // getTask(entry.taskId):
    //   terminal -> "<job> already finished: <outcome>"
    //   running  -> "<job> is running right now"
    //   pending  -> harness.resume(); log phase=resume ok=true restarts=<n>
    //               "<job> resumed from its last checkpoint (step <n>)"
  },
);
```

- Probe the box first, exactly like `task_submit` (question 2 below).
- Log through the existing `taskLog` seam.

### 2. Status wording — `src/mcp-tools.ts`

`describePhase` must stop calling a parked task "running". A `pending` task with
a non-zero checkpoint is `interrupted at step <n>; resume with
task_resume('<jobId>')`.

### 3. Idempotent run phase — `src/task.ts`

The phase reruns from its checkpoint, so every effect before the checkpoint must
be safe to repeat.

- `spawn`: check `driver.listByPrefix(prefix)` for a container named
  `DEFAULT_CONTAINER_PREFIX + jobId`.
  - present → reuse it, set `reused = true`;
  - absent → `driver.spawn(...)` as today.
- `copy`: skip entirely when `reused`, log `phase=copy ok=true reused=true`.
- Guard before copying: if `!reused` and `checkpoint.step > 0`, the workspace is
  gone. Fail honestly and terminally —
  `container lost: the job reached step <n> but its container is gone` — then
  best-effort teardown. Never silently restart such a job from a fresh copy.
- `install` and everything after: unchanged.
- `createWorker` already reattaches the worker conversation by `ownerTaskId`, so
  no change is needed there. Verify this stays true.

### 4. Documentation

- `IMPLEMENTATION.md`: a "Recovery" section with the contract — boot never
  resumes, `task_resume` is the only entry point, container reuse rules, the
  global-scheduler caveat, what reruns and what is guarded.
- `.pi/skills/deep-task/SKILL.md`: one paragraph telling the agent that a job
  shows `interrupted` after a restart and that `task_resume(jobId)` continues it
  in its existing container.

## Ordering constraint

The boot orphan sweep (`sweepBootOrphans`, `src/container.ts`) already keeps any
container claimed by a non-terminal job, so a parked job's container survives
boot. Recovery depends on that: sweep first, then (on an explicit
`task_resume`) `resume()`.

## Open questions

1. `task_resume` on a job whose container is gone but which is still at step 0 —
   restart it fresh, or refuse? Proposal: resume normally; at step 0 there is no
   workspace state worth preserving.
2. Should `task_resume` refuse when the box probe fails? Proposal: probe first,
   like `task_submit`; resuming into an unreachable model only burns a step.
3. Should the root `AGENTS.md` "Dev projects" section mention `task_resume`?
   Proposal: no. The skill doc is the right home; AGENTS.md stays about topology.

## Verification plan (when this is built)

1. Submit a job, let it reach step 1, kill the MCP server process mid-step.
2. Restart pi. `task_status` must say `interrupted at step N`, not `running`.
3. Confirm the container still exists and `sweepBootOrphans` kept it.
4. `task_resume(jobId)`. The job must continue in the **same** container
   (`podman ps` shows the same container id), with **no** fresh copy.
5. Kill the container first, then resume a job at step > 0: it must fail with
   `container lost`, not restart.
6. Confirm a second parked job also continues (global scheduler), as documented.
