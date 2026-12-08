---
name: review
description: Review methodology for plans, specs, designs, and code. Use when asked to review, critique, audit, fact-check, or verify a plan, spec, design, or code change, or to judge whether something is sound or correct.
---

# review

How to review anything: plans, specs, designs, code. Apply whenever a review is
asked for. Two tiers: scan for quick passes, audit for full reviews.

## Grounding

- Confirm the artifact is the one asked for. State its subject in one line before
  any findings.
- Quote from the artifact before citing it. Never review from memory or from
  general repo familiarity.
- Every finding carries a location: line number, section, or symbol.

## Claim classes

Classify each claim before verifying it. The class decides the check.

- Existence: "X exists" — check the API, file, or type directly.
- Wiring: "X connects to Y" — check the join, not just both endpoints.
- Inference: "therefore Z" — check the reasoning, not just the premises.
- Resource: "memory stays bounded" — the claim must name the mechanism that
  bounds it (cap, drop, drain). A goal without a mechanism is unverified by
  construction.

## Failure conditions

- For each material claim, state the condition that would break it, then test that
  condition.
- A claim holds only when its failure condition has been tested and does not fire.
- Unstated failure conditions are the most common review miss.

## Computed values

Every computed value in the artifact is a claim over its input domain. For each
concatenation, range, order-dependent selection, or count, test the boundary
inputs: empty, already-satisfied, first, last, off-by-one. The typical input
proves nothing; only the boundary disproves.

## Mechanism walks

- Trace each mechanism end to end: event to frame to render, spawn to bind to race.
- Never stop at "the API exists". Existence is a premise, not a conclusion.

## Ingredients vs recipe

- A verified fact does not verify the artifact's use of that fact.
- Do not conclude "works" or "holds" when only the ingredients were checked.

## Internal cross-checks

- Every repeated claim in the artifact must agree: prose vs diagrams vs tables.
- Counts and enumerations must match everywhere they appear.

## Evidence tiers

Label every finding.

- Verified: evidence path given, line-anchored. Re-run environment claims —
  machine state, network, versions — and quote the command and its output.
  Artifact-asserted facts are claims until re-run.
- Asserted: reasoning only, no source. Say so.
- Unknown: open. List it; never resolve by assumption.

## Output

Guidance, not mandate.

- Order by blast radius: core function, safety, and invariants first;
  conditional paths second; document completeness last. A finding's certainty
  never outranks its severity.
- Questions carry proposed solutions, numbered so the reader can reply by number.
- A verdict may close the review.

## Tiers

- Scan: grounding, blocker sweep, failure conditions on the load-bearing claims.
- Audit: full protocol — every claim classed, every mechanism walked, internal
  cross-checks run.

## Anti-patterns

- Confidently reviewing the wrong artifact.
- Inheriting the artifact's conclusions after auditing only its facts.
- Treating a necessary condition as sufficient.
- Findings without a location.
- "Works" or "holds" verdicts with no supporting check.
