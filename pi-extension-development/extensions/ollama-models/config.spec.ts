import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  ConfigError,
  loadConfig,
  readConfig,
  SETTINGS_KEY,
  settingsFilePath,
  validateConfig,
  type ConfigFs,
} from "./config.ts";

const settingsWith = (value: unknown) => ({ [SETTINGS_KEY]: value });

const isConfigError = (key: string) => (error: unknown) =>
  error instanceof ConfigError && error.key === key;

test("rejects a non-object root", () => {
  for (const bad of [42, null, ["x"], "x"]) {
    assert.throws(() => validateConfig(bad), /must be an object/);
  }
});

test("rejects unknown fields", () => {
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: ["a"], modles: ["x"] }),
    /unknown field "modles" \(allowed: baseUrl, models\)/,
  );
});

test("rejects a bad baseUrl", () => {
  assert.throws(() => validateConfig({ models: ["a"] }), /baseUrl must be a string/);
  assert.throws(() => validateConfig({ baseUrl: 42, models: ["a"] }), /baseUrl must be a string/);
  assert.throws(() => validateConfig({ baseUrl: "not a url", models: ["a"] }), /not a valid URL/);
  assert.throws(
    () => validateConfig({ baseUrl: "ftp://x/", models: ["a"] }),
    /must be an http or https URL/,
  );
  assert.throws(
    () => validateConfig({ baseUrl: "http://127.0.0.1:11434/v1", models: ["a"] }),
    /must be the daemon root without a path/,
  );
});

test("rejects a bad models list", () => {
  assert.throws(() => validateConfig({ baseUrl: "http://x/" }), /models must be an array/);
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: "a" }),
    /models must be an array/,
  );
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: [] }),
    /models must not be empty/,
  );
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: ["a", 42] }),
    /models\[1\] must be a non-empty string/,
  );
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: ["a", ""] }),
    /models\[1\] must be a non-empty string/,
  );
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: ["a", "a"] }),
    /duplicate model id "a"/,
  );
});

test("returns the shape it was given", () => {
  assert.deepEqual(
    validateConfig({ baseUrl: "http://127.0.0.1:11434", models: ["a:cloud", "b:cloud"] }),
    {
      baseUrl: "http://127.0.0.1:11434",
      models: ["a:cloud", "b:cloud"],
    },
  );
});

test("every validation error names the key it is about", () => {
  assert.throws(() => validateConfig({ models: ["a"] }), isConfigError("baseUrl"));
  assert.throws(() => validateConfig({ baseUrl: "http://x/" }), isConfigError("models"));
  assert.throws(
    () => validateConfig({ baseUrl: "http://x/", models: ["a"], extra: 1 }),
    isConfigError("extra"),
  );
  assert.throws(() => validateConfig("nope"), isConfigError(SETTINGS_KEY));
});

test("readConfig reads the namespace out of the settings object", () => {
  assert.deepEqual(
    readConfig(settingsWith({ baseUrl: "http://127.0.0.1:11434", models: ["a:cloud"] })),
    { baseUrl: "http://127.0.0.1:11434", models: ["a:cloud"] },
  );
});

test("an absent namespace is an error, not a default", () => {
  for (const bad of [undefined, null, "text", 42]) {
    assert.throws(
      () => readConfig(bad),
      (error: unknown) => error instanceof ConfigError && error.key === SETTINGS_KEY,
      `${JSON.stringify(bad)} must be rejected`,
    );
  }
  assert.throws(() => readConfig({}), isConfigError(SETTINGS_KEY));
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
  const text = JSON.stringify({
    theme: "x",
    [SETTINGS_KEY]: { baseUrl: "http://a:1", models: ["m"] },
  });
  assert.deepEqual(loadConfig(path, fakeFs({ [path]: text })), {
    baseUrl: "http://a:1",
    models: ["m"],
  });
});

test("loadConfig names the file when it cannot be read", () => {
  assert.throws(
    () => loadConfig("/nope/settings.json", fakeFs({})),
    /cannot read \/nope\/settings\.json/,
  );
});

test("loadConfig refuses a settings file that is not JSON", () => {
  assert.throws(
    () => loadConfig("/cfg/settings.json", fakeFs({ "/cfg/settings.json": "{" })),
    /is not valid JSON/,
  );
});
