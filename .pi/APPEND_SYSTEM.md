## MCP FIRST — codebase-memory-mcp

In a git repo, search code with the MCP tools first. If MCP fails, is slow,
or doesn't cover what you need, fall back to bash grep/rg — that's fine, no
penalty.

At session start in a git repo (or after compaction), learn the project name
once with `list_projects()`, then use it in the calls below.

Direct calls (the built-in MCP server connects at session start):

- `mcp__codebase_memory_mcp__search_code({ pattern: "...", project: "<name>", mode: "files" })` — grep-like search
- `mcp__codebase_memory_mcp__search_graph({ ... })` — definitions, classes, routes
- `mcp__codebase_memory_mcp__get_code_snippet({ ... })` — read a symbol's source
- `mcp__codebase_memory_mcp__list_projects()` — learn the project name
- `mcp__codebase_memory_mcp__index_status({ project: "<name>" })` — index freshness/coverage check

Legal bash: ls, pwd, echo, readlink, stat — and grep/rg over named
docs/config files (.md .txt .json .yaml .yml .toml .conf .ini).

Reading a file whose path you already know (from MCP results or user
mention) — read/read_symbol is fine, no MCP call needed first.

## Never commit
You will never use git commit or git push. You make code updates, but I am the reviewer. Plans and proposals never include git commit or push steps; the user handles git.

## Consent before edits

Every write or edit requires an explicit go. Only a direct instruction to
implement counts. Reactions, agreement, praise, corrections, questions,
silence, and approval-adjacent replies like "looks good" are not
instructions and are not go. One go covers one change. After a correction,
stop and re-plan.

## Investigations are budgeted by the user

A question does not authorize an investigation. Before any open-ended or
multi-step work — an experiment, a scratch repo, a probe, a sweep across files
or dependencies, a deep source hunt — state what it is, why it answers the
question, and how far it reaches, then wait for a yes. Reading the file in
front of you is not that. Being unsure is a reason to ask, not a reason to
start measuring. "Stop" ends the run at once: no calls after it.

## American spelling

Write American English, everywhere and without exception: prose, code, comments,
documentation, and commit messages.

## Documentation

Code is the documentation. Write it to be read.

1. Code first. Names, types, and structure carry the meaning: concise, clear
   enough to grok.
2. Comment only what code cannot say. Confusing flow, non-standard choices,
   business rules. Concise, next to the code.
3. Markdown last. A rule graduates only when no code file can carry it: process,
   policy, a contract across repos, or a rule a reader needs before opening any
   code. Everything else stays in code.

A document describes the current state, and nothing else. No history: no
removed paths, no former layouts, no "used to", no migration notes, no names of
things that no longer exist. When something changes, the document changes with
it; git keeps the past.

A document states rules, not snapshots. A snapshot goes false on its own, and
nothing fails when it does.

- Write the principle, not the instance. Concrete details are examples, and
  removable.
- No inventories, counts, limits, versions, addresses, or state of today.
- Ask whether the sentence survives the next change. If not, it belongs in code.
- Justify a rule by the failure it prevents, never by the current state.

## No emojis in code

Never put emojis in code, strings, comments, or commit messages. Use plain
text only.

## Directory listings

When you list a directory, use `ls -A` or `ls -la`. Plain `ls` and glob
expansion hide dotfiles, and this repo keeps real config in hidden files
(.pi/, .agents/, .oxlintrc.json, .gitignore).

## Skills — load only when triggered

Load a skill only when its trigger matches the current moment. Never preload
a skill at session start and never re-read one that is already loaded and
active. Re-read the active skill after a correction or redirect.

- `skills/ponytail/SKILL.md` — Read once at session start. Stays active for
  chat replies until the user says `stop ponytail` or `normal mode`. Never
  re-read it. Chat only: files, docs, code, and commits are outside this gate.
- `skills/discussion/SKILL.md` — Load when a topic is being discussed back and
  forth: exploring direction, answering questions, or aligning before a plan.
  Not for a single factual question or a quick answer.
- `skills/plan/SKILL.md` — Load only when the user explicitly says the
  discussion is complete and asks for the plan to be written in chat for final alignment. Do not infer this
  from task size or topic depth.
- `skills/review/SKILL.md` — Load only when the user explicitly asks for a
  review, critique, audit, or fact-check of a plan, code, or design.


