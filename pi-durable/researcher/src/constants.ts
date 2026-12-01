/**
 * constants.ts — shared model constants, kept free of imports so neither
 * harness.ts nor research.ts introduces a module cycle.
 */

export const STEAMBOX_BASE_URL = "http://steamdeck.local:8080/v1";
export const STEAMBOX_PROVIDER_ID = "steambox";
export const STRATA_MODEL_ID = "strata";
export const STRATA_CONTEXT_WINDOW = 262144;
export const STRATA_MAX_TOKENS = 16384;
