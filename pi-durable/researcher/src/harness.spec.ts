import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  BACKGROUND_TOKENS,
  buildRegistry,
  compactionSettings,
  durableDirPath,
  harnessSettings,
  KEEP_RECENT_TOKENS,
  openHarness,
  pidFilePath,
  reportsDirPath,
  RESERVE_TOKENS,
  researchDbPath,
  STEAMBOX_BASE_URL,
  STEAMBOX_PROVIDER_ID,
  steamboxProvider,
  STRATA_CONTEXT_WINDOW,
  STRATA_MAX_TOKENS,
  STRATA_MODEL_ID,
  strataModel,
  type HarnessOpener,
} from "./harness.ts";
import type { WebApi } from "./web.ts";

const fakeWeb: WebApi = {
  search: async () => [],
  fetchPage: async () => ({ title: "", content: "" }),
};

const fakeStorage = {} as unknown as Storage;

test("strataModel carries the steambox catalog fields", () => {
  const model = strataModel();
  assert.equal(model.id, STRATA_MODEL_ID);
  assert.equal(model.provider, STEAMBOX_PROVIDER_ID);
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, STEAMBOX_BASE_URL);
  assert.equal(model.reasoning, true);
  assert.equal(model.contextWindow, STRATA_CONTEXT_WINDOW);
  assert.equal(model.maxTokens, STRATA_MAX_TOKENS);
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.cost.input, 0);
});

test("strataModel honors a custom baseUrl", () => {
  assert.equal(strataModel("http://other:1/v1").baseUrl, "http://other:1/v1");
});

test("steamboxProvider exposes the strata model", () => {
  const provider = steamboxProvider();
  assert.equal(provider.id, STEAMBOX_PROVIDER_ID);
  assert.equal(provider.baseUrl, STEAMBOX_BASE_URL);
  const models = provider.getModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, STRATA_MODEL_ID);
});

test("compactionSettings mirrors pi's 80% reserve with background start", () => {
  const settings = compactionSettings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.reserveTokens, RESERVE_TOKENS);
  assert.equal(settings.keepRecentTokens, KEEP_RECENT_TOKENS);
  assert.equal(settings.backgroundTokens, BACKGROUND_TOKENS);
  const override = settings.modelOverrides?.[`${STEAMBOX_PROVIDER_ID}/${STRATA_MODEL_ID}`];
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
