import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, Storage } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  BACKGROUND_TOKENS,
  buildRegistry,
  compactionSettings,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  deepTaskDbPath,
  durableDirPath,
  ensureRootConversation,
  harnessSettings,
  KEEP_RECENT_TOKENS,
  makeProbe,
  modelDefinition,
  modelProvider,
  openHarness,
  RESERVE_TOKENS,
  resumeHarness,
  type HarnessOpener,
  type ProbeFn,
  type TcpConnect,
} from "./harness.ts";

const fakeStorage = {} as unknown as Storage;

const refusalConnect: TcpConnect = (_host, _port, _timeoutMs, onOutcome) => {
  onOutcome({ ok: false, error: "connect ECONNREFUSED 10.0.0.5:8080" });
  return { destroy: () => undefined };
};

const timeoutConnect: TcpConnect = (_host, _port, _timeoutMs, onOutcome) => {
  onOutcome({ ok: false, error: "probe timeout" });
  return { destroy: () => undefined };
};

test("modelDefinition carries the worker model catalog fields", () => {
  const model = modelDefinition();
  assert.equal(model.id, DEFAULT_MODEL_ID);
  assert.equal(model.provider, DEFAULT_PROVIDER_ID);
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, DEFAULT_BASE_URL);
  assert.equal(model.reasoning, true);
  assert.equal(model.contextWindow, DEFAULT_MODEL_CONTEXT_WINDOW);
  assert.equal(model.maxTokens, DEFAULT_MODEL_MAX_TOKENS);
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.cost.input, 0);
});

test("modelDefinition honors a custom baseUrl", () => {
  assert.equal(modelDefinition("http://other:1/v1").baseUrl, "http://other:1/v1");
});

test("modelProvider exposes the worker model", () => {
  const provider = modelProvider();
  assert.equal(provider.id, DEFAULT_PROVIDER_ID);
  assert.equal(provider.baseUrl, DEFAULT_BASE_URL);
  const models = provider.getModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, DEFAULT_MODEL_ID);
});

test("modelProvider resolves keyless auth for the LAN model box", async () => {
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
  assert.equal(result?.source, DEFAULT_PROVIDER_ID);
});

test("compactionSettings mirrors pi's 80% reserve with background start", () => {
  const settings = compactionSettings();
  assert.equal(settings.enabled, true);
  assert.equal(settings.reserveTokens, RESERVE_TOKENS);
  assert.equal(settings.keepRecentTokens, KEEP_RECENT_TOKENS);
  assert.equal(settings.backgroundTokens, BACKGROUND_TOKENS);
  const override = settings.modelOverrides?.[`${DEFAULT_PROVIDER_ID}/${DEFAULT_MODEL_ID}`];
  assert.deepEqual(override, {
    reserveTokens: RESERVE_TOKENS,
    backgroundTokens: BACKGROUND_TOKENS,
  });
});

test("harnessSettings wraps the compaction policy", () => {
  assert.deepEqual(harnessSettings().compaction, compactionSettings());
});

test("buildRegistry returns a registry for the worker tools", () => {
  assert.ok(buildRegistry() !== undefined);
});

test("path helpers resolve under the durable dir", () => {
  assert.equal(durableDirPath("/home/x"), join("/home/x", ".pi", "agent", "durable"));
  assert.equal(deepTaskDbPath("/home/x"), join(durableDirPath("/home/x"), "deep-task.sqlite"));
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
  const harness = await openHarness({ storage: fakeStorage, opener });

  assert.deepEqual(harness, { marker: "harness" } as unknown as Harness);
  assert.ok(opened !== undefined);
  assert.equal(opened.storage, fakeStorage);
  assert.equal(opened.context, BACKGROUND_CONTEXT);
  assert.deepEqual(opened.options.settings, harnessSettings());
  assert.ok(opened.options.models !== undefined);
  assert.ok(opened.options.registry !== undefined);
});

test("ensureRootConversation returns the harness root with the background context", async () => {
  const events: Context[] = [];
  const rootConversation = { marker: "root" } as unknown as Conversation;
  const harness = {
    root: async (context: Context) => {
      events.push(context);
      return rootConversation;
    },
  } as unknown as Harness;

  const conversation = await ensureRootConversation(harness);
  assert.equal(conversation, rootConversation);
  assert.deepEqual(events, [BACKGROUND_CONTEXT]);
});

test("ensureRootConversation honors an explicit context", async () => {
  const events: Context[] = [];
  const rootConversation = { marker: "root" } as unknown as Conversation;
  const context = { marker: "context" } as unknown as Context;
  const harness = {
    root: async (ctx: Context) => {
      events.push(ctx);
      return rootConversation;
    },
  } as unknown as Harness;

  const conversation = await ensureRootConversation(harness, context);
  assert.equal(conversation, rootConversation);
  assert.deepEqual(events, [context]);
});

test("resumeHarness enables scheduling on the opened harness", () => {
  let resumes = 0;
  const harness = {
    resume: () => {
      resumes += 1;
    },
  } as unknown as Harness;

  resumeHarness(harness);
  assert.equal(resumes, 1);
});

test("makeProbe resolves ok when the connector connects", async () => {
  const attempts: { host: string; port: number; timeoutMs: number }[] = [];
  const connect: TcpConnect = (host, port, timeoutMs, onOutcome) => {
    attempts.push({ host, port, timeoutMs });
    onOutcome({ ok: true });
    return { destroy: () => undefined };
  };
  const probe: ProbeFn = makeProbe(connect);

  const result = await probe("steamdeck.local", 8080, 5000);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(attempts, [{ host: "steamdeck.local", port: 8080, timeoutMs: 5000 }]);
});

test("makeProbe resolves the connector's refusal text", async () => {
  const result = await makeProbe(refusalConnect)("steamdeck.local", 8080, 5000);
  assert.deepEqual(result, { ok: false, error: "connect ECONNREFUSED 10.0.0.5:8080" });
});

test("makeProbe resolves the connector's timeout text", async () => {
  const result = await makeProbe(timeoutConnect)("steamdeck.local", 8080, 1);
  assert.deepEqual(result, { ok: false, error: "probe timeout" });
});

test("makeProbe never rejects and settles on the first outcome", async () => {
  let outcomeCount = 0;
  const connect: TcpConnect = (_host, _port, _timeoutMs, onOutcome) => {
    onOutcome({ ok: false, error: "probe aborted" });
    onOutcome({ ok: true });
    outcomeCount += 1;
    return { destroy: () => undefined };
  };

  const result = await makeProbe(connect)("steamdeck.local", 8080, 5000);
  assert.equal(outcomeCount, 1);
  assert.deepEqual(result, { ok: false, error: "probe aborted" });
});

test("makeProbe defaults to the TCP connector without opening a socket", () => {
  // Only the factory runs here: the connector body needs a real socket, and
  // specs never touch the network.
  const probe = makeProbe();
  assert.equal(typeof probe, "function");
});
