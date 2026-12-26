# Local LLM Setup

## Models

- Default: `steambox/nemochonk-ultra` (`NemoChonk Ultra`) on the SteamOS box,
  served by Strata.
- NemoChonk reasoning effort: `low`, `high`, or `max`; default `high`.
- Vision on demand: `qwen3.5:9b-q4_k_m` on the Mac via Ollama.

## SteamOS box

- Hardware: RX 9070 XT 16GB (gfx1201, RDNA4), Ryzen 5 5600X, 64GB DDR4
  at 3600 MT/s, 1TB NVMe.
- Engine: Strata, run bare on the host. Bundled ROCm wheels, nothing
  installed at system level, survives SteamOS updates. Never pacman.
- API: OpenAI-compatible on 0.0.0.0:8080 (LAN, no API key). One request
  at a time.

### Launch command

In `~/.bashrc` on the box:

```sh
strata-up() {
  command strata launch \
    --restart \
    --family nemochonk \
    --model ultra \
    --context 256k \
    --vision off \
    --mtp off \
    --tune skip \
    --access lan \
    --no-api-key \
    --port 8080 \
    --parallel 1
}
```

Both use `--restart`, so only one model runs at a time.

### Disable sleep/suspend

Masking links the sleep targets to /dev/null - nothing can start a
sleep, not KDE, not logind, not a cron. Run on the box, one line per
paste (needs deck password):

```sh
sudo systemctl mask sleep.target
```

```sh
sudo systemctl mask suspend.target
```

```sh
sudo systemctl mask hibernate.target
```

```sh
sudo systemctl mask hybrid-sleep.target
```

Verify:

```sh
systemctl status suspend.target | head -3
```

Expect `Loaded: masked`.

After a SteamOS update, check the masks again. Expect `masked` for all four;
rerun the mask command if any are not.

```sh
systemctl is-enabled sleep.target suspend.target hibernate.target hybrid-sleep.target
```

Undo:

```sh
sudo systemctl unmask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

## Mac

- M1 Pro, 16GB RAM. Runs pi + Ollama.
- Ollama serves the web search relay (@ollama/pi-web-search hits
  localhost:11434). Keep Ollama running and signed in.
- Vision model on demand: `qwen3.5:9b-q4_k_m` (Q4_K_M, 6.6GB,
  vision-capable). Loads on use, auto-unloads after 5 minutes.

