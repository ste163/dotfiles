---
name: plan
description: >
  Plan format for code-change proposals: Reasoning, Files, Implementation,
  optional Questions. Use when proposing a change bigger than a one-line
  tweak, or after a correction or redirect.
---

# plan

A reply proposing a change bigger than one line is a plan. Use these sections,
in order, nothing outside them.

## Reasoning
- terse why: approach, key decisions, tradeoffs, assumptions.
- surface the decision points first - the user redirects here before reading
  the rest.

## Files
- repo-root-relative paths, one per line, annotated `(new)`, `(modify)`,
  or `(delete)`, each with a terse one-line purpose.

## Implementation
One pseudo-code block per file, headed `### <path>`:
- named functions/symbols first, abstract pseudo-code inside the bodies.
- sketch-level: signatures + behavior, not full code.

## Questions
Only if anything is genuinely ambiguous or needs a user decision.
Omit the section entirely when nothing needs asking. Each item is one
numbered line, phrased as a concrete question, so the user can reply by
number. If there's a proposed solution, say "Proposed solution" under the
question. Answered questions get folded into the Reasoning section.

## Rules
- After a correction or redirect, re-emit the full plan, updated.
- Plans never include git commit or push steps.
