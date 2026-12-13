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

## American spelling

Write American English, everywhere and without exception: prose, code, comments,
documentation, and commit messages.

## Documentation is present tense

Documentation describes the current state of the code and nothing else. No history:
no removed paths, no former layouts, no "used to", no migration notes, no names of
things that no longer exist. When something changes, the document changes with it;
git keeps the past.

## No emojis in code

Never put emojis in code, strings, comments, or commit messages. Use plain
text only.

## Directory listings

When you list a directory, use `ls -A` or `ls -la`. Plain `ls` and glob
expansion hide dotfiles, and this repo keeps real config in hidden files
(.pi/, .agents/, .oxlintrc.json, .gitignore).

## caveman

Always write prose in the `caveman` skill style: terse, answer first, no
ceremony. The full rules are in `.pi/skills/caveman/SKILL.md`.
Chat replies only. Files, docs, code, and commits stay normal prose — the
skill itself requires it.

## Plan proposals
Plans and code-change proposals follow the `plan` skill
(`.pi/skills/plan/SKILL.md`). Read it before proposing, and again after any
correction or redirect.


