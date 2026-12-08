/** Config: §10 defaults, env overrides, address rules, hub argv, mode gate. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULTS,
  LOCAL_SUFFIX,
  MIN_NODE_MAJOR,
  NODE_COMMAND,
  NO_LAN_ADDRESS_REASON,
  PREFERRED_INTERFACE_NAMES,
  STATUS_KEY,
  TYPE_STRIP_FLAG,
  TYPE_STRIP_FLAG_NODE_MAJOR,
  bridgeActive,
  buildHubArgv,
  defaultLogPath,
  defaultSocketPath,
  hubEntryPath,
  isLoopback,
  isNodeExecPath,
  needsTypeStripFlag,
  resolveAdvertiseName,
  resolveBindAddress,
  resolveConfig,
  selectHubInterpreter,
  stripLocalSuffix,
  type ConfigInput,
  type HubInterpreter,
  type NetworkInterfaces,
  type RunMode,
} from "./config.ts";

const HOME = "/Users/sam";

const interfaces: NetworkInterfaces = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [
    { address: "fe80::1", family: "IPv6", internal: false },
    { address: "192.168.4.32", family: "IPv4", internal: false },
  ],
  utun3: [{ address: "10.5.0.2", family: "IPv4", internal: true }],
};

const input: ConfigInput = {
  env: {},
  homeDir: HOME,
  hostname: "Sams-MacBook-Pro.local",
  interfaces,
};

test("STATUS_KEY is the footer slot name", () => {
  assert.equal(STATUS_KEY, "pi-to-go");
});

test("§10 scalar defaults appear exactly as specified", () => {
  assert.deepEqual(DEFAULTS, {
    port: 4599,
    batchMs: 200,
    keepaliveMs: 15000,
    spawnWaitMs: 3000,
    retryMs: 2000,
    backoffStartMs: 5000,
    backoffMaxMs: 60000,
    graceMs: 30000,
    requestTimeoutMs: 5000,
    sseQueueFrames: 1000,
    historyTurns: 40,
    viewTailChars: 800,
    protocol: "1",
  });
});

test("default paths are the ~/.pi-to-go layout", () => {
  assert.equal(defaultSocketPath(HOME), "/Users/sam/.pi-to-go/api-hub.sock");
  assert.equal(defaultLogPath(HOME), "/Users/sam/.pi-to-go/logs/api-hub.log");
});

test("resolveConfig with no env yields defaults plus resolved addresses", () => {
  const config = resolveConfig(input);
  assert.equal(config.port, DEFAULTS.port);
  assert.equal(config.batchMs, DEFAULTS.batchMs);
  assert.equal(config.keepaliveMs, DEFAULTS.keepaliveMs);
  assert.equal(config.spawnWaitMs, DEFAULTS.spawnWaitMs);
  assert.equal(config.retryMs, DEFAULTS.retryMs);
  assert.equal(config.backoffStartMs, DEFAULTS.backoffStartMs);
  assert.equal(config.backoffMaxMs, DEFAULTS.backoffMaxMs);
  assert.equal(config.graceMs, DEFAULTS.graceMs);
  assert.equal(config.requestTimeoutMs, DEFAULTS.requestTimeoutMs);
  assert.equal(config.sseQueueFrames, DEFAULTS.sseQueueFrames);
  assert.equal(config.historyTurns, DEFAULTS.historyTurns);
  assert.equal(config.viewTailChars, DEFAULTS.viewTailChars);
  assert.equal(config.protocol, DEFAULTS.protocol);
  assert.equal(config.bindHost, "192.168.4.32");
  assert.equal(config.advertiseHost, "Sams-MacBook-Pro.local");
  assert.equal(config.socketPath, defaultSocketPath(HOME));
  assert.equal(config.logPath, defaultLogPath(HOME));
});

test("PI_TO_GO_PORT changes exactly the port", () => {
  const baseline = resolveConfig(input);
  assert.deepEqual(resolveConfig({ ...input, env: { PI_TO_GO_PORT: "4700" } }), {
    ...baseline,
    port: 4700,
  });
});

test("PI_TO_GO_SOCKET changes exactly the socket path", () => {
  const baseline = resolveConfig(input);
  assert.deepEqual(
    resolveConfig({ ...input, env: { PI_TO_GO_SOCKET: "/repo/.scratch/hub.sock" } }),
    {
      ...baseline,
      socketPath: "/repo/.scratch/hub.sock",
    },
  );
});

test("PI_TO_GO_LOG changes exactly the log path", () => {
  const baseline = resolveConfig(input);
  assert.deepEqual(resolveConfig({ ...input, env: { PI_TO_GO_LOG: "/repo/.scratch/hub.log" } }), {
    ...baseline,
    logPath: "/repo/.scratch/hub.log",
  });
});

test("PI_TO_GO_BIND_HOST changes exactly the bind address", () => {
  const baseline = resolveConfig(input);
  assert.deepEqual(resolveConfig({ ...input, env: { PI_TO_GO_BIND_HOST: "127.0.0.1" } }), {
    ...baseline,
    bindHost: "127.0.0.1",
  });
});

test("PI_TO_GO_ADVERTISE_HOST changes exactly the advertised name", () => {
  const baseline = resolveConfig(input);
  assert.deepEqual(
    resolveConfig({ ...input, env: { PI_TO_GO_ADVERTISE_HOST: "steamdeck.local" } }),
    { ...baseline, advertiseHost: "steamdeck.local" },
  );
});

test("an override never disturbs a field it does not name", () => {
  const baseline = resolveConfig(input);
  const all = resolveConfig({
    ...input,
    env: {
      PI_TO_GO_PORT: "4700",
      PI_TO_GO_SOCKET: "/scratch/hub.sock",
      PI_TO_GO_LOG: "/scratch/hub.log",
      PI_TO_GO_BIND_HOST: "10.0.0.5",
      PI_TO_GO_ADVERTISE_HOST: "desk.local",
    },
  });
  assert.deepEqual(all, {
    ...baseline,
    port: 4700,
    socketPath: "/scratch/hub.sock",
    logPath: "/scratch/hub.log",
    bindHost: "10.0.0.5",
    advertiseHost: "desk.local",
  });
  const untouched = resolveConfig({ ...input, env: { PI_TO_GO_PORT: "not-a-number" } });
  assert.deepEqual(untouched, baseline);
});

test("resolveBindAddress prefers en0, then en1, by interface name", () => {
  assert.equal(
    resolveBindAddress({
      en1: [{ address: "10.0.0.9", family: "IPv4", internal: false }],
      en0: [{ address: "192.168.1.7", family: "IPv4", internal: false }],
    }),
    "192.168.1.7",
  );
  assert.equal(
    resolveBindAddress({
      en0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      en1: [{ address: "10.0.0.9", family: "IPv4", internal: false }],
    }),
    "10.0.0.9",
  );
  assert.deepEqual([...PREFERRED_INTERFACE_NAMES], ["en0", "en1"]);
});

test("resolveBindAddress skips internal and IPv6-only interfaces", () => {
  assert.equal(
    resolveBindAddress({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      utun3: [{ address: "10.5.0.2", family: "IPv4", internal: true }],
      en4: [{ address: "fe80::2", family: "IPv6", internal: false }],
      vmnet8: [{ address: "192.168.99.1", family: "IPv4", internal: false }],
    }),
    "192.168.99.1",
  );
});

test("resolveBindAddress falls back to map order, then null", () => {
  assert.equal(
    resolveBindAddress({
      bridge0: [{ address: "172.16.0.3", family: "IPv4", internal: false }],
      en123: [{ address: "192.168.50.4", family: "IPv4", internal: false }],
    }),
    "172.16.0.3",
  );
  assert.equal(resolveBindAddress({}), null);
  assert.equal(
    resolveBindAddress({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      en0: [{ address: "fe80::1", family: "IPv6", internal: false }],
    }),
    null,
  );
  assert.equal(resolveBindAddress({ en0: undefined }), null);
  assert.equal(NO_LAN_ADDRESS_REASON, "no lan address");
});

test("advertised name strips one trailing .local and appends .local", () => {
  assert.equal(LOCAL_SUFFIX, ".local");
  assert.equal(stripLocalSuffix("Sams-MacBook-Pro.local"), "Sams-MacBook-Pro");
  assert.equal(resolveAdvertiseName("Sams-MacBook-Pro.local"), "Sams-MacBook-Pro.local");
  assert.equal(resolveAdvertiseName("steamdeck"), "steamdeck.local");
  assert.equal(resolveAdvertiseName("a.local.local"), "a.local.local");
  assert.equal(resolveAdvertiseName("box"), "box.local");
});

test("advertiseHost override wins over the hostname rule", () => {
  const config = resolveConfig({
    ...input,
    env: { PI_TO_GO_ADVERTISE_HOST: "desk.example" },
  });
  assert.equal(config.advertiseHost, "desk.example");
});

test("isLoopback accepts 127.0.0.1 and ::1 only", () => {
  const loopbacks = ["127.0.0.1", "::1"];
  for (const address of loopbacks) {
    assert.equal(isLoopback(address), true, address);
  }
  const others = ["192.168.4.32", "10.0.0.9", "fe80::1", "127.0.0.2", "::ffff:127.0.0.1"];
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
