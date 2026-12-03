import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  BACKGROUND_TOKENS,
  BASE_URL,
  buildRegistry,
  compactionSettings,
  durableDirPath,
  harnessSettings,
  KEEP_RECENT_TOKENS,
  MODEL_CONTEXT_WINDOW,
  MODEL_ID,
  MODEL_MAX_TOKENS,
  modelDefinition,
  modelProvider,
  openHarness,
  pidFilePath,
  PROVIDER_ID,
  reportsDirPath,
  RESERVE_TOKENS,
  researchDbPath,
  type HarnessOpener,
} from "./harness.ts";
import type { WebApi } from "./web.ts";

const fakeWeb: WebApi = {
  search: async () => [],
  fetchPage: async () => ({ title: "", content: "" }),
};

const fakeStorage = {} as unknown as Storage;

test("modelDefinition carries the worker model catalog fields", () => {
  const model = modelDefinition();
  assert.equal(model.id, MODEL_ID);
  assert.equal(model.provider, PROVIDER_ID);
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, BASE_URL);
  assert.equal(model.reasoning, true);
  assert.equal(model.contextWindow, MODEL_CONTEXT_WINDOW);
  assert.equal(model.maxTokens, MODEL_MAX_TOKENS);
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.cost.input, 0);
});

test("modelDefinition honors a custom baseUrl", () => {
  assert.equal(modelDefinition("http://other:1/v1").baseUrl, "http://other:1/v1");
});

test("modelProvider exposes the worker model", () => {
  const provider = modelProvider();
  assert.equal(provider.id, PROVIDER_ID);
  assert.equal(provider.baseUrl, BASE_URL);
  const models = provider.getModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, MODEL_ID);
});

test("modelProvider resolves keyless auth for the local server", async () => {
  // Regression: auth resolved to {}, pi-ai reported "No API key for
  // provider", and every worker run died with model_error.
  const provider = modelProvider();
  const resolve = provider.auth?.apiKey?.resolve;
  assert.ok(resolve !== undefined);
  const result = await resolve({
    ctx: { env: async () => undefined, fileExists: async () => false },
    signal: new AbortController().signal,
  });
  assert.equal(result?.auth.apiKey, "ollama");
  assert.equal(result?.source, PROVIDER_ID);
});

test("compactionSettings mirrors pi's 80% reserve with background start", () => {
  const settings = compactionSettings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.reserveTokens, RESERVE_TOKENS);
  assert.equal(settings.keepRecentTokens, KEEP_RECENT_TOKENS);
  assert.equal(settings.backgroundTokens, BACKGROUND_TOKENS);
  const override = settings.modelOverrides?.[`${PROVIDER_ID}/${MODEL_ID}`];
  assert.deepEqual(override, {
    reserveTokens: RESERVE_TOKENS,
    backgroundTokens: BACKGROUND_TOKENS,
  });
});

test("harnessSettings wraps the compaction policy", () => {
  assert.deepEqual(harnessSettings().compaction, compactionSettings());
});

test("buildRegistry installs the research extension", () => {
  const registry = buildRegistry(fakeWeb);
  assert.ok(registry !== undefined);
});

test("path helpers resolve under the durable dir", () => {
  assert.equal(durableDirPath("/home/x"), join("/home/x", ".pi", "agent", "durable"));
  assert.equal(researchDbPath("/home/x"), join(durableDirPath("/home/x"), "research.sqlite"));
  assert.equal(reportsDirPath("/home/x"), join(durableDirPath("/home/x"), "reports"));
  assert.equal(pidFilePath("/home/x"), join(durableDirPath("/home/x"), "research.pid"));
});

test("openHarness builds models, registry, and settings and delegates to the opener", async () => {
  let opened:
    | {
        storage: Storage;
        options: { models: unknown; registry: unknown; settings: unknown };
        context: Context;
      }
    | undefined;
  const opener: HarnessOpener = async (storage, options, context) => {
    opened = { storage, options, context };
    return { marker: "harness" } as unknown as Harness;
  };
  const harness = await openHarness({ storage: fakeStorage, web: fakeWeb, opener });

  assert.deepEqual(harness, { marker: "harness" } as unknown as Harness);
  assert.ok(opened !== undefined);
  assert.equal(opened.storage, fakeStorage);
  assert.equal(opened.context, BACKGROUND_CONTEXT);
  assert.deepEqual(opened.options.settings, harnessSettings());
  assert.ok(opened.options.models !== undefined);
  assert.ok(opened.options.registry !== undefined);
});
