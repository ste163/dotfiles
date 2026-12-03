import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  DEFAULT_BASE_URL,
  DEFAULT_CONTAINER_PREFIX,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_PROBE_HOST,
  DEFAULT_PROBE_PORT,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TASK_IMAGE,
  DEFAULT_WORKSPACE,
  readConstants,
} from "./constants.ts";

test("readConstants returns every default with an empty environment", () => {
  const constants = readConstants({});
  assert.equal(constants.baseUrl, DEFAULT_BASE_URL);
  assert.equal(constants.baseUrl, "http://steamdeck.local:8080/v1");
  assert.equal(constants.providerId, DEFAULT_PROVIDER_ID);
  assert.equal(constants.modelId, DEFAULT_MODEL_ID);
  assert.equal(constants.modelId, "swift-1.5-iq3_xxs");
  assert.equal(constants.modelContextWindow, DEFAULT_MODEL_CONTEXT_WINDOW);
  assert.equal(constants.modelContextWindow, 262144);
  assert.equal(constants.modelMaxTokens, DEFAULT_MODEL_MAX_TOKENS);
  assert.equal(constants.modelMaxTokens, 16384);
  assert.equal(constants.probeHost, DEFAULT_PROBE_HOST);
  assert.equal(constants.probeHost, "steamdeck.local");
  assert.equal(constants.probePort, DEFAULT_PROBE_PORT);
  assert.equal(constants.probePort, 8080);
  assert.equal(constants.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  assert.equal(constants.probeTimeoutMs, 5000);
  assert.equal(constants.taskImage, DEFAULT_TASK_IMAGE);
  assert.equal(constants.taskImage, "deep-task-base:latest");
  assert.equal(constants.workspace, DEFAULT_WORKSPACE);
  assert.equal(constants.workspace, "/work/repo");
  assert.equal(constants.containerPrefix, DEFAULT_CONTAINER_PREFIX);
  assert.equal(constants.containerPrefix, "deep-task-");
});

test("readConstants defaults every key when the env keys are undefined", () => {
  const constants = readConstants({
    BASE_URL: undefined,
    PROVIDER_ID: undefined,
    MODEL_ID: undefined,
    MODEL_CONTEXT_WINDOW: undefined,
    MODEL_MAX_TOKENS: undefined,
    PROBE_HOST: undefined,
    PROBE_PORT: undefined,
    PROBE_TIMEOUT_MS: undefined,
    TASK_IMAGE: undefined,
    WORKSPACE: undefined,
    CONTAINER_PREFIX: undefined,
  });
  assert.deepEqual(constants, readConstants({}));
});

test("readConstants honors string env overrides", () => {
  const constants = readConstants({
    BASE_URL: "http://otherbox:1234/v1",
    PROVIDER_ID: "labbox",
    MODEL_ID: "some-other-model",
    PROBE_HOST: "10.0.0.9",
    TASK_IMAGE: "my-base:v2",
    WORKSPACE: "/srv/task",
    CONTAINER_PREFIX: "dt-",
  });
  assert.equal(constants.baseUrl, "http://otherbox:1234/v1");
  assert.equal(constants.providerId, "labbox");
  assert.equal(constants.modelId, "some-other-model");
  assert.equal(constants.probeHost, "10.0.0.9");
  assert.equal(constants.taskImage, "my-base:v2");
  assert.equal(constants.workspace, "/srv/task");
  assert.equal(constants.containerPrefix, "dt-");
  assert.equal(constants.modelContextWindow, DEFAULT_MODEL_CONTEXT_WINDOW);
  assert.equal(constants.probePort, DEFAULT_PROBE_PORT);
});

test("readConstants honors numeric env overrides", () => {
  const constants = readConstants({
    MODEL_CONTEXT_WINDOW: "131072",
    MODEL_MAX_TOKENS: "8192",
    PROBE_PORT: "11434",
    PROBE_TIMEOUT_MS: "250",
  });
  assert.equal(constants.modelContextWindow, 131072);
  assert.equal(constants.modelMaxTokens, 8192);
  assert.equal(constants.probePort, 11434);
  assert.equal(constants.probeTimeoutMs, 250);
});

test("readConstants trims surrounding whitespace on every value", () => {
  const constants = readConstants({
    BASE_URL: "  http://spaced:9/v1  ",
    MODEL_CONTEXT_WINDOW: "  4096 ",
    PROBE_TIMEOUT_MS: " 42 ",
    TASK_IMAGE: "  my-base:v3  ",
    WORKSPACE: "  /work/other  ",
    CONTAINER_PREFIX: "  dt- ",
  });
  assert.equal(constants.baseUrl, "http://spaced:9/v1");
  assert.equal(constants.modelContextWindow, 4096);
  assert.equal(constants.probeTimeoutMs, 42);
  assert.equal(constants.taskImage, "my-base:v3");
  assert.equal(constants.workspace, "/work/other");
  assert.equal(constants.containerPrefix, "dt-");
});

test("readConstants falls back to defaults for invalid numeric values", () => {
  const invalid = ["abc", "12x", "", "  ", "NaN", "0", "-5", "Infinity"];
  const numericKeys = [
    "MODEL_CONTEXT_WINDOW",
    "MODEL_MAX_TOKENS",
    "PROBE_PORT",
    "PROBE_TIMEOUT_MS",
  ];
  for (const key of numericKeys) {
    for (const value of invalid) {
      const constants = readConstants({ [key]: value });
      if (key === "MODEL_CONTEXT_WINDOW") {
        assert.equal(constants.modelContextWindow, DEFAULT_MODEL_CONTEXT_WINDOW, `${key}=${value}`);
      }
      if (key === "MODEL_MAX_TOKENS") {
        assert.equal(constants.modelMaxTokens, DEFAULT_MODEL_MAX_TOKENS, `${key}=${value}`);
      }
      if (key === "PROBE_PORT") {
        assert.equal(constants.probePort, DEFAULT_PROBE_PORT, `${key}=${value}`);
      }
      if (key === "PROBE_TIMEOUT_MS") {
        assert.equal(constants.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS, `${key}=${value}`);
      }
    }
  }
});

test("readConstants falls back to defaults for blank string values", () => {
  const constants = readConstants({
    BASE_URL: "",
    PROVIDER_ID: "   ",
    MODEL_ID: "",
    PROBE_HOST: "",
    TASK_IMAGE: "",
    WORKSPACE: "   ",
    CONTAINER_PREFIX: "",
  });
  assert.equal(constants.baseUrl, DEFAULT_BASE_URL);
  assert.equal(constants.providerId, DEFAULT_PROVIDER_ID);
  assert.equal(constants.modelId, DEFAULT_MODEL_ID);
  assert.equal(constants.probeHost, DEFAULT_PROBE_HOST);
  assert.equal(constants.taskImage, DEFAULT_TASK_IMAGE);
  assert.equal(constants.workspace, DEFAULT_WORKSPACE);
  assert.equal(constants.containerPrefix, DEFAULT_CONTAINER_PREFIX);
});

test("readConstants defaults to process.env when called with no argument", () => {
  assert.deepEqual(readConstants(), readConstants(process.env));
});
