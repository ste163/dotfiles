/** Env-driven subagent wiring. Pure so specs need no environment. */

export interface SubagentConfig {
  /** `provider/model` string passed to the subagent pi's --model flag. */
  model: string;
  /** Byte cap on the subagent summary returned to the orchestrator. */
  outputCap: number;
  /** Hard per-task deadline; the subagent process is killed past it. 0 disables. */
  timeoutMs: number;
  /** Model host probed for liveness before spawning. Empty disables it. */
  probeHost: string;
  /** Port the model host answers on. */
  probePort: number;
  /** Abort budget for the liveness probe in ms. */
  probeTimeoutMs: number;
}

export const DEFAULT_MODEL = "steambox/swift-1.5-iq3_xxs";
export const DEFAULT_OUTPUT_CAP = 50 * 1024;
/** 30 minutes: a delegated task may run long, the probe makes fast failure the norm. */
export const DEFAULT_TIMEOUT_MS = 1800000;
export const DEFAULT_PROBE_HOST = "steamdeck.local";
export const DEFAULT_PROBE_PORT = 8080;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

function parsePositiveInt(raw: string | undefined, fallback: number, allowZero: boolean): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero) return parsed >= 0 ? parsed : fallback;
  return parsed > 0 ? parsed : fallback;
}

export function readConfig(env: Record<string, string | undefined> = process.env): SubagentConfig {
  return {
    model: env["SUBAGENT_MODEL"] ?? DEFAULT_MODEL,
    outputCap: parsePositiveInt(env["SUBAGENT_OUTPUT_CAP"], DEFAULT_OUTPUT_CAP, false),
    timeoutMs: parsePositiveInt(env["SUBAGENT_TIMEOUT_MS"], DEFAULT_TIMEOUT_MS, true),
    probeHost: env["SUBAGENT_PROBE_HOST"] ?? DEFAULT_PROBE_HOST,
    probePort: parsePositiveInt(env["SUBAGENT_PROBE_PORT"], DEFAULT_PROBE_PORT, false),
    probeTimeoutMs: parsePositiveInt(
      env["SUBAGENT_PROBE_TIMEOUT_MS"],
      DEFAULT_PROBE_TIMEOUT_MS,
      false,
    ),
  };
}
