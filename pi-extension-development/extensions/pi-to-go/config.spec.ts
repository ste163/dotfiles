/**
 * Config resolution: one required file per working directory, no environment
 * variables, no built-in port, socket, log, bind address or advertised name.
 *
 * The file read is injected, so nothing here touches disk: a spec supplies the bytes
 * it wants and asserts the refusal or the resolved values.
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  CONFIG_RELATIVE_PATH,
  ConfigError,
  ENVIRONMENT_KEYS,
  MIN_NODE_MAJOR,
  NODE_COMMAND,
  STATUS_KEY,
  TUNING,
  TYPE_STRIP_FLAG,
  TYPE_STRIP_FLAG_NODE_MAJOR,
  bridgeActive,
  buildHubArgv,
  configPath,
  hubEntryPath,
  isLoopback,
  isNodeExecPath,
  loadConfig,
  needsTypeStripFlag,
  selectHubInterpreter,
  type HubInterpreter,
  type PiToGoConfig,
  type RunMode,
} from "./config.ts";

const CWD = "/repo/app";

/** The five required values, spelled the way a config file spells them. */
const FILE = {
  port: 4599,
  socket: "/repo/app/runtime/hub.sock",
  log: "/repo/app/runtime/hub.log",
  bind: "192.0.2.10",
  advertise: "192.0.2.10",
};

/** A reader that answers with the given text, for one path only. */
const reader =
  (text: string) =>
  (path: string): string => {
    if (path !== configPath(CWD)) throw new Error(`ENOENT: no such file, open '${path}'`);
    return text;
  };

test("STATUS_KEY is the footer slot name", () => {
  assert.equal(STATUS_KEY, "pi-to-go");
});

test("the config file lives under the working directory", () => {
  assert.equal(CONFIG_RELATIVE_PATH, ".pi/extensions/pi-to-go/config.json");
  assert.equal(configPath(CWD), "/repo/app/.pi/extensions/pi-to-go/config.json");
});

test("the required keys are port, socket, log, bind and advertise", () => {
  assert.deepEqual([...ENVIRONMENT_KEYS], ["port", "socket", "log", "bind", "advertise"]);
});

test("a complete file resolves to exactly its five values plus the tuning constants", () => {
  const config: PiToGoConfig = loadConfig(CWD, reader(JSON.stringify(FILE)));
  assert.equal(config.port, 4599);
  assert.equal(config.socketPath, "/repo/app/runtime/hub.sock");
  assert.equal(config.logPath, "/repo/app/runtime/hub.log");
  assert.equal(config.bindHost, "192.0.2.10");
  assert.equal(config.advertiseHost, "192.0.2.10");
  for (const [key, value] of Object.entries(TUNING)) {
    assert.equal(config[key as keyof PiToGoConfig], value, key);
  }
});

test("a missing file is a refusal naming the path and the keys", () => {
  assert.throws(
    () =>
      loadConfig(CWD, () => {
        throw new Error("ENOENT: no such file or directory");
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.message.includes("/repo/app/.pi/extensions/pi-to-go/config.json") &&
      error.message.includes("port, socket, log, bind, advertise"),
  );
});

test("an empty file is a refusal, not an empty config", () => {
  assert.throws(() => loadConfig(CWD, reader("")), /is not valid JSON/);
});

test("an unparsable file is a refusal naming the path", () => {
  assert.throws(() => loadConfig(CWD, reader("{")), /is not valid JSON/);
});

test("a non-object file is a refusal", () => {
  assert.throws(() => loadConfig(CWD, reader("[]")), /is not a JSON object/);
});

test("every missing key is named", () => {
  for (const key of ENVIRONMENT_KEYS) {
    const partial: Record<string, unknown> = { ...FILE };
    delete partial[key];
    assert.throws(
      () => loadConfig(CWD, reader(JSON.stringify(partial))),
      new RegExp(`missing "${key}"`),
      key,
    );
  }
});

test("an unknown key is refused, so a typo cannot be silently ignored", () => {
  const extra = { ...FILE, prot: 4599 };
  assert.throws(() => loadConfig(CWD, reader(JSON.stringify(extra))), /unknown key "prot"/);
});

test("port must be an integer in range", () => {
  for (const port of [0, -1, 65536, 1.5, "4599", null]) {
    assert.throws(() => loadConfig(CWD, reader(JSON.stringify({ ...FILE, port }))), /port /);
  }
});

test("the four text values must be non-empty strings", () => {
  const pairs: [string, unknown][] = [
    ["socket", ""],
    ["log", "   "],
    ["bind", 7],
    ["advertise", null],
  ];
  for (const [key, value] of pairs) {
    assert.throws(
      () => loadConfig(CWD, reader(JSON.stringify({ ...FILE, [key]: value }))),
      new RegExp(`${key} `),
      key,
    );
  }
});

test("nothing is derived: no interface scan, no hostname rule, no home directory", () => {
  const config = loadConfig(CWD, reader(JSON.stringify({ ...FILE, bind: "203.0.113.9" })));
  assert.equal(config.bindHost, "203.0.113.9");
  const other = loadConfig(CWD, reader(JSON.stringify({ ...FILE, advertise: "Box-1.Example" })));
  assert.equal(other.advertiseHost, "Box-1.Example");
});

test("isLoopback accepts 127.0.0.1 and ::1 only", () => {
  const loopbacks = ["127.0.0.1", "::1"];
  for (const address of loopbacks) {
    assert.equal(isLoopback(address), true, address);
  }
  const others = ["192.0.2.5", "10.0.0.9", "fe80::1", "127.0.0.2", "::ffff:127.0.0.1"];
  for (const address of others) {
    assert.equal(isLoopback(address), false, address);
  }
});

test("interpreter selection keeps process.execPath when it is node", () => {
  const interp = selectHubInterpreter(
    "/Users/sam/.fnm/node-versions/v24.16.0/installation/bin/node",
    24,
  );
  assert.equal(interp.command, "/Users/sam/.fnm/node-versions/v24.16.0/installation/bin/node");
  assert.equal(interp.major, 24);
  assert.equal(isNodeExecPath("/usr/local/bin/node"), true);
  assert.equal(isNodeExecPath("node"), true);
});

test("interpreter selection falls back to node from PATH for a compiled pi", () => {
  const interp = selectHubInterpreter("/opt/pi/bin/pi", 24);
  assert.equal(interp.command, NODE_COMMAND);
  assert.equal(isNodeExecPath("/opt/pi/bin/pi"), false);
  assert.equal(isNodeExecPath("/opt/pi/bin/bun"), false);
});

test("the type-stripping flag appears only on majors that need it", () => {
  assert.equal(needsTypeStripFlag(22), true);
  assert.equal(needsTypeStripFlag(23), true);
  assert.equal(needsTypeStripFlag(TYPE_STRIP_FLAG_NODE_MAJOR), false);
  assert.equal(needsTypeStripFlag(25), false);
});

test("buildHubArgv puts the flag between interpreter and entry path", () => {
  const node24: HubInterpreter = { command: "/usr/local/bin/node", major: 24 };
  const node22: HubInterpreter = { command: "/usr/local/bin/node", major: 22 };
  const pathNode: HubInterpreter = { command: NODE_COMMAND, major: 22 };
  assert.deepEqual(buildHubArgv(node24, "/ext/api-hub/index.ts"), [
    "/usr/local/bin/node",
    "/ext/api-hub/index.ts",
  ]);
  assert.deepEqual(buildHubArgv(node22, "/ext/api-hub/index.ts"), [
    "/usr/local/bin/node",
    TYPE_STRIP_FLAG,
    "/ext/api-hub/index.ts",
  ]);
  assert.deepEqual(buildHubArgv(pathNode, "/ext/api-hub/index.ts"), [
    "node",
    TYPE_STRIP_FLAG,
    "/ext/api-hub/index.ts",
  ]);
});

test("buildHubArgv asserts the major version before any spawn", () => {
  assert.equal(MIN_NODE_MAJOR, 22);
  assert.throws(
    () => buildHubArgv({ command: NODE_COMMAND, major: 21 }, "/ext/api-hub/index.ts"),
    /node >= 22/,
  );
  assert.throws(
    () => buildHubArgv({ command: NODE_COMMAND, major: 18 }, "/ext/api-hub/index.ts"),
    /major 18/,
  );
});

test("hubEntryPath resolves the api-hub entry from this module's own URL", () => {
  const entry = hubEntryPath();
  assert.ok(entry.startsWith("/"), entry);
  assert.ok(entry.endsWith("extensions/pi-to-go/api-hub/index.ts"), entry);
});

test("the bridge is active in tui and rpc runs only", () => {
  const active: RunMode[] = ["tui", "rpc"];
  const inactive: RunMode[] = ["json", "print"];
  for (const mode of active) {
    assert.equal(bridgeActive(mode), true, mode);
  }
  for (const mode of inactive) {
    assert.equal(bridgeActive(mode), false, mode);
  }
});
