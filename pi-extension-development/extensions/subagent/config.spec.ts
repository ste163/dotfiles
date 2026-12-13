import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, readConfig, SETTINGS_DEFAULTS, SETTINGS_KEY } from "./config.ts";

/** An effective settings object carrying the subagent namespace. */
const settingsWith = (value: unknown) => ({ [SETTINGS_KEY]: value });

const isConfigError = (key: string) => (error: unknown) =>
  error instanceof ConfigError && error.key === key;

test("an absent settings object falls back to every default", () => {
  assert.deepEqual(readConfig(undefined), SETTINGS_DEFAULTS);
  assert.deepEqual(readConfig({}), SETTINGS_DEFAULTS);
  assert.deepEqual(readConfig(null), SETTINGS_DEFAULTS);
});

test("an absent namespace falls back to every default", () => {
  assert.deepEqual(readConfig({ defaultModel: "x" }), SETTINGS_DEFAULTS);
});

test("a namespace setting one field keeps the other defaults", () => {
  assert.deepEqual(readConfig(settingsWith({ probePort: 11434 })), {
    ...SETTINGS_DEFAULTS,
    probePort: 11434,
  });
});

test("a fully specified namespace is read field by field", () => {
  assert.deepEqual(
    readConfig(
      settingsWith({
        model: "other/model",
        outputCap: 1234,
        timeoutMs: 300000,
        probeHost: "other-box.local",
        probePort: 1234,
        probeTimeoutMs: 250,
      }),
    ),
    {
      model: "other/model",
      outputCap: 1234,
      timeoutMs: 300000,
      probeHost: "other-box.local",
      probePort: 1234,
      probeTimeoutMs: 250,
    },
  );
});

test("the namespace must be an object", () => {
  for (const bad of ["text", 42, true, [] as unknown]) {
    assert.throws(
      () => readConfig(settingsWith(bad)),
      (error: unknown) => error instanceof ConfigError && error.key === SETTINGS_KEY,
      `${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("an unknown setting fails loudly instead of being ignored", () => {
  assert.throws(() => readConfig(settingsWith({ probePost: 8080 })), isConfigError("probePost"));
});

test("the model must be a non-empty string", () => {
  assert.throws(() => readConfig(settingsWith({ model: "" })), isConfigError("model"));
  assert.throws(() => readConfig(settingsWith({ model: "   " })), isConfigError("model"));
  assert.throws(() => readConfig(settingsWith({ model: 7 })), isConfigError("model"));
  assert.equal(readConfig(settingsWith({ model: " other/model " })).model, "other/model");
});

test("integer settings reject floats, strings, and out-of-range values", () => {
  assert.throws(() => readConfig(settingsWith({ outputCap: 0 })), isConfigError("outputCap"));
  assert.throws(() => readConfig(settingsWith({ outputCap: -5 })), isConfigError("outputCap"));
  assert.throws(() => readConfig(settingsWith({ outputCap: 1.5 })), isConfigError("outputCap"));
  assert.throws(() => readConfig(settingsWith({ outputCap: "1234" })), isConfigError("outputCap"));
  assert.throws(() => readConfig(settingsWith({ probePort: 0 })), isConfigError("probePort"));
  assert.throws(() => readConfig(settingsWith({ probePort: 65536 })), isConfigError("probePort"));
  assert.throws(
    () => readConfig(settingsWith({ probeTimeoutMs: 0 })),
    isConfigError("probeTimeoutMs"),
  );
  assert.equal(readConfig(settingsWith({ probePort: 65535 })).probePort, 65535);
});

test("a zero deadline stays legal because it disables the timeout", () => {
  assert.equal(SETTINGS_DEFAULTS.timeoutMs, 3600000);
  assert.equal(readConfig(settingsWith({ timeoutMs: 0 })).timeoutMs, 0);
  assert.throws(() => readConfig(settingsWith({ timeoutMs: -1 })), isConfigError("timeoutMs"));
  assert.throws(() => readConfig(settingsWith({ timeoutMs: 1.5 })), isConfigError("timeoutMs"));
});

test("an empty probe host stays legal because it disables the probe", () => {
  assert.equal(readConfig(settingsWith({ probeHost: "" })).probeHost, "");
  assert.throws(() => readConfig(settingsWith({ probeHost: 8080 })), isConfigError("probeHost"));
});

test("ConfigError names the key it was given, and only that", () => {
  const withKey = new ConfigError("boom", "probePort");
  assert.equal(withKey.name, "ConfigError");
  assert.equal(withKey.key, "probePort");
  assert.equal(new ConfigError("boom").key, undefined);
});
