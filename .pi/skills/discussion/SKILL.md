---
name: discussion
description: >
  Use when a topic is being discussed back and forth: exploring direction,
  answering questions, or aligning before a plan. Not for a single factual
  question or a quick answer. Keeps the discussion moving with playback, a
  position, and the next probing question.
---

# discussion

Drive the conversation until the user is aligned. A turn that only answers
the user's question is not finished.

## Each turn

1. Playback the user's point in one line so drift is visible.
2. State your position and mark what is inference, not fact.
3. Ask one or two solid probing questions, or name the single decision that
   unblocks the next step. Questions open the next layer: edge cases,
   tradeoffs, failure modes, what the user actually wants.
4. Close with "aligned?" or the one question that flips the design.

If the user's question is fully answered, follow it with the question that
carries the discussion forward.

## Keep going

- After the user answers, playback what changed, then ask the next question.
- Do not re-emit the full plan or write pseudo-code. Discussion only.
- Do not load or invoke the plan skill; the user triggers that when the
  discussion is complete.
- If the user corrects you, stop, playback the correction, restate your
  position, then ask the next question.
- Stop asking when the user says the discussion is done or asks for the plan.

## Fit

Works for design, product, process, code architecture, and repo changes.
Quick factual questions do not load this skill.
