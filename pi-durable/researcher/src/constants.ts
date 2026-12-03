/**
 * constants.ts — runtime wiring for the worker model, kept generic so any
 * OpenAI-compatible endpoint works. Production defaults point at the local
 * model box; tests and smoke runs override via environment variables.
 */

export const BASE_URL = process.env["BASE_URL"] ?? "http://steamdeck.local:8080/v1";
export const PROVIDER_ID = process.env["PROVIDER_ID"] ?? "steambox";
export const MODEL_ID = process.env["MODEL_ID"] ?? "swift-1.5-iq3_xxs";
export const MODEL_CONTEXT_WINDOW = Number(process.env["MODEL_CONTEXT_WINDOW"] ?? 262144);
export const MODEL_MAX_TOKENS = Number(process.env["MODEL_MAX_TOKENS"] ?? 16384);
