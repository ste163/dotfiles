---
name: review
description: >
  GATE, ALWAYS ACTIVE. Read before any review, critique, audit, or fact-check of
  a plan, spec, design, or code change, and before judging whether anything is
  sound or correct.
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
- A negative claim — something is absent, missing, never sent, not handled —
  carries the search that failed to find it. Unsearched absence is memory, not
  a finding.
- Every sentence that asserts something about the artifact is a finding,
  supporting observations included. A claim without a location is labeled
  asserted, never stated flatly.

## Verification scope and freshness
Match review depth to the artifact and risk. Documentation-only reviews need targeted reads/diffs, not unrelated API, graph, coverage, or environment probes.

Prior evidence is stale only when the underlying source, installed API/version, configuration, or environment has changed since it was produced, or when prior evidence was incomplete or contradictory. Passing time, a new conversation turn, or unrelated changes do not make evidence stale. If freshness is uncertain, label it unverified rather than automatically rechecking.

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

## Code invariants

Sweep every code diff against these four properties. They catch defect types,
not instances — apply them to any code, never name a specific bug.

- Entry needs an exit: every state set must have the transition that clears
  it, wired to the event that unblocks it. Search each `= true` for its
  `= false`; a one-way door is a trap.
- Stale must be inert: a callback bound to a resource instance must not affect
  that resource's successor. A replaced handle's late events must be no-ops on
  the new state.
- Mutate by ownership, not by key: when a lookup returns an object and the
  mutation is on behalf of a specific instance, verify the found object is
  that instance — or delete by identity, never by a shared key that can be
  re-bound.
- The seam must expose every event the consumer branches on: if logic waits
  on an external event, the injected boundary must declare it. Code that
  assumes an event the seam does not offer is a trap.

When a finding is a new defect type, record the type, not the instance. The
list above is the accumulation of types found so far; propose an addition to
it rather than silently assuming it will be added.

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
  cross-checks run, every code diff swept against the code invariants.

## Anti-patterns

- Confidently reviewing the wrong artifact.
- Inheriting the artifact's conclusions after auditing only its facts.
- Treating a necessary condition as sufficient.
- Findings without a location.
- "Works" or "holds" verdicts with no supporting check.
