import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_MODEL,
  DEFAULT_OUTPUT_CAP,
  DEFAULT_PROBE_HOST,
  DEFAULT_PROBE_PORT,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  readConfig,
} from "./config.ts";

test("readConfig falls back to defaults", () => {
  const config = readConfig({});
  assert.equal(config.model, DEFAULT_MODEL);
  assert.equal(config.outputCap, DEFAULT_OUTPUT_CAP);
});

test("readConfig honors env overrides", () => {
  const config = readConfig({
    SUBAGENT_MODEL: "other/model",
    SUBAGENT_OUTPUT_CAP: "1234",
  });
  assert.equal(config.model, "other/model");
  assert.equal(config.outputCap, 1234);
});

test("readConfig defaults the probe endpoint and timeout", () => {
  const config = readConfig({});
  assert.equal(config.probeHost, DEFAULT_PROBE_HOST);
  assert.equal(config.probePort, DEFAULT_PROBE_PORT);
  assert.equal(config.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
});

test("readConfig honors probe overrides", () => {
  const config = readConfig({
    SUBAGENT_PROBE_HOST: "other-box.local",
    SUBAGENT_PROBE_PORT: "1234",
    SUBAGENT_PROBE_TIMEOUT_MS: "250",
  });
  assert.equal(config.probeHost, "other-box.local");
  assert.equal(config.probePort, 1234);
  assert.equal(config.probeTimeoutMs, 250);
});

test("readConfig rejects an invalid probe timeout", () => {
  assert.equal(
    readConfig({ SUBAGENT_PROBE_TIMEOUT_MS: "abc" }).probeTimeoutMs,
    DEFAULT_PROBE_TIMEOUT_MS,
  );
  assert.equal(
    readConfig({ SUBAGENT_PROBE_TIMEOUT_MS: "-1" }).probeTimeoutMs,
    DEFAULT_PROBE_TIMEOUT_MS,
  );
  assert.equal(
    readConfig({ SUBAGENT_PROBE_TIMEOUT_MS: "0" }).probeTimeoutMs,
    DEFAULT_PROBE_TIMEOUT_MS,
  );
});

test("readConfig rejects an invalid probe port", () => {
  assert.equal(readConfig({ SUBAGENT_PROBE_PORT: "abc" }).probePort, DEFAULT_PROBE_PORT);
  assert.equal(readConfig({ SUBAGENT_PROBE_PORT: "0" }).probePort, DEFAULT_PROBE_PORT);
  assert.equal(readConfig({ SUBAGENT_PROBE_PORT: "-1" }).probePort, DEFAULT_PROBE_PORT);
});

test("an empty probe host override disables the probe", () => {
  assert.equal(readConfig({ SUBAGENT_PROBE_HOST: "" }).probeHost, "");
});

test("readConfig rejects invalid output caps", () => {
  assert.equal(readConfig({ SUBAGENT_OUTPUT_CAP: "abc" }).outputCap, DEFAULT_OUTPUT_CAP);
  assert.equal(readConfig({ SUBAGENT_OUTPUT_CAP: "-5" }).outputCap, DEFAULT_OUTPUT_CAP);
  assert.equal(readConfig({ SUBAGENT_OUTPUT_CAP: "0" }).outputCap, DEFAULT_OUTPUT_CAP);
});

test("readConfig defaults the deadline and honors overrides", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 1800000);
  assert.equal(readConfig({}).timeoutMs, 1800000);
  assert.equal(readConfig({ SUBAGENT_TIMEOUT_MS: "300000" }).timeoutMs, 300000);
  assert.equal(readConfig({ SUBAGENT_TIMEOUT_MS: "0" }).timeoutMs, 0);
  assert.equal(readConfig({ SUBAGENT_TIMEOUT_MS: "abc" }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(readConfig({ SUBAGENT_TIMEOUT_MS: "-1" }).timeoutMs, DEFAULT_TIMEOUT_MS);
});
