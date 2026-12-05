# durable-watch

Watches the durable deep-task jobs the current session submitted, and tells
the agent when one of them finishes.

Everything is session-scoped. The extension keeps its state in memory, keyed
to the session that created it; nothing is written to disk, and when the
session ends, ownership, alerts, and the footer entry die with it. A job
submitted in one session is not watched from another.

## Ownership

A session owns the jobs it submits. When a `task_submit` call finishes
without an error, the extension reads the job UUID out of the tool result
text and adds it to the session's owned set. Jobs submitted elsewhere — by
another session, by hand, in a previous run — are never tracked, because the
session has no claim on them.

The job UUID is the identifier the tools speak: `tasks.record->>'$.jobId'`
in the deep-task database, not the integer `tasks.id`. Alerts and the tool
calls the alert recommends (`task_status('<jobId>')`,
`task_report('<jobId>')`) all use that UUID.

## Footer

While the session has UI, a footer status reports how its owned jobs are
doing: how many are still running, tagged with the highest step number seen
among them — the step count is the number of `done` submissions on the task's
conversation — and how many have finished. Delivery is immediate, so the
finished figure is only visible transiently, while an alert send is in
flight.

When the session has nothing to report the status is cleared so the row does
not stay stale. In non-UI modes (`ctx.hasUI` false) the footer is never
touched.

## Wake-up

A finished job is pushed to the session the moment a poll sees it. The
extension calls `pi.sendMessage` with the custom type
`durable-watch-alert`: when the session is idle the send carries
`triggerTurn: true`, so it wakes the agent itself; when a turn is active
(`ctx.isIdle()` false) the message goes out with `deliverAs: "steer"` and
lands in the running turn. The alert tells the agent to pull `task_status`
and `task_report` for that job, summarize it, and stop.

Each owned job wakes the session exactly once: the job is marked announced
before the send, so a send that throws cannot retry on the next poll, and a
second poll of the same terminal row is skipped. Jobs that were announced drop
out of the footer's finished count.

Polling runs every 5 seconds from `session_start`, once immediately, and
again right after each successful `task_submit`, so a DONE job wakes the
session within about five seconds. A poll is best-effort: a missing, locked,
or unreadable database is skipped, and no poll failure reaches the session.

## Configuration

`DEEP_TASK_DB` overrides the deep-task database path (default
`~/.pi/agent/durable/deep-task.sqlite`). The read is open-only: the watcher
never writes to it.

## Status

This is the live-first build. The full spec suite arrives after the
extension is validated against a running deep-task job; right now
`index.spec.ts` is the structural smoke test the repo rules require, and
coverage is below the project bar by design. The SQL and the schema facts it
relies on (`tasks`, `conversations`, `submissions`, and the `record` JSON
shape) were verified against the live database by the orchestrator, not by
this extension's tests.
