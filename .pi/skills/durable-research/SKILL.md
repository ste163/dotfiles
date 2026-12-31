---
name: durable-research
description: >
  Long-running multi-site research. Triggers on "research X", "research what
  we need to do", multi-site synthesis tasks that should run
  autonomously without the session's context.
---

# durable-research

When the user asks to research a topic across multiple web sources and wants
a thorough, autonomous result — especially "research X" or "research what we
need to do" — do NOT web-search inline for this. Use the durable researcher:

1. Call `research_submit(topic, mode: "light")` immediately. The job runs in a separate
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

Always use `mode: "light"`. The light mode is a conversational quick lookup —
one bounded pass, up to 2 searches and 2 fetches, short report, ~1-3 minutes.
The user can push back afterwards.

Only use `mode: "deep"` when the user explicitly asks for "deep mode". Never
infer it from any other phrasing or context. Deep mode is thorough multi-pass
research, takes 7-15 minutes, and runs in the background; chat stays free.

If deep mode looks worthwhile, say so after submitting the light job; never
substitute deep for light on your own.
