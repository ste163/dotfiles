import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import {
  CONFIG_FILENAME,
  CONFIG_KEYS,
  configPath,
  ConfigError,
  loadConfig,
  parseConfigFile,
  readConfig,
  workerModelRef,
  type ConfigFs,
  type ResearcherConfig,
} from "./config.ts";

const PATH = "/project/.env";

/** A complete, valid key set. Values are deliberately not the defaults. */
const VALUES: Record<string, string> = {
  BASE_URL: "http://box.test:8080/v1",
  PROVIDER_ID: "box",
  MODEL_ID: "worker-1",
  MODEL_CONTEXT_WINDOW: "65536",
  MODEL_MAX_TOKENS: "4096",
  OLLAMA_BASE_URL: "http://ollama.test:11434",
  RESERVE_TOKENS: "13107",
  KEEP_RECENT_TOKENS: "5000",
  BACKGROUND_TOKENS: "16384",
  MAX_RESULTS: "7",
  PUMP_MS: "2500",
};

const configText = (overrides: Record<string, string | undefined> = {}): string => {
  const merged = { ...VALUES, ...overrides };
  return CONFIG_KEYS.filter((key) => merged[key] !== undefined)
    .map((key) => `${key}=${merged[key]}`)
    .join("\n");
};

const fakeFs = (files: Record<string, string>): ConfigFs => ({
  readFileSync: (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    return text;
  },
});

// ---------------------------------------------------------------------------
// Regressions: the pre-config reader accepted both of these silently.

test("a non-numeric number key fails loudly instead of reaching the harness as NaN", () => {
  // Regression: Number("lots") was NaN, which flowed into the model's
  // contextWindow and every compaction calculation built on it.
  const values = { ...VALUES, MODEL_CONTEXT_WINDOW: "lots" };
  assert.throws(
    () => readConfig(values, PATH),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.key === "MODEL_CONTEXT_WINDOW" &&
      error.path === PATH &&
      /must be a positive integer, got lots/.test(error.message),
  );
});

test("an empty value fails loudly instead of being read as a real value", () => {
  // Regression: `?? fallback` only catches undefined, so BASE_URL="" was
  // accepted and the worker posted to an empty base url.
  const values = { ...VALUES, BASE_URL: "" };
  assert.throws(
    () => readConfig(values, PATH),
    (error: unknown) => error instanceof ConfigError && error.key === "BASE_URL",
  );
});

test("the config is a pure function of the file, not of the process environment", () => {
  // Regression: module-level `process.env[...]` reads meant a stray shell
  // export silently reconfigured the worker and broke value assertions.
  const first = readConfig(VALUES, PATH);
  const second = readConfig({ ...VALUES, MODEL_ID: "other-model" }, PATH);
  assert.equal(first.modelId, "worker-1");
  assert.equal(second.modelId, "other-model");
});

// ---------------------------------------------------------------------------
// Parsing

test("parseConfigFile reads KEY=VALUE lines and skips comments and blanks", () => {
  const values = parseConfigFile(
    ["# a comment", "", "  BASE_URL=http://x/v1  ", "MAX_RESULTS=3", "   # indented comment"].join(
      "\n",
    ),
  );
  assert.deepEqual(values, { BASE_URL: "http://x/v1", MAX_RESULTS: "3" });
});

test("parseConfigFile throws on a line that is not KEY=VALUE", () => {
  assert.throws(
    () => parseConfigFile("# ok\nBASE_URL"),
    (error: unknown) =>
      error instanceof ConfigError && /line 2 is not KEY=VALUE: BASE_URL/.test(error.message),
  );
});

test("parseConfigFile throws on a line without a key", () => {
  assert.throws(
    () => parseConfigFile("=value"),
    (error: unknown) =>
      error instanceof ConfigError && /line 1 is not KEY=VALUE: =value/.test(error.message),
  );
});

test("parseConfigFile throws when a key is set twice", () => {
  assert.throws(
    () => parseConfigFile("MAX_RESULTS=1\nMAX_RESULTS=2"),
    (error: unknown) => error instanceof ConfigError && error.key === "MAX_RESULTS",
  );
});

test("a repeated key is rejected even when the second value is blank", () => {
  // Boundary: the duplicate check must fire before the blank-value check, so a
  // copy-pasted key with an emptied value is still an error.
  assert.throws(
    () => parseConfigFile("MAX_RESULTS=\nMAX_RESULTS=3"),
    (error: unknown) => error instanceof ConfigError && /set more than once/.test(error.message),
  );
});

test("CRLF line endings parse the same as LF", () => {
  assert.deepEqual(parseConfigFile("MAX_RESULTS=3\r\nPUMP_MS=10\r\n"), {
    MAX_RESULTS: "3",
    PUMP_MS: "10",
  });
});

// ---------------------------------------------------------------------------
// Validation

test("readConfig maps every key to its field", () => {
  const config = readConfig(VALUES, PATH);
  assert.deepEqual(config, {
    baseUrl: "http://box.test:8080/v1",
    providerId: "box",
    modelId: "worker-1",
    modelContextWindow: 65536,
    modelMaxTokens: 4096,
    ollamaBaseUrl: "http://ollama.test:11434",
    reserveTokens: 13107,
    keepRecentTokens: 5000,
    backgroundTokens: 16384,
    maxResults: 7,
    pumpMs: 2500,
  } satisfies ResearcherConfig);
});

test("every required key is required", () => {
  for (const key of CONFIG_KEYS) {
    const values: Record<string, string> = { ...VALUES };
    delete values[key];
    assert.throws(
      () => readConfig(values, PATH),
      (error: unknown) => error instanceof ConfigError && error.key === key,
      `${key} must be required`,
    );
  }
});

test("a blank required key is reported as missing, not as a value", () => {
  for (const key of CONFIG_KEYS) {
    assert.throws(
      () => readConfig({ ...VALUES, [key]: "   " }, PATH),
      (error: unknown) =>
        error instanceof ConfigError && error.key === key && /missing/.test(error.message),
      `${key} blank must be missing`,
    );
  }
});

test("numbers must be positive integers", () => {
  for (const bad of ["0", "-1", "1.5", "NaN", "1e3x"]) {
    assert.throws(
      () =>
        readConfig({ ...VALUES, MODEL_MAX_TOKENS: bad }, PATH),
      (error: unknown) => error instanceof ConfigError && error.key === "MODEL_MAX_TOKENS",
      `MODEL_MAX_TOKENS=${bad} must be rejected`,
    );
  }
});

test("an unknown key fails loudly instead of being ignored", () => {
  // A typo'd key would otherwise surface as a missing-key error for the key
  // the author thought they wrote.
  assert.throws(
    () => readConfig({ ...VALUES, MAX_RESULT: "3" }, PATH),
    (error: unknown) =>
      error instanceof ConfigError && error.key === "MAX_RESULT" && /unknown config key/.test(error.message),
  );
});

// ---------------------------------------------------------------------------
// Loading

test("loadConfig parses and validates the file it reads", () => {
  const config = loadConfig(PATH, fakeFs({ [PATH]: configText() }));
  assert.equal(config.modelId, "worker-1");
  assert.equal(config.pumpMs, 2500);
});

test("loadConfig names the file when the config is absent", () => {
  assert.throws(
    () => loadConfig(PATH, fakeFs({})),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === PATH &&
      /cannot read config/.test(error.message),
  );
});

test("loadConfig propagates a validation error from file contents", () => {
  assert.throws(
    () => loadConfig(PATH, fakeFs({ [PATH]: configText({ MODEL_ID: undefined }) })),
    (error: unknown) => error instanceof ConfigError && error.key === "MODEL_ID",
  );
});

test("CONFIG_KEYS has no duplicates and names the file it belongs in", () => {
  assert.equal(new Set(CONFIG_KEYS).size, CONFIG_KEYS.length);
  assert.equal(CONFIG_FILENAME, ".env");
  assert.equal(configPath("/project"), join("/project", ".env"));
});

test("workerModelRef builds the model the queue claims jobs on", () => {
  assert.deepEqual(workerModelRef(readConfig(VALUES, PATH)), {
    provider: "box",
    modelId: "worker-1",
  });
});

test("ConfigError keeps the key and path it was given, and no more", () => {
  const withDetails = new ConfigError("boom", { key: "MAX_RESULTS", path: PATH });
  assert.equal(withDetails.name, "ConfigError");
  assert.equal(withDetails.key, "MAX_RESULTS");
  assert.equal(withDetails.path, PATH);
  const bare = new ConfigError("boom");
  assert.equal(bare.key, undefined);
  assert.equal(bare.path, undefined);
});
