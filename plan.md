# Plan

## Reasoning
- **The app**: one process = harness + MCP stdio server. Pi spawns it every session via `.pi/mcp.json` (native "start it if not running"). SQLite at `~/.pi/agent/durable/research.sqlite`; pi closes → SIGTERM → research pauses; next session reopens and `resume()` continues from checkpoints.
- **Same model everywhere**: pi-ai `openaiProvider` → `http://steamdeck.local:8080`, model `strata` — identical path to pi's models.json. Compaction mirror: reserve 52429, backgroundTokens 65536, keyed `"openai/strata"`.
- **One worker conversation** owned by a `ResearchJob` task. Fetch = full synthesis in the same turn; harness compacts the worker's context in the background.
- **State machine**: survey (snippet-only, `record_plan`) → per-site loop (`record_findings`) → deeper passes on open questions → `record_report` → terminal. State in documents; task state IS the status. Report also written to `~/.pi/agent/durable/reports/<topic>.md`.
- All research rules (snippets only in planning, fetch always synthesizes, stop conditions, honest unresolved) become the worker's `instructions` string. Search is Ollama only. **Milestone 1 then Milestone 2, then stop.**
- **Standards move up, no duplication**: root `AGENTS.md` gains "Development standards" (portable docs lookup, mandatory hook checklist, testing approach — repo-wide law for every TS project) and "Dev projects" sections. Root-level AGENTS.md is discovered from anywhere in the repo, so both projects inherit automatically. pi-extension-development/AGENTS.md shrinks to its hard structural rule + pointer.
- **One shared verify script** at the repo root; both projects' `.pi/hooks.json` point at it. pi-extension-development's hook machinery otherwise untouched.
- **pi-durable/researcher** carries its own project config (package.json scripts with 70% coverage, strict tsconfig, oxlintrc, node.config.json, colocated specs, own `.pi/hooks.json`) — config, not standards duplication.
- `install.sh` gains the `.pi/mcp.json` symlink. If a machine-local mcp.json already exists, merge its entries into the tracked file before rerunning install.sh.
- Assumptions to verify at build time: pi-ai `openaiProvider` baseUrl/options shape; exact Ollama endpoints from pi's own web_search/web_fetch implementation.

## Files
- `AGENTS.md` (modify) — add Development standards + Dev projects sections; list `.pi/mcp.json` symlink in Pi topology
- `pi-extension-development/AGENTS.md` (modify) — shrink to hard structural rule + pointer to root standards
- `scripts/hooks/verify-project.sh` (new) — shared verification script, takes project dir argument
- `pi-extension-development/.pi/hooks.json` (modify) — command swaps to the shared script, paths unchanged
- `pi-extension-development/scripts/hooks/verify.sh` (delete) — replaced by the shared script
- `README.md` (modify) — mention pi-durable and the mcp.json symlink in the structure notes
- `pi-durable/researcher/package.json` (new) — deps + the four verify scripts with 70% coverage flags
- `pi-durable/researcher/tsconfig.json` (new) — same strict shape as pi-extension-development, include `src/**`
- `pi-durable/researcher/.oxlintrc.json` (new) — correctness/suspicious/perf categories
- `pi-durable/researcher/node.config.json` (new) — coverage excludes for specs and node_modules
- `pi-durable/researcher/.pi/hooks.json` (new) — watches `src/**` + config files, runs the shared script
- `pi-durable/researcher/src/main.ts` (new) — MCP stdio server, pidfile lock, harness open/resume, graceful close
- `pi-durable/researcher/src/harness.ts` (new) — storage, models (steambox), registry, compaction settings
- `pi-durable/researcher/src/research.ts` (new) — ResearchJob task, documents, record/site tools, worker instructions
- `pi-durable/researcher/src/web.ts` (new) — Ollama `search`/`fetch` calls
- `pi-durable/researcher/src/mcp-tools.ts` (new) — `research_submit` / `research_status` / `research_report`
- `pi-durable/researcher/src/*.spec.ts` (new) — colocated specs for every module, injectable deps, 70% coverage
- `.pi/skills/durable-research/SKILL.md` (new) — pi side: research asks go through `research_submit`, results via `research_report`
- `.pi/mcp.json` (new, tracked) — the researcher stdio server entry
- `install.sh` (modify) — symlink `.pi/mcp.json` into `~/.pi/agent/mcp.json`

## Implementation
### AGENTS.md
```
add sections:
## Development standards
- portable docs lookup: npm root -g / require.resolve for pi-coding-agent,
  pi-durable, pi-ai docs — never hardcoded version paths
- mandatory checklist: the hook runs typecheck, lint, format:check, test after
  edits; formatting auto-fixes; typecheck/lint/test failures are manual; hook
  verification is never a plan todo
- testing approach: injectable deps, no real disk I/O in tests, no await in
  loop bodies, colocated specs; coverage bar per project
  (pi-extension-development: 100%, pi-durable/researcher: 70%)

## Dev projects
- pi-extension-development/: pi extensions, jiti no-build, symlink bridge;
  hard structural rule lives in that project's AGENTS.md
- pi-durable/researcher/: standalone durable research agent, node
  strip-types no-build, spawned by pi via mcp.json; same standards

Pi topology section gains: .pi/mcp.json -> ~/.pi/agent/mcp.json
```

### scripts/hooks/verify-project.sh
```
#!/usr/bin/env bash
set -euo pipefail
project="$1"
cd "$(dirname "$0")/../../$project"
if ! npm run format:check; then
  npm run format
  echo "format:check failed - files auto-formatted, re-verifying"
fi
npm run typecheck
npm run lint
npm run format:check
npm test
```

### pi-extension-development/.pi/hooks.json
```
"command": "sh ../../scripts/hooks/verify-project.sh pi-extension-development"
// paths, when, status unchanged
```

### pi-durable/researcher/.pi/hooks.json
```
{ "agent_settled": {
    "command": "sh ../../scripts/hooks/verify-project.sh pi-durable/researcher",
    "when": "dirty",
    "paths": ["src/**", "package.json", "tsconfig.json", "node.config.json", ".oxlintrc.json"],
    "status": "Verification" } }
```

### pi-durable/researcher/package.json
```
scripts:
  test: node --experimental-config-file=node.config.json --test --experimental-strip-types
        --experimental-test-coverage --test-coverage-lines=70 --test-coverage-branches=70
        --test-coverage-functions=70 "src/**/*.spec.ts"
  typecheck / lint / format / format:check — same as pi-extension-development
deps: @earendil-works/pi-durable 1.7.0, @earendil-works/pi-ai 1.7.0,
      @earendil-works/chord 1.7.0, @modelcontextprotocol/sdk, @earendil-works/pi-schema
devDeps: oxlint, oxfmt, typescript — same versions as pi-extension-development
```

### pi-durable/researcher/src/main.ts
```
main():
  pidfile = ~/.pi/agent/durable/research.pid; stale lock → exit with clear error
  harness = await openHarness()            // harness.ts
  harness.resume()                          // continue unfinished work from last session
  server = new McpServer(...); registerTools(server, harness)
  await server.connect(new StdioServerTransport())
  on stdin close / SIGTERM: await harness.close(); exit
```

### pi-durable/researcher/src/harness.ts
```
openHarness():
  storage = openNodeSqliteStorage("~/.pi/agent/durable/research.sqlite")
  models.setProvider(openaiProvider({ baseUrl: "http://steamdeck.local:8080", apiKey: "none" }))
  registry.install(researchExtension)
  Harness.open(storage, {
    models, registry,
    env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? os.homedir() }),
    settings: { compaction: {
      reserveTokens: 52429, keepRecentTokens: 20000, backgroundTokens: 65536,
      modelOverrides: { "openai/strata": { reserveTokens: 52429, backgroundTokens: 65536 } } } },
  })
```

### pi-durable/researcher/src/research.ts
```
docs: PlanDoc, FindingsDoc (per site: title, date, url, topic, synthesis),
      ReportDoc (synthesis + unresolved + attempts), JobsDoc (jobId → topic, phase)

worker tools:
  search_web(query)       → web.ts, replay "safe", title/url/snippet lines
  fetch_page(url)         → web.ts, replay "safe", page text (worker synthesizes, never pi)
  record_plan({queue})    → writes PlanDoc
  record_findings({site}) → appends FindingsDoc entry
  record_report({report}) → writes ReportDoc

ResearchJob = defineTask:
  survey → worker.submit(surveyPrompt(topic))          // snippet-only plan
         → { phase: "sites", index: 0 }
  sites  → worker.submit(sitePrompt(queue[index]))     // fetch = full synthesis
         → queue empty ? { phase: "review" } : { phase: "sites", index+1 }
  review → worker.submit(reviewPrompt)                // open questions → more entries or done
         → more ? { phase: "sites", index: 0 } : { phase: "final" }
  final  → worker.submit(finalPrompt)                  // record_report; terminal "completed"
  abort  → terminal "aborted"

worker instructions: survey uses snippets only, never page loads; a fetch always
  writes its full synthesis via record_findings in the same turn; deeper passes
  only on open questions; stop when a pass adds nothing; report unresolved honestly.
```

### pi-durable/researcher/src/web.ts
```
search(query): POST Ollama web_search endpoint, return normalized title/url/snippet lines
fetch(url):    POST Ollama web_fetch endpoint, return page text
// endpoints verified against pi's own implementation during the build
```

### pi-durable/researcher/src/mcp-tools.ts
```
research_submit(topic):  createTask(ResearchJob, {topic, jobId}, { background: true })
                         → "started job <id>; poll research_status, read research_report"
research_status(jobId):  task state + JobsDoc → phase, sites done, open questions, last activity
research_report(jobId):  ReportDoc (bounded summary); write full copy to reports/<topic>.md;
                         return text + path
```

### .pi/skills/durable-research/SKILL.md
```
When the user asks to research a topic across sources:
- call research_submit(topic) immediately; do not web-search inline for this
- tell the user the job id and that results arrive via research_report
- when asked for results: research_status(id), then research_report(id)
- the report is the deliverable; summarize it, keep the file path
```

### .pi/mcp.json + install.sh
```
.mcp.json (tracked):
  { "mcpServers": { "researcher": {
      "command": "node",
      "args": ["--experimental-strip-types",
               "~/Github/dotfiles/pi-durable/researcher/src/main.ts"] } } }

install.sh: link_entry "$DOTFILES/.pi/mcp.json" "$PI_SRC/mcp.json"
```
