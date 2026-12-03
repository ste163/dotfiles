/**
 * harness.ts — assembles the pi-durable Harness for the researcher.
 *
 * Model backend is the local model box (same endpoint pi's models.json
 * uses); the harness compacts the worker conversation with the same 80%
 * reserve pi applies, plus an earlier background start so long research runs
 * never stall on a summary.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { Model, Provider } from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type CompactionSettings,
  type HarnessSettings,
  type Registry,
  type Storage,
} from "@earendil-works/pi-durable";
import { join } from "node:path";
import {
  BASE_URL,
  MODEL_CONTEXT_WINDOW,
  MODEL_ID,
  MODEL_MAX_TOKENS,
  PROVIDER_ID,
} from "./constants.ts";
import { researchExtension } from "./research.ts";
import type { WebApi } from "./web.ts";

export {
  BASE_URL,
  MODEL_CONTEXT_WINDOW,
  MODEL_ID,
  MODEL_MAX_TOKENS,
  PROVIDER_ID,
} from "./constants.ts";

export const RESERVE_TOKENS = 52429;
export const KEEP_RECENT_TOKENS = 20000;
export const BACKGROUND_TOKENS = 65536;

export function modelDefinition(baseUrl: string = BASE_URL): Model<"openai-completions"> {
  return {
    id: MODEL_ID,
    name: "Worker model",
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: MODEL_CONTEXT_WINDOW,
    maxTokens: MODEL_MAX_TOKENS,
  };
}

export function modelProvider(baseUrl: string = BASE_URL): Provider<"openai-completions"> {
  return createProvider({
    id: PROVIDER_ID,
    name: "Model box",
    baseUrl,
    auth: {
      apiKey: {
        name: "No key (local server)",
        resolve: async () => ({ auth: { apiKey: "ollama" }, source: PROVIDER_ID }),
      },
    },
    models: [modelDefinition(baseUrl)],
    api: openAICompletionsApi(),
  });
}

/** Compaction mirror of pi's settings, keyed to the worker model. */
export function compactionSettings(): CompactionSettings {
  const key = `${PROVIDER_ID}/${MODEL_ID}`;
  return {
    enabled: true,
    reserveTokens: RESERVE_TOKENS,
    keepRecentTokens: KEEP_RECENT_TOKENS,
    backgroundTokens: BACKGROUND_TOKENS,
    modelOverrides: {
      [key]: { reserveTokens: RESERVE_TOKENS, backgroundTokens: BACKGROUND_TOKENS },
    },
  };
}

export function harnessSettings(): HarnessSettings {
  return { compaction: compactionSettings() };
}

export function buildRegistry(web: WebApi): Registry {
  const registry = createRegistry();
  registry.install(researchExtension(web));
  return registry;
}

/** Injected opener seam; production passes Harness.open (see entry.ts). */
export type HarnessOpener = (
  storage: Storage,
  options: { models: unknown; registry: unknown; settings: unknown },
  context: Context,
) => Promise<Harness>;

export interface OpenHarnessDeps {
  storage: Storage;
  web: WebApi;
  opener: HarnessOpener;
}

/** Opens the harness with defaults; storage and opener are injected for tests. */
export async function openHarness(deps: OpenHarnessDeps): Promise<Harness> {
  const models = createModels();
  models.setProvider(modelProvider());
  const registry = buildRegistry(deps.web);
  const settings = harnessSettings();
  return deps.opener(deps.storage, { models, registry, settings }, BACKGROUND_CONTEXT);
}

/** Durable state root under the pi agent directory. */
export function durableDirPath(homeDir: string): string {
  return join(homeDir, ".pi", "agent", "durable");
}

export function researchDbPath(homeDir: string): string {
  return join(durableDirPath(homeDir), "research.sqlite");
}

export function reportsDirPath(homeDir: string): string {
  return join(durableDirPath(homeDir), "reports");
}

export function pidFilePath(homeDir: string): string {
  return join(durableDirPath(homeDir), "research.pid");
}
