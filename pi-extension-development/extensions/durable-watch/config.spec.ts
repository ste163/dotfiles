import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  agentsFor,
  ConfigError,
  expandHome,
  isSubmitTool,
  readConfig,
  reportToolName,
  SETTINGS_KEY,
} from "./config.ts";

const settingsWith = (value: unknown) => ({ [SETTINGS_KEY]: value });

const isConfigError = (key: string) => (error: unknown) =>
  error instanceof ConfigError && error.key === key;

test("a configured database path is read as written", () => {
  assert.deepEqual(readConfig(settingsWith({ dbPath: "/db/research.sqlite" })), {
    dbPath: "/db/research.sqlite",
  });
});

test("a leading ~/ expands against the home directory", () => {
  assert.equal(
    expandHome("~/durable/research.sqlite", "/home/x"),
    "/home/x/durable/research.sqlite",
  );
  assert.equal(expandHome("~", "/home/x"), "/home/x");
  assert.equal(expandHome("/abs/path", "/home/x"), "/abs/path");
  assert.equal(expandHome("relative/path", "/home/x"), "relative/path");
});

test("the configured path is trimmed and home-expanded", () => {
  assert.equal(readConfig(settingsWith({ dbPath: " /db/x.sqlite " })).dbPath, "/db/x.sqlite");
});

test("an absent namespace is an error, not a default path", () => {
  for (const bad of [undefined, null, "text", 42]) {
    assert.throws(
      () => readConfig(bad),
      (error: unknown) => error instanceof ConfigError && error.key === SETTINGS_KEY,
      `${JSON.stringify(bad)} must be rejected`,
    );
  }
  assert.throws(
    () => readConfig({}),
    (error: unknown) => error instanceof ConfigError,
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

test("dbPath is required", () => {
  assert.throws(() => readConfig(settingsWith({})), isConfigError("dbPath"));
  assert.throws(() => readConfig(settingsWith({ dbPath: "" })), isConfigError("dbPath"));
  assert.throws(() => readConfig(settingsWith({ dbPath: 42 })), isConfigError("dbPath"));
});

test("an unknown setting fails loudly instead of being ignored", () => {
  assert.throws(
    () => readConfig(settingsWith({ dbPath: "/db/x.sqlite", db: "/db/y.sqlite" })),
    isConfigError("db"),
  );
});

test("agentsFor builds the researcher descriptor from config", () => {
  const agents = agentsFor({ dbPath: "/db/research.sqlite" });
  assert.equal(agents.length, 1);
  const agent = agents[0];
  assert.ok(agent !== undefined);
  assert.equal(agent.id, "researcher");
  assert.equal(agent.label, "research");
  assert.equal(agent.dbPath, "/db/research.sqlite");
  assert.equal(agent.kind, "research.job");
  assert.equal(reportToolName(agent), "research_report");
  assert.equal(isSubmitTool(agent, "research_submit"), true);
  assert.equal(isSubmitTool(agent, "mcp__researcher__research_submit"), true);
  assert.equal(isSubmitTool(agent, "research_status"), false);
});

test("agentsFor keeps the expanded path given to it", () => {
  const agents = agentsFor({ dbPath: join("/home", "x", "research.sqlite") });
  assert.equal(agents[0]?.dbPath, "/home/x/research.sqlite");
});
