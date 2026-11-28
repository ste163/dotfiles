# Local LLM Setup

State: locked in November 28, 2026. This doc is the current setup only;
the research and evaluation history lives in git history.

## Architecture

Three layers, one workflow:

- Orchestrator (default): Swift 1.5 Flash-Next IQ3_XXS on the SteamOS
  box via Strata. Free at the margin - unlimited runs, 24/7 outside
  gaming hours.
- Orchestrator (ceiling): DeepSeek V4 Pro (cloud, ollama provider).
  Rationed by subscription quota: hardest reasoning, greenfield builds,
  competitive code, urgent interactive turns.
- Subagent: Qwen3.5-9b on the Mac via Ollama. All file edits go
  through it.

Workflow: the orchestrator instructs, the subagent works, the
orchestrator reviews. All file writes and edits are delegated to the
subagent (agent: worker). The orchestrator reads, plans, runs
commands, and reviews - it never touches files directly.

## SteamOS box (orchestrator)

- Hardware: RX 9070 XT 16GB (gfx1201, RDNA4), Ryzen 5 5600X, 64GB DDR4
  at 3600 MT/s (A-XMP Profile 1 ON), 1TB NVMe.
- Engine: Strata, run bare on the host. Bundled ROCm wheels, nothing
  installed at system level, survives SteamOS updates. Never pacman.
- Model: Qwen3.8-Flash-Next, Swift 1.5 pack, IQ3_XXS - 125B MoE, ~6B
  active, fully RAM-resident on 64GB. Measured 55.7 tok/s decode at
  short context. Vision-capable (vision runs on CPU).
- Context: 128K (131072 tokens).
- Launch: `strata-start` (bash function in ~/.bashrc), equivalent to:
  `strata launch --family swift --model iq3_xxs --context 128k --vision cpu --tune skip --access lan --no-api-key --port 8080`
- Serves an OpenAI-compatible API on 0.0.0.0:8080 (LAN, no API key).
  One request at a time.

Operational rules:

- The box must not sleep while serving. KDE's suspend timer counts
  local input only - SSH work counts as idle. Desktop mode, On AC
  Power, suspend = Do nothing.
- After any suspend, Strata dies with SIGABRT ("GPU work paused by the
  graphics driver"). Clean recovery: reboot + strata-start. Halt all
  runs on that signature.
- LLM serving and gaming take turns for the GPU.

## Mac (subagent)

- M1 Pro, 16GB RAM. Runs pi + Ollama.
- Subagent model: `qwen3.5-worker:9b` - a Modelfile variant of
  qwen3.5:9b-q4_k_m (Q4_K_M, 6.6GB) with `PARAMETER num_ctx 8192`.
  Runs 100% GPU.
- Thinking is killed at the model layer in models.json: samplingParams
  `{"reasoning_effort": "none"}` plus thinkingLevelMap set to "none"
  on all levels. The subagent does what it is told; orchestrators keep
  max thinking.
- 8192 context is mandatory: Ollama serves qwen3.5 at a 4096 default
  and verbose delegation prompts fail with context-length 400s.
- Warm-up: give the subagent one trivial request before any battery of
  runs; a cold load returns empty responses.
- Ollama on the Mac also serves the web search relay
  (@ollama/pi-web-search hits localhost:11434). Keep Ollama running
  and signed in.

## pi wiring

- models.json providers: `steambox` (swift-1.5-iq3_xxs, 128K) and
  `ollama` (cloud models + qwen3.5-worker:9b, 8192).
- settings.json: default model steambox/swift-1.5-iq3_xxs, thinking
  max.
- agents/worker.md: `model: ollama/qwen3.5-worker:9b`. The agent is
  named worker; in this doc its role is the subagent.
- Changing models.json requires restarting the running pi: a live
  session caches the model catalog, and an unknown model id falls back
  to a tiny default context, which kills the subagent.

## Routing (measured, locked)

Delegation battery, November 28 2026: 10 runs per orchestrator model,
identical subagent, write+delete probe. Swift orchestrator median
75.3s; DeepSeek V4 Pro orchestrator median 33.3s; 20/20 pass. The
subagent is not the bottleneck - the orchestrator drives the
round-trip.

| Work | Orchestrator |
| --- | --- |
| Routine edits, repo surgery, batch/overnight runs, retries, best-of-N, anything with screenshots | Swift 1.5 |
| Hardest reasoning, greenfield builds, competitive code, 1M-context tracking, urgent interactive turns | DeepSeek V4 Pro (quota-rationed) |
| All file edits | Mac subagent, via whichever orchestrator is active |

Capability note: Swift 1.5 and V4 Pro Max are the same tier with split
strengths. V4 Pro: LiveCodeBench 93.5, HLE 42.7, NL2Repo 61.5, 1M
native context. Swift: SWE-bench Pro 62.5, SWE-bench Multilingual
81.0, JobBench 55.7, vision input.
