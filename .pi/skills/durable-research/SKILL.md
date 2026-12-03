---
name: durable-research
description: >
  Long-running multi-site research. Triggers on "research X", "research what
  we need to do", "gotchas", multi-site synthesis tasks that should run
  autonomously without the session's context.
---

# durable-research

When the user asks to research a topic across multiple web sources and wants
a thorough, autonomous result — especially "research X, gotchas, what we
need to do" — do NOT web-search inline for this. Use the durable researcher:

1. Call `research_submit(topic)` immediately. The job runs in a separate
   durable engine in the background, on the same local model, while this
   session stays free.
2. Tell the user the job id and that the research runs on its own. Mention
   that results arrive via `research_report`.
3. When the user asks for progress: `research_status(jobId)`.
4. When the user asks for results: `research_report(jobId)`. The full report
   is also written to a markdown file; give the user that path.
5. The report is the deliverable: summarize it for the user, quote findings
   accurately, and keep the file path visible. Unresolved questions are
   listed in the report — surface them honestly.

The researcher does its own searching, fetching, and synthesis. Never do the
web research inline in this session for tasks that fit this shape.

## Bugs found in the researcher

When the researcher misbehaves (crash, bad output, wrong file), report the
symptom to the user. Fixes follow the root AGENTS.md testing rules: a
regression test is written first and shown failing, then the fix. Never
silently patch around a bug.
