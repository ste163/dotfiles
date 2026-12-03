import assert from "node:assert/strict";
import { test } from "node:test";
import { runSubagent } from "./runner.ts";

/**
 * Placeholder spec while the probe goes through live testing first. The real
 * suite (timeout, abort, probe, and process-event paths) lands after the
 * behavior is proven live.
 */
test("runSubagent is exported as a callable function", () => {
  assert.equal(typeof runSubagent, "function");
});
