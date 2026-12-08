/** Deps: every seam is injected and observed; defaults are constructed, not run. */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROBE_TIMEOUT_MS,
  STATE_DIR_MODE,
  STATE_FILE_MODE,
  defaultDeps,
  type BridgeSocket,
  type HubChild,
  type HostFacts,
  type Notify,
  type PiToGoDeps,
  type ProbeOutcome,
  type ResolvedAddress,
} from "./deps.ts";

interface CallLog {
  spawn: {
    command: string;
    args: readonly string[];
    options: { detached: boolean; stdio: "ignore" };
  }[];
  probe: string[];
  connect: string[];
  now: number;
  notify: { message: string; level: string | undefined }[];
  lookup: string[];
  mkdir: { path: string; mode: number }[];
  readFile: string[];
  env: number;
  timers: string[];
  child: string[];
  socket: string[];
  /** Every `onDrain` listener the socket seam was given (§5). */
  drains: (() => void)[];
}

/** The host facts a spec injects: fixed, fake, read by nothing real (§8, C4 ruling). */
const fakeHost: HostFacts = {
  homeDir: "/Users/sam",
  hostname: "Sams-MacBook-Pro.local",
  interfaces: { en0: [{ address: "192.168.4.49", family: "IPv4", internal: false }] },
  execPath: "/usr/local/bin/node",
  nodeMajor: 24,
  pid: 4242,
};

function emptyLog(): CallLog {
  return {
    spawn: [],
    probe: [],
    connect: [],
    now: 0,
    notify: [],
    lookup: [],
    mkdir: [],
    readFile: [],
    env: 0,
    timers: [],
    child: [],
    socket: [],
    drains: [],
  };
}

/**
 * A deps object that records every seam call and resolves to fixed values.
 *
 * `accepts` is the socket seam's write budget: the first `accepts` writes answer
 * `true` and every write after them answers `false`, the way `net.Socket#write`
 * behaves past the high-water mark (§5).
 */
function fakeDeps(log: CallLog, accepts = Number.POSITIVE_INFINITY): PiToGoDeps {
  const child: HubChild = {
    unref: () => {
      log.child.push("unref");
    },
    kill: (signal) => {
      log.child.push(`kill:${signal ?? "none"}`);
      return true;
    },
    onExit: (listener) => {
      log.child.push("onExit");
      listener(0, null);
    },
    onError: (listener) => {
      log.child.push("onError");
      listener(new Error("boom"));
    },
  };
  let accepted = 0;
  const socket: BridgeSocket = {
    write: (chunk) => {
      log.socket.push(`write:${chunk.trim()}`);
      accepted += 1;
      return accepted <= accepts;
    },
    onDrain: (listener) => {
      log.socket.push("onDrain");
      log.drains.push(listener);
    },
    onData: (listener) => {
      log.socket.push("onData");
      listener(Buffer.from('{"type":"welcome"}\n'));
    },
    onConnect: (listener) => {
      log.socket.push("onConnect");
      listener();
    },
    onClose: (listener) => {
      log.socket.push("onClose");
      listener();
    },
    onError: (listener) => {
      log.socket.push("onError");
      listener(new Error("closed"));
    },
    setTimeout: (ms, callback) => {
      log.socket.push(`setTimeout:${String(ms)}`);
      callback?.();
    },
    unref: () => {
      log.socket.push("unref");
    },
    destroy: () => {
      log.socket.push("destroy");
    },
  };
  const clock = [1_700_000_000_000, 1_700_000_000_200];
  return {
    spawn: (command, args, options) => {
      log.spawn.push({ command, args, options });
      return child;
    },
    probeSocket: async (socketPath) => {
      log.probe.push(socketPath);
      const outcome: ProbeOutcome = { ok: false, error: "ENOENT" };
      return outcome;
    },
    connectSocket: (socketPath) => {
      log.connect.push(socketPath);
      return socket;
    },
    now: () => clock[log.now++ % clock.length] ?? 0,
    setTimer: (ms, callback) => {
      log.timers.push(`arm:${String(ms)}`);
      return {
        cancel() {
          log.timers.push(`cancel:${String(ms)}`);
          callback();
        },
      };
    },
    notify: (message, level) => {
      log.notify.push({ message, level });
    },
    lookup: async (hostname) => {
      log.lookup.push(hostname);
      const address: ResolvedAddress = { address: "127.0.0.1", family: 4 };
      return address;
    },
    mkdir: async (path, mode) => {
      log.mkdir.push({ path, mode });
    },
    readFile: async (path) => {
      log.readFile.push(path);
      return "api-hub failed: EADDRINUSE\n";
    },
    env: () => {
      log.env += 1;
      return { PI_TO_GO_PORT: "4700" };
    },
    host: fakeHost,
  };
}

const SEAMS = [
  "spawn",
  "probeSocket",
  "connectSocket",
  "now",
  "setTimer",
  "notify",
  "lookup",
  "mkdir",
  "readFile",
  "env",
  "host",
] as const;

/** The ten callable seams. `host` is the one seam that is a record, not a function. */
const SEAM_FUNCTIONS = SEAMS.filter((seam) => seam !== "host");

test("defaultDeps constructs every seam: ten functions and the host record, no I/O", () => {
  const deps = defaultDeps();
  for (const seam of SEAM_FUNCTIONS) {
    assert.equal(typeof deps[seam], "function", seam);
  }
  assert.equal(typeof deps.host, "object", "host");
  const notify: Notify = deps.notify;
  assert.equal(notify("pi-to-go ready at http://desk.local:4599", "info"), undefined);
});

test("spawn seam is called with argv and detached ignore stdio", () => {
  const log = emptyLog();
  const deps = fakeDeps(log);
  const child = deps.spawn("node", ["--experimental-strip-types", "/ext/api-hub/index.ts"], {
    detached: true,
    stdio: "ignore",
  });
  assert.deepEqual(log.spawn, [
    {
      command: "node",
      args: ["--experimental-strip-types", "/ext/api-hub/index.ts"],
      options: { detached: true, stdio: "ignore" },
    },
  ]);
  child.unref();
  child.kill("SIGTERM");
  const codes: (number | null)[] = [];
  child.onExit((code) => {
    codes.push(code);
  });
  child.onError(() => {});
  assert.deepEqual(log.child, ["unref", "kill:SIGTERM", "onExit", "onError"]);
  assert.deepEqual(codes, [0]);
});

test("probe, lookup, mkdir and readFile seams are injected and observed", async () => {
  const log = emptyLog();
  const deps = fakeDeps(log);
  const [probe, address, , text, env] = await Promise.all([
    deps.probeSocket("/scratch/api-hub.sock"),
    deps.lookup("Sams-MacBook-Pro.local"),
    deps.mkdir("/Users/sam/.pi-to-go", STATE_DIR_MODE),
    deps.readFile("/Users/sam/.pi-to-go/logs/api-hub.log"),
    deps.env(),
  ]);
  assert.deepEqual(probe, { ok: false, error: "ENOENT" });
  assert.deepEqual(address, { address: "127.0.0.1", family: 4 });
  assert.equal(text, "api-hub failed: EADDRINUSE\n");
  assert.deepEqual(env, { PI_TO_GO_PORT: "4700" });
  assert.deepEqual(log.probe, ["/scratch/api-hub.sock"]);
  assert.deepEqual(log.lookup, ["Sams-MacBook-Pro.local"]);
  assert.deepEqual(log.mkdir, [{ path: "/Users/sam/.pi-to-go", mode: 0o700 }]);
  assert.deepEqual(log.readFile, ["/Users/sam/.pi-to-go/logs/api-hub.log"]);
  assert.equal(log.env, 1);
});

test("connect seam hands back a socket whose every hook fires", () => {
  const log = emptyLog();
  const deps = fakeDeps(log);
  const socket = deps.connectSocket("/scratch/api-hub.sock");
  socket.onConnect(() => {});
  socket.onDrain(() => {});
  socket.onData(() => {});
  socket.onError(() => {});
  socket.onClose(() => {});
  socket.setTimeout(1000, () => {});
  socket.write('{"type":"register"}\n');
  socket.unref();
  socket.destroy();
  assert.deepEqual(log.connect, ["/scratch/api-hub.sock"]);
  assert.deepEqual(log.socket, [
    "onConnect",
    "onDrain",
    "onData",
    "onError",
    "onClose",
    "setTimeout:1000",
    'write:{"type":"register"}',
    "unref",
    "destroy",
  ]);
});

test("the write seam reports the socket's backpressure verdict; onDrain binds its drain event (§5)", () => {
  const log = emptyLog();
  const deps = fakeDeps(log, 1);
  const socket = deps.connectSocket("/scratch/api-hub.sock");
  let drains = 0;
  socket.onDrain(() => {
    drains += 1;
  });
  const verdicts: boolean[] = [
    socket.write('{"type":"delta","at":1,"text":"a"}\n'),
    socket.write('{"type":"delta","at":2,"text":"b"}\n'),
  ];
  assert.equal(typeof verdicts[0], "boolean", "the seam hands back the socket's verdict");
  assert.deepEqual(verdicts, [true, false], "false past the high-water mark (§5)");
  assert.deepEqual(log.socket, [
    "onDrain",
    'write:{"type":"delta","at":1,"text":"a"}',
    'write:{"type":"delta","at":2,"text":"b"}',
  ]);
  assert.equal(drains, 0, "binding a drain listener fires nothing on its own");
  for (const listener of log.drains) listener();
  assert.equal(drains, 1, "the bound listener is the socket's drain event");
});

test("notify seam records message and level; now seam is the injected clock", () => {
  const log = emptyLog();
  const deps = fakeDeps(log);
  deps.notify("pi-to-go ready at http://desk.local:4599");
  deps.notify("pi-to-go: api-hub failed — EADDRINUSE", "error");
  assert.deepEqual(log.notify, [
    { message: "pi-to-go ready at http://desk.local:4599", level: undefined },
    { message: "pi-to-go: api-hub failed — EADDRINUSE", level: "error" },
  ]);
  assert.deepEqual(
    [deps.now(), deps.now(), deps.now()],
    [1_700_000_000_000, 1_700_000_000_200, 1_700_000_000_000],
  );
});

test("the seam set is closed: no seam reaches the filesystem at construction", () => {
  const deps = defaultDeps();
  assert.deepEqual(Object.keys(deps).toSorted(), [...SEAMS].toSorted());
});

test("defaultDeps().host carries all six host facts (§8, C4 ruling)", () => {
  const host = defaultDeps().host;
  assert.equal(typeof host.homeDir, "string");
  assert.equal(typeof host.hostname, "string");
  assert.equal(typeof host.execPath, "string");
  assert.equal(host.nodeMajor, Number(process.versions.node.split(".")[0]));
  assert.equal(host.pid, process.pid);
  assert.equal(typeof host.interfaces, "object");
  assert.deepEqual(Object.keys(host).toSorted(), [
    "execPath",
    "homeDir",
    "hostname",
    "interfaces",
    "nodeMajor",
    "pid",
  ]);
});

test("the injected host record arrives exactly as the spec wrote it", () => {
  const log = emptyLog();
  assert.deepEqual(fakeDeps(log).host, fakeHost);
});

test("documented constants carry the §15 modes and the probe budget", () => {
  assert.equal(STATE_DIR_MODE, 0o700);
  assert.equal(STATE_FILE_MODE, 0o600);
  assert.equal(PROBE_TIMEOUT_MS, 1000);
});

test("setTimer seam arms and cancels a timer without waiting on wall time", () => {
  const log = emptyLog();
  const deps = fakeDeps(log);
  let fired = 0;
  const handle = deps.setTimer(200, () => {
    fired += 1;
  });
  assert.deepEqual(log.timers, ["arm:200"]);
  assert.equal(fired, 0);
  handle.cancel();
  assert.deepEqual(log.timers, ["arm:200", "cancel:200"]);
  assert.equal(fired, 1);
});

test("the default setTimer seam returns a cancellable handle", () => {
  const deps = defaultDeps();
  const handle = deps.setTimer(1, () => {});
  assert.equal(typeof handle.cancel, "function");
  handle.cancel();
});
