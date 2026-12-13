---
name: coding-standards
description: TypeScript coding standards and testing conventions for this project. Always load when writing or editing code or tests in pi-extension-development.
---

# Coding Standards

## TypeScript Style

- **Arrow functions over function declarations/expressions.** Prefer
  `const foo = (...) => {}` everywhere a real function isn't required.
- **No mutation. `const` only — never `let`.** Use recursion over loops and
  pure functions over rebinding. Do not store runtime state — encode the
  decision in the message or output instead, and derive at read time.
- **Follow SRP.** Each function/module does one thing; split instead of
  growing a function to cover multiple responsibilities.
- **Never use default exports** — with one exception: `extensions/<name>/index.ts` must `export default` the extension factory function, since pi's extension loader requires it (see pi's own `docs/extensions.md`: "Entry point (exports default function)"). Every other file/export in the project uses named exports only.
- **Only export what's actually used elsewhere.** If a function/const isn't
  imported by another file, it shouldn't be exported — keep it module-
  private. Don't export "just in case."
- **Prefer ternaries** over if/else for simple conditional expressions, and
  **prefer built-ins** (`.map`, `.reduce`, `.filter`, etc.) over manual loops.
- **One-line `if` statements take no braces.** `if (x) return;` — not
  `if (x) { return; }`. Braces only when the body has more than one
  statement.
- **No `Set` or `Map` without a real, verifiable reason.** For membership
  checks, use a `readonly string[]` with `.includes()`. For key-value
  storage, use a plain object (`Record<string, T>`) or an array of pairs.
  At the sizes this project uses, `Set.has()` and `Map.get()` buy nothing
  measurable. Use `reduce` for dedup/aggregation. "Verifiable" means
  measured evidence, not taste.
- **Fail fast.** Validate/guard early and throw/return immediately on bad
  state rather than letting it propagate.
- **Never disable a lint rule to silence it** — fix the underlying issue
  the rule is flagging instead.
- **Don't fear large refactors.** 100% test coverage is the safety net;
  restructure code freely when it improves readability/testability.
- **Optimize for readability and testability over brevity.** More verbose
  but clearer code is preferred over clever/compact code.
- **No `undefined`** Use (!check) instead of (check === undefined). Never
  return `undefined`, just return empty. Never write `undefined` as a type:
  no `prop?: undefined` (the question mark already makes the property
  optional) and no `T | undefined` in type declarations. Use `prop?: T` for
  optional properties, `T | null` for nullable values, and `prop?: never`
  when a union member must forbid a property.
- **Verbosity in naming** Do not shorten names like Compat for Compatibility. Use full names so it's easier to read.
- **Do not use mutable data. Use functional programming.** Do not use `let` always use `const`. Use functions to get live data instead of mutations.
- **Comments explain why, never what. Code self-documents.** Names, types,
  and control flow carry the what on their own. A comment earns its place
  only when the code cannot carry the meaning. Write comments for business
  rules the code encodes ("the plan file always lives in cwd"), design
  constraints ("recursion replaces the loop because the lint rule requires
  it"), failure semantics ("a bad config must stop the load loudly, never
  silently drop a model"), and non-obvious invariants ("scan only after
  the execute marker, so DONE tags from previous plans never leak into the
  restored list"). Do not write comments that restate the name (a comment
  saying `validate` validates the argument), explain syntax ("remove
  bold/italic" above a regex), or narrate the mechanics line by line. If a
  comment only describes what the next line does, delete the comment or
  make the code clearer instead. The model for this is
  `ollama-models/config.ts`: every comment states a rule or a reason. One
  exception: `SAFETY:` comments on type assertions are required by the
  project's assertion rule and explain the invariant TypeScript cannot
  check.

## Testing

- **Black box only.** Test the extension's observable behavior (given inputs
  → given output/side effects), never internal implementation details.
  Don't test private helpers directly if they're not part of the extension's
  public surface — exercise them through the same entry point pi calls.
- **Always mock pi itself.** Never depend on a real pi runtime. Inject fake
  pi APIs/objects the extension receives (context, tool handlers, etc.) as
  plain in-memory fakes.
- **Always in-memory.** No real disk I/O, no `process.chdir`, no temp
  directories, no real network calls. Anything external is dependency-
  injected (see `FilePathRulesDeps` pattern) and swapped for an in-memory fake
  in tests.
- **Fewer tests, more expectations.** When the input data is the same,
  don't write a separate test per assertion — combine into one test with
  multiple expectations against that single run/output.
- **Naming: short but precise.** Test names should say what input/condition
  and what outcome, without padding.
- **Order: failure scenarios first, then success.** Within a spec file/
  describe block, list the failure/edge cases before the happy path.
- **Order tests to mirror the code's actual branching logic** (e.g. same
  order as the `if`/`else`/`switch` branches appear in the function under
  test), not an arbitrary or alphabetical order.
