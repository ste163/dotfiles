import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import {
  defaultTcpConnect,
  makeDefaultDeps,
  makeProbe,
  wrapNodeSpawn,
  type NodeSpawn,
  type SpawnFn,
  type TcpConnect,
} from "./deps.ts";

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
}

interface FakeChild {
  child: ChildProcess;
  stdout: EventEmitter;
  stderr: EventEmitter;
  proc: EventEmitter;
  killed: (NodeJS.Signals | undefined)[];
  calls: SpawnCall[];
}

/**
 * ChildProcess-shaped double built on EventEmitters: no process is started,
 * no stream is opened, so the spawn wrapper is exercised entirely in memory.
 */
function createFakeChild(streams: "pipes" | "none" = "pipes"): FakeChild {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = new EventEmitter();
  const killed: (NodeJS.Signals | undefined)[] = [];
  const calls: SpawnCall[] = [];
  const fake = {
    stdout: streams === "none" ? null : stdout,
    stderr: streams === "none" ? null : stderr,
    on: (event: string, callback: (...args: unknown[]) => void) => proc.on(event, callback),
    kill: (signal?: NodeJS.Signals) => {
      killed.push(signal);
      return true;
    },
  };
  return { child: fake as unknown as ChildProcess, stdout, stderr, proc, killed, calls };
}

/**
 * TCP connector doubles that capture nothing from a test closure, so they
 * live at module scope and are created once for the whole file.
 */
const connectRefused: TcpConnect = (_host, _port, _timeoutMs, onOutcome) => {
  queueMicrotask(() => onOutcome({ ok: false, error: "connect ECONNREFUSED" }));
  return { destroy() {} };
};

const connectTimeout: TcpConnect = (_host, _port, _timeoutMs, onOutcome) => {
  queueMicrotask(() => onOutcome({ ok: false, error: "probe timeout" }));
  return { destroy() {} };
};

function makeSpawn(fake: FakeChild): { spawnImpl: NodeSpawn; spawnFn: SpawnFn } {
  const spawnImpl: NodeSpawn = (command, args, options) => {
    fake.calls.push({ command, args, options });
    return fake.child;
  };
  return { spawnImpl, spawnFn: wrapNodeSpawn(spawnImpl) };
}

test("wrapNodeSpawn returns a spawn function", () => {
  const spawnFn = wrapNodeSpawn();
  assert.equal(typeof spawnFn, "function");
});

test("makeProbe reports ok for a live endpoint", async () => {
  const calls: { host: string; port: number; timeoutMs: number }[] = [];
  const connect: TcpConnect = (host, port, timeoutMs, onOutcome) => {
    calls.push({ host, port, timeoutMs });
    onOutcome({ ok: true });
    return { destroy() {} };
  };

  const result = await makeProbe(connect)("steamdeck.local", 8080, 40);

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { host: "steamdeck.local", port: 8080, timeoutMs: 40 });
});

test("makeProbe reports the failure text of a refused connection", async () => {
  const result = await makeProbe(connectRefused)("steamdeck.local", 8080, 40);

  assert.equal(result.ok, false);
  assert.equal(result.error, "connect ECONNREFUSED");
});

test("makeProbe reports the failure text of a timed-out connection", async () => {
  const result = await makeProbe(connectTimeout)("steamdeck.local", 8080, 40);

  assert.equal(result.ok, false);
  assert.equal(result.error, "probe timeout");
});

test("makeProbe defaults to the real TCP connector", () => {
  assert.equal(typeof makeProbe(), "function");
});

test("makeDefaultDeps reads the settings namespace and the given cwd", () => {
  const deps = makeDefaultDeps(
    {
      subagent: {
        model: "steambox/swift-1.5-iq3_xxs",
        outputCap: 50 * 1024,
        timeoutMs: 600000,
        probeHost: "steamdeck.local",
        probePort: 11434,
        probeTimeoutMs: 5000,
      },
    },
    "/work/one",
  );
  assert.equal(deps.config.model, "steambox/swift-1.5-iq3_xxs");
  assert.equal(deps.config.probePort, 11434);
  assert.ok(deps.workerPromptPath.endsWith("worker.md"));
  assert.equal(deps.cwd, "/work/one");
  assert.equal(typeof deps.spawnProcess, "function");
  assert.equal(typeof deps.probe, "function");
});

test("makeDefaultDeps refuses a bad namespace instead of registering a tool", () => {
  assert.throws(
    () =>
      makeDefaultDeps(
        {
          subagent: {
            model: "m",
            outputCap: 1,
            timeoutMs: 0,
            probeHost: "",
            probePort: "8080",
            probeTimeoutMs: 1,
          },
        },
        "/work",
      ),
    /probePort must be an integer/,
  );
});

test("makeDefaultDeps refuses an unconfigured namespace", () => {
  assert.throws(() => makeDefaultDeps({}, "/work"), /missing the subagent namespace/);
});

test("spawn wrapper calls spawn with the worker stdio and cwd", () => {
  const fake = createFakeChild();
  const { spawnFn } = makeSpawn(fake);

  spawnFn("pi", ["--mode", "json", "-p"], { cwd: "/work/repo" });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.command, "pi");
  assert.deepEqual(fake.calls[0]?.args, ["--mode", "json", "-p"]);
  assert.deepEqual(fake.calls[0]?.options, {
    cwd: "/work/repo",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
});

test("stdout and stderr chunks reach the callbacks as strings", () => {
  const fake = createFakeChild();
  const { spawnFn } = makeSpawn(fake);
  const proc = spawnFn("pi", [], { cwd: "/work/repo" });

  const out: string[] = [];
  const err: string[] = [];
  proc.onStdout((chunk) => out.push(chunk));
  proc.onStderr((chunk) => err.push(chunk));

  fake.stdout.emit("data", Buffer.from('{"type":"message_end"}\n'));
  fake.stderr.emit("data", Buffer.from("warning: noisy\n"));

  assert.deepEqual(out, ['{"type":"message_end"}\n']);
  assert.deepEqual(err, ["warning: noisy\n"]);
});

test("close and error events reach the callbacks", () => {
  const fake = createFakeChild();
  const { spawnFn } = makeSpawn(fake);
  const proc = spawnFn("pi", [], { cwd: "/work/repo" });

  const closes: [number | null, string | null][] = [];
  const errors: string[] = [];
  proc.onClose((code, signal) => closes.push([code, signal]));
  proc.onError((error) => errors.push(error.message));

  fake.proc.emit("close", 7, "SIGTERM");
  fake.proc.emit("error", new Error("ENOENT pi"));

  assert.deepEqual(closes, [[7, "SIGTERM"]]);
  assert.deepEqual(errors, ["ENOENT pi"]);
});

test("kill forwards the signal to the child", () => {
  const fake = createFakeChild();
  const { spawnFn } = makeSpawn(fake);
  const proc = spawnFn("pi", [], { cwd: "/work/repo" });

  assert.equal(proc.kill("SIGKILL"), true);
  assert.deepEqual(fake.killed, ["SIGKILL"]);
});

test("stdio-less children never reach the stream callbacks", () => {
  const fake = createFakeChild("none");
  const { spawnFn } = makeSpawn(fake);
  const proc = spawnFn("pi", [], { cwd: "/work/repo" });

  const out: string[] = [];
  const err: string[] = [];
  proc.onStdout((chunk) => out.push(chunk));
  proc.onStderr((chunk) => err.push(chunk));

  fake.proc.emit("close", 0, null);

  assert.deepEqual(out, []);
  assert.deepEqual(err, []);
});

/**
 * A socket double for the real connector: an EventEmitter with the socket
 * methods the connector uses. No socket is opened; a test emits `connect`,
 * `error` or `timeout` itself.
 */
class FakeSocket extends EventEmitter {
  timeouts: number[] = [];
  destroyed = 0;
  removed = 0;

  setTimeout(ms: number): void {
    this.timeouts.push(ms);
  }

  override removeAllListeners(): this {
    this.removed += 1;
    return super.removeAllListeners();
  }

  destroy(): this {
    this.destroyed += 1;
    return this;
  }
}

const runConnector = (socket: FakeSocket) => {
  const outcomes: { ok: boolean; error?: string }[] = [];
  const handle = defaultTcpConnect(() => socket)("box", 8080, 40, (outcome) =>
    outcomes.push(outcome),
  );
  return { outcomes, handle };
};

test("the real connector reports a completed connection once", () => {
  const socket = new FakeSocket();
  const { outcomes } = runConnector(socket);

  socket.emit("connect");
  socket.emit("connect");

  assert.deepEqual(outcomes, [{ ok: true }]);
  assert.deepEqual(socket.timeouts, [40]);
  assert.equal(socket.destroyed, 1);
  assert.equal(socket.removed, 1);
});

test("the real connector reports a connection error's text", () => {
  const socket = new FakeSocket();
  const { outcomes } = runConnector(socket);

  socket.emit("error", new Error("connect ECONNREFUSED"));

  assert.deepEqual(outcomes, [{ ok: false, error: "connect ECONNREFUSED" }]);
});

test("the real connector reports a timeout", () => {
  const socket = new FakeSocket();
  const { outcomes } = runConnector(socket);

  socket.emit("timeout");

  assert.deepEqual(outcomes, [{ ok: false, error: "probe timeout" }]);
});

test("tearing the attempt down settles it as aborted, once", () => {
  const socket = new FakeSocket();
  const { outcomes, handle } = runConnector(socket);

  handle.destroy();
  socket.emit("connect");

  assert.deepEqual(outcomes, [{ ok: false, error: "probe aborted" }]);
});
