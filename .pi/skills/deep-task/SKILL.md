---
name: deep-task
description: >
  Routes unattended 30+ minute build/experiment tasks to the deep-task MCP
  server. Triggers on "run this overnight", "unattended build", "multi-step
  experiment in a container", tasks that must run in a throwaway container
  without this session's context.
---

# deep-task

When the user asks for an unattended, multi-step build or experiment —
something that runs 30+ minutes, up to overnight — do NOT do it inline in
this session. Route it to the deep-task server, which runs the job in a
throwaway container on the same local model while this session stays free.

Pick the right tool for the job:

- **deep-task** (this skill): unattended multi-step build/experiment work,
  30+ minutes to overnight, isolated in a throwaway container. The agent
  edits files and runs commands inside the container, not on the host.
- **subagent extension (`delegate`)**: small, in-session edit/write tasks
  that finish in minutes and report back to this conversation.
- **durable researcher (`research_submit`)**: web research and multi-site
  synthesis, not code work.

## Usage

1. Call `task_submit(brief, repo, maxSteps?)` immediately. It is
   non-blocking and returns a `jobId` right away — the job runs in the
   background on its own.
2. Tell the user the job id, and that the job runs unattended in a
   container. Say roughly how long to expect (30+ minutes, overnight for
   big briefs).
3. When the user asks for progress: `task_status(jobId)`.
4. When the user asks for results: `task_report(jobId)`. Summarize the
   report for the user and quote it accurately; surface its unresolved
   questions honestly.
5. When the user asks to stop it: `task_abort(jobId)`.

`maxSteps` is optional — leave it unset for a normal brief and set it when
the user wants a hard budget on the job.

## Rules

- The deliverable is markdown stored in the durable DB. There is no host
  file copy — get it with `task_report(jobId)`; never promise a host path.
- Jobs never auto-resume. A fresh session finds running and finished jobs
  via `task_status(jobId)`; if the user gives no id, ask for it.
- The model host must be reachable: `task_submit` probes the model host
  first and fails fast if it is down. If the probe fails, tell the user the
  model host needs to be up, then retry.
