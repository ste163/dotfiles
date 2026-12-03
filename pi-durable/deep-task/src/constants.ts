/**
 * constants.ts — runtime wiring for the deep-task runner, kept generic so any
 * OpenAI-compatible endpoint works. The model runs on the Steam box and the
 * Mac reaches it over LAN, so the defaults point at the box's LAN endpoint
 * (never a loopback one). Tests and smoke runs override via environment
 * variables; an invalid numeric value falls back to its default.
 */

export const DEFAULT_BASE_URL = "http://steamdeck.local:8080/v1";
export const DEFAULT_PROVIDER_ID = "steambox";
export const DEFAULT_MODEL_ID = "swift-1.5-iq3_xxs";
export const DEFAULT_MODEL_CONTEXT_WINDOW = 262144;
export const DEFAULT_MODEL_MAX_TOKENS = 16384;
export const DEFAULT_PROBE_HOST = "steamdeck.local";
export const DEFAULT_PROBE_PORT = 8080;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_TASK_IMAGE = "deep-task-base:latest";
export const DEFAULT_WORKSPACE = "/work/repo";
export const DEFAULT_CONTAINER_PREFIX = "deep-task-";

/** Resolved deep-task wiring: model endpoint, worker model, liveness probe, container layout. */
export interface DeepTaskConstants {
  baseUrl: string;
  providerId: string;
  modelId: string;
  modelContextWindow: number;
  modelMaxTokens: number;
  probeHost: string;
  probePort: number;
  probeTimeoutMs: number;
  taskImage: string;
  workspace: string;
  containerPrefix: string;
}

/** A blank/absent value keeps the default; anything else wins. */
function readString(
  env: Record<string, string | undefined>,
  key: string,
  fallback: string,
): string {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  return trimmed === "" ? fallback : trimmed;
}

/** A non-numeric, non-finite, or non-positive value keeps the default. */
function readNumber(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

export function readConstants(
  env: Record<string, string | undefined> = process.env,
): DeepTaskConstants {
  return {
    baseUrl: readString(env, "BASE_URL", DEFAULT_BASE_URL),
    providerId: readString(env, "PROVIDER_ID", DEFAULT_PROVIDER_ID),
    modelId: readString(env, "MODEL_ID", DEFAULT_MODEL_ID),
    modelContextWindow: readNumber(env, "MODEL_CONTEXT_WINDOW", DEFAULT_MODEL_CONTEXT_WINDOW),
    modelMaxTokens: readNumber(env, "MODEL_MAX_TOKENS", DEFAULT_MODEL_MAX_TOKENS),
    probeHost: readString(env, "PROBE_HOST", DEFAULT_PROBE_HOST),
    probePort: readNumber(env, "PROBE_PORT", DEFAULT_PROBE_PORT),
    probeTimeoutMs: readNumber(env, "PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS),
    taskImage: readString(env, "TASK_IMAGE", DEFAULT_TASK_IMAGE),
    workspace: readString(env, "WORKSPACE", DEFAULT_WORKSPACE),
    containerPrefix: readString(env, "CONTAINER_PREFIX", DEFAULT_CONTAINER_PREFIX),
  };
}
