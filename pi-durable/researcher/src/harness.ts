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
import type { ResearcherConfig } from "./config.ts";
import { researchExtension } from "./research.ts";
import type { WebApi } from "./web.ts";

export function modelDefinition(
  config: ResearcherConfig,
  baseUrl: string = config.baseUrl,
): Model<"openai-completions"> {
  return {
    id: config.modelId,
    name: "Worker model",
    api: "openai-completions",
    provider: config.providerId,
    baseUrl,
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.modelContextWindow,
    maxTokens: config.modelMaxTokens,
  };
}

export function modelProvider(
  config: ResearcherConfig,
  baseUrl: string = config.baseUrl,
): Provider<"openai-completions"> {
  return createProvider({
    id: config.providerId,
    name: "Model box",
    baseUrl,
    auth: {
      apiKey: {
        name: "No key (local server)",
        resolve: async () => ({ auth: { apiKey: "ollama" }, source: config.providerId }),
      },
    },
    models: [modelDefinition(config, baseUrl)],
    api: openAICompletionsApi(),
  });
}

/** Compaction mirror of pi's settings, keyed to the worker model. */
export function compactionSettings(config: ResearcherConfig): CompactionSettings {
  const key = `${config.providerId}/${config.modelId}`;
  return {
    enabled: true,
    reserveTokens: config.reserveTokens,
    keepRecentTokens: config.keepRecentTokens,
    backgroundTokens: config.backgroundTokens,
    modelOverrides: {
      [key]: {
        reserveTokens: config.reserveTokens,
        backgroundTokens: config.backgroundTokens,
      },
    },
  };
}

export function harnessSettings(config: ResearcherConfig): HarnessSettings {
  return { compaction: compactionSettings(config) };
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
  config: ResearcherConfig;
  opener: HarnessOpener;
}

/** Opens the harness with the given config; storage and opener are injected for tests. */
export async function openHarness(deps: OpenHarnessDeps): Promise<Harness> {
  const models = createModels();
  models.setProvider(modelProvider(deps.config));
  const registry = buildRegistry(deps.web);
  const settings = harnessSettings(deps.config);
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
