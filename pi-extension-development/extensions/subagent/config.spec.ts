import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConfigError,
  loadConfig,
  readConfig,
  SETTINGS_KEY,
  settingsFilePath,
  type ConfigFs,
} from "./config.ts";

/** A complete, valid namespace. Values are not the ones this machine uses. */
const NAMESPACE = {
  model: "other/model",
  outputCap: 1234,
  timeoutMs: 300000,
  probeHost: "other-box.local",
  probePort: 1234,
  probeTimeoutMs: 250,
};

/** An effective settings object carrying the subagent namespace. */
const settingsWith = (value: unknown) => ({ [SETTINGS_KEY]: value });

const isConfigError = (key: string) => (error: unknown) =>
  error instanceof ConfigError && error.key === key;

test("a fully specified namespace is read field by field", () => {
  assert.deepEqual(readConfig(settingsWith(NAMESPACE)), NAMESPACE);
});

test("no settings object is an error, not a set of defaults", () => {
  for (const bad of [undefined, null, "text", 42]) {
    assert.throws(
      () => readConfig(bad),
      (error: unknown) => error instanceof ConfigError && error.key === SETTINGS_KEY,
      `${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test("an absent namespace is an error, not a set of defaults", () => {
  assert.throws(
    () => readConfig({ defaultModel: "x" }),
    (error: unknown) => error instanceof ConfigError && error.key === SETTINGS_KEY,
  );
});

test("every key is required", () => {
  for (const key of Object.keys(NAMESPACE)) {
    const partial: Record<string, unknown> = { ...NAMESPACE };
    delete partial[key];
    assert.throws(
      () => readConfig(settingsWith(partial)),
      isConfigError(key),
      `${key} must be required`,
    );
  }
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
  assert.throws(
    () => readConfig(settingsWith({ ...NAMESPACE, probePost: 8080 })),
    isConfigError("probePost"),
  );
});

test("the model must be a non-empty string", () => {
  assert.throws(
    () => readConfig(settingsWith({ ...NAMESPACE, model: "" })),
    isConfigError("model"),
  );
  assert.throws(
    () => readConfig(settingsWith({ ...NAMESPACE, model: "   " })),
    isConfigError("model"),
  );
  assert.throws(() => readConfig(settingsWith({ ...NAMESPACE, model: 7 })), isConfigError("model"));
  assert.equal(
    readConfig(settingsWith({ ...NAMESPACE, model: " other/model " })).model,
    "other/model",
  );
});

test("integer settings reject floats, strings, and out-of-range values", () => {
  const cases: [string, unknown][] = [
    ["outputCap", 0],
    ["outputCap", -5],
    ["outputCap", 1.5],
    ["outputCap", "1234"],
    ["probePort", 0],
    ["probePort", 65536],
    ["probeTimeoutMs", 0],
  ];
  for (const [key, value] of cases) {
    assert.throws(
      () => readConfig(settingsWith({ ...NAMESPACE, [key]: value })),
      isConfigError(key),
      `${key}=${String(value)} must be rejected`,
    );
  }
  assert.equal(readConfig(settingsWith({ ...NAMESPACE, probePort: 65535 })).probePort, 65535);
});

test("a zero deadline stays legal because it disables the timeout", () => {
  assert.equal(readConfig(settingsWith({ ...NAMESPACE, timeoutMs: 0 })).timeoutMs, 0);
  assert.throws(
    () => readConfig(settingsWith({ ...NAMESPACE, timeoutMs: -1 })),
    isConfigError("timeoutMs"),
  );
});

test("an empty probe host stays legal because it disables the probe", () => {
  assert.equal(readConfig(settingsWith({ ...NAMESPACE, probeHost: "" })).probeHost, "");
  assert.throws(
    () => readConfig(settingsWith({ ...NAMESPACE, probeHost: 8080 })),
    isConfigError("probeHost"),
  );
});

test("ConfigError names the key it was given, and carries no path for settings", () => {
  const withKey = new ConfigError("boom", "probePort");
  assert.equal(withKey.name, "ConfigError");
  assert.equal(withKey.key, "probePort");
  assert.equal(withKey.path, undefined);
  assert.equal(new ConfigError("boom").key, undefined);
});

const fakeFs = (files: Record<string, string>): ConfigFs => ({
  readFileSync: (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    return text;
  },
});

test("settingsFilePath honors PI_CODING_AGENT_DIR and defaults to the agent dir", () => {
  assert.equal(settingsFilePath({ PI_CODING_AGENT_DIR: "/cfg" }), "/cfg/settings.json");
  assert.ok(settingsFilePath({}).endsWith("/.pi/agent/settings.json"));
});

test("loadConfig reads the namespace out of the settings file", () => {
  const path = "/cfg/settings.json";
  const text = JSON.stringify({ theme: "x", [SETTINGS_KEY]: NAMESPACE });
  assert.deepEqual(loadConfig(path, fakeFs({ [path]: text })), NAMESPACE);
});

test("loadConfig names the file when it cannot be read", () => {
  assert.throws(() => loadConfig("/nope/settings.json", fakeFs({})), /cannot read \/nope/);
});

test("loadConfig refuses a settings file that is not JSON", () => {
  assert.throws(
    () => loadConfig("/cfg/settings.json", fakeFs({ "/cfg/settings.json": "{" })),
    /is not valid JSON/,
  );
});
