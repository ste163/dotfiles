---
name: plan
description: >
  GATE, ALWAYS ACTIVE. Read before any plan, any code-change proposal, and any
  file edit. Align first. Declare your reading instead of inferring consent. A
  correction is not a go: stop, re-read, re-plan.
---

# plan

## Ground truth

Ground the plan in what is real, not remembered.

- Bearings: read the code, config, and docs the idea touches. State what
  exists today with paths and symbols - files in play, callers, constraints.
  Memory is not bearings.
- External claims: tool, API, config, and version facts come from primary
  sources for the installed version - official docs, the package source and
  types, `--help`, real output. Name the source when the claim shapes the
  plan.
- What cannot be verified stays an open question, never a Reasoning decision.

## Verification scope
Mandatory gate reads still apply. Reuse evidence already in context; do not repeat unchanged research, probes, or source reads unless stale, changed, or explicitly requested. Scale verification to the artifact and risk; documentation-only work needs targeted reads/diffs, not unrelated API, graph, coverage, or environment probes.

## Discussion

Align before planning. The full plan comes last.

Intake, new idea: playback in one line, direction in one line, then the open
decisions, one line each, ordered by impact. Ask which is wrong, which to open
first. No plan, no pseudo-code.

Rounds, one bullet or two related: playback the point, state position and
what is inference, depth only on that point, close with "aligned?" or the one
question that flips the plan. Declare your reading - "I read that as X, say
if off" - over asking.

Never re-emit the full plan mid-discussion. A correction patches the section
it touches and says what changed; unchanged means one line.

Diagrams: only for layout-moving UI changes or complex cross-boundary
architecture. One labeled ASCII diagram, one idea, redraw only what was
corrected.

## Summary
- first section, always present: the change in layman's terms, what the
  reader gets that they do not have today.
- no symbols, no paths, no mechanism. A reader who never opens the files
  should still follow it.
- shape follows the discussion: one paragraph, a few bullets, or pros and
  cons when the change is a tradeoff. Pick whichever reads clearest.

## Current state
- what exists today, one path or symbol per line: the code in play, its
  callers, and the constraint it imposes on the change.
- omit when the plan touches no existing code.

## Reasoning
- terse why: approach, decisions, tradeoffs, assumptions.
- decision points first.

## Files
- repo-root-relative paths, annotated `(new)`, `(modify)`, `(delete)`, one-line purpose each.

## Implementation
One pseudo-code block per file, `### <path>`: symbols and signatures first,
abstract bodies. Sketch, not code.

## Questions
Only for real ambiguity. Numbered, with "Proposed solution:" under a question
when one exists. Fold answers into Reasoning.
