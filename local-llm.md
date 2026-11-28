# Local LLM Setup

State: locked in November 28, 2026.

## Architecture

Two LLMs, one machine each:

- Orchestrator (default): Swift 1.5 Flash-Next IQ3_XXS on the SteamOS
  box via Strata. Free at the margin.
- Orchestrator (ceiling): DeepSeek V4 Pro (cloud, ollama provider).
  Rationed by subscription quota.

## SteamOS box (orchestrator)

- Hardware: RX 9070 XT 16GB (gfx1201, RDNA4), Ryzen 5 5600X, 64GB DDR4
  at 3600 MT/s, 1TB NVMe.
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

### Disable sleep/suspend
 Masking links the sleep targets to /dev/null — nothing can start a sleep, not KDE, not
 logind, not a cron. Run on the box, one line per paste (needs deck password):

 ```
   sudo systemctl mask sleep.target
 ```

 ```
   sudo systemctl mask suspend.target
 ```

 ```
   sudo systemctl mask hibernate.target
 ```

 ```
   sudo systemctl mask hybrid-sleep.target
 ```

 Verify:

 ```
   systemctl is-suspended 2>/dev/null; systemctl status suspend.target | head -3
 ```
 (Should return masked`)

To undo, run same commands with `unmask`

## Mac

- M1 Pro, 16GB RAM. Runs pi + Ollama.
- Ollama serves the web search relay (@ollama/pi-web-search hits
  localhost:11434). Keep Ollama running and signed in.
- Vision model on demand: `qwen3.5:9b-q4_k_m` (Q4_K_M, 6.6GB,
  vision-capable). Loads on use, auto-unloads after 5 minutes.

## pi wiring

- models.json providers: `steambox` (swift-1.5-iq3_xxs, 128K) and
  `ollama` (cloud models).
- settings.json: default model steambox/swift-1.5-iq3_xxs, thinking
  max.
- Changing models.json requires restarting the running pi: a live
  session caches the model catalog.

