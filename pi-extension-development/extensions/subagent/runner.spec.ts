import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { SpawnedProcess, SubagentDeps } from "./deps.ts";
import { runSubagent } from "./runner.ts";

/**
 * A SpawnedProcess double: it records the child's signals and lets a test
 * drive stdout, stderr, close and error by hand. No process is started.
 */
interface FakeChild extends SpawnedProcess {
  emitStdout(chunk: string): void;
  emitStderr(chunk: string): void;
  close(code: number | null, signal: string | null): void;
  fail(error: Error): void;
  kills: NodeJS.Signals[];
  killResult: boolean;
}

const createChild = (): FakeChild => {
  const handlers = {
    stdout: (_chunk: string): void => undefined,
    stderr: (_chunk: string): void => undefined,
    close: (_code: number | null, _signal: string | null): void => undefined,
    error: (_error: Error): void => undefined,
  };

  const child: FakeChild = {
    kills: [],
    killResult: true,
    onStdout(callback) {
      handlers.stdout = callback;
    },
    onStderr(callback) {
      handlers.stderr = callback;
    },
    onClose(callback) {
      handlers.close = callback;
    },
    onError(callback) {
      handlers.error = callback;
    },
    kill(signal) {
      child.kills.push(signal);
      return child.killResult;
    },
    emitStdout(chunk) {
      handlers.stdout(chunk);
    },
    emitStderr(chunk) {
      handlers.stderr(chunk);
    },
    close(code, signal) {
      handlers.close(code, signal);
    },
    fail(error) {
      handlers.error(error);
    },
  };
  return child;
};

const baseConfig = {
  model: "box/model",
  outputCap: 1024,
  timeoutMs: 0,
  probeHost: "",
  probePort: 8080,
  probeTimeoutMs: 10,
};

const makeDeps = (
  overrides: Partial<SubagentDeps> = {},
  config: Partial<typeof baseConfig> = {},
): SubagentDeps => {
  const child = createChild();
  return {
    spawnProcess: () => child,
    probe: async () => ({ ok: true }),
    cwd: "/work/repo",
    workerPromptPath: "/worker.md",
    config: { ...baseConfig, ...config },
    ...overrides,
  };
};

/** An assistant message with the usage fields the runner accumulates. */
const assistantMessage = (text: string, overrides: Record<string, unknown> = {}): Message =>
  ({
    role: "assistant",
    model: "box/model",
    stopReason: "stop",
    usage: {
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 40,
      cost: { total: 0.5 },
      totalTokens: 99,
    },
    content: [{ type: "text", text }],
    ...overrides,
  }) as unknown as Message;

const messageLine = (message: Message): string =>
  `${JSON.stringify({ type: "message_end", message })}\n`;

/** Let the promise chain run to the point where the child is awaited. */
const settleMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("a signal that is already aborted returns before spawning", async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = 0;
  const deps = makeDeps({
    spawnProcess: () => {
      spawned += 1;
      return createChild();
    },
  });

  const result = await runSubagent("task", deps, controller.signal);

  assert.equal(result.status, "aborted");
  assert.equal(result.exitCode, null);
  assert.equal(result.errorMessage, "Subagent was aborted before starting");
  assert.equal(spawned, 0);
});

test("an unreachable model host fails with its address and reason", async () => {
  const deps = makeDeps(
    { probe: async () => ({ ok: false, error: "connect ECONNREFUSED" }) },
    { probeHost: "steamdeck.local", probePort: 8081 },
  );

  const result = await runSubagent("task", deps);

  assert.equal(result.status, "failed");
  assert.equal(
    result.errorMessage,
    "Subagent model unreachable at steamdeck.local:8081: connect ECONNREFUSED",
  );
});

test("a probe failure without a reason still names the endpoint", async () => {
  const deps = makeDeps(
    { probe: async () => ({ ok: false }) },
    { probeHost: "box", probePort: 8080 },
  );

  const result = await runSubagent("task", deps);

  assert.equal(result.errorMessage, "Subagent model unreachable at box:8080: probe failed");
});

test("a probe that throws is reported as unreachable", async () => {
  const deps = makeDeps(
    {
      probe: async () => {
        throw new Error("socket exploded");
      },
    },
    { probeHost: "box", probePort: 8080 },
  );

  const result = await runSubagent("task", deps);

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "Subagent model unreachable at box:8080: socket exploded");
});

test("an empty probe host skips the probe and spawns the worker", async () => {
  let probed = 0;
  let spawned = 0;
  const deps = makeDeps({
    probe: async () => {
      probed += 1;
      return { ok: true };
    },
    spawnProcess: () => {
      spawned += 1;
      return createChild();
    },
  });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();

  assert.equal(probed, 0);
  assert.equal(spawned, 1);
  pending.catch(() => undefined);
});

test("a spawn throw fails the run with the spawn error", async () => {
  const deps = makeDeps({
    spawnProcess: () => {
      throw new Error("ENOENT pi");
    },
  });

  const result = await runSubagent("task", deps);

  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, null);
  assert.equal(result.errorMessage, "Failed to spawn subagent: ENOENT pi");
});

test("a child error event fails the run", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.fail(new Error("spawn EAGAIN"));

  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "Failed to spawn subagent: spawn EAGAIN");
});

test("a clean run accumulates usage and returns the last assistant text", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("first")));
  child.emitStdout(
    messageLine(
      assistantMessage("final answer", {
        usage: {
          input: 1,
          output: 2,
          cacheRead: 3,
          cacheWrite: 4,
          cost: { total: 0.25 },
          totalTokens: 7,
        },
      }),
    ),
  );
  child.emitStderr("warning: noisy\n");
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary, "final answer");
  assert.equal(result.model, "box/model");
  assert.equal(result.stopReason, "stop");
  assert.equal(result.stderr, "warning: noisy\n");
  assert.deepEqual(result.usage, {
    turns: 2,
    input: 11,
    output: 22,
    cacheRead: 33,
    cacheWrite: 44,
    cost: 0.75,
    contextTokens: 7,
  });
});

test("a summary longer than the byte cap is truncated on a character boundary", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child }, { outputCap: 5 });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("ééééé")));
  child.close(0, null);

  const result = await pending;

  // Two two-byte characters fit in five bytes; a third would not.
  assert.equal(result.summary, "éé");
  assert.ok(Buffer.byteLength(result.summary, "utf8") <= 5);
});

test("no assistant message yields an empty summary and zero turns", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine({ role: "user", content: "hi" } as unknown as Message));
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.summary, "");
  assert.equal(result.usage.turns, 0);
});

test("an assistant message with no text part yields an empty summary", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(
    messageLine(assistantMessage("", { content: [{ type: "thinking", thinking: "hmm" }] })),
  );
  child.close(0, null);

  const result = await pending;

  assert.equal(result.summary, "");
  assert.equal(result.usage.turns, 1);
});

test("non-message and malformed lines are ignored", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout("\n");
  child.emitStdout("   \n");
  child.emitStdout("not json\n");
  child.emitStdout(`${JSON.stringify({ type: "message_end", message: null })}\n`);
  child.emitStdout(`${JSON.stringify({ type: "other" })}\n`);
  child.emitStdout(`${JSON.stringify({ type: "message_end", message: { role: "system" } })}\n`);
  child.emitStdout("null\n");
  child.emitStdout("42\n");
  child.emitStdout(messageLine(assistantMessage("ok")));
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.summary, "ok");
  assert.equal(result.usage.turns, 1);
});

test("a message split across stdout chunks is processed once complete", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  const line = messageLine(assistantMessage("split answer"));
  child.emitStdout(line.slice(0, 20));
  child.emitStdout(line.slice(20));
  child.close(0, null);

  const result = await pending;

  assert.equal(result.summary, "split answer");
});

test("a trailing partial line is processed when the child closes", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("tail answer")).trimEnd());
  child.close(0, null);

  const result = await pending;

  assert.equal(result.summary, "tail answer");
});

test("a non-zero exit fails the run and keeps the summary", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("partial")));
  child.close(7, null);

  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 7);
  assert.equal(result.summary, "partial");
  assert.equal(result.errorMessage, "Subagent exited with code 7");
});

test("a terminating signal fails the run", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.close(null, "SIGSEGV");

  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "Subagent terminated by signal SIGSEGV");
});

test("a worker that stops itself as aborted reports aborted", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("gave up", { stopReason: "aborted" })));
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "aborted");
  assert.equal(result.stopReason, "aborted");
});

test("a worker that stops with an error reports that error", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(
    messageLine(
      assistantMessage("boom", { stopReason: "error", errorMessage: "context window exhausted" }),
    ),
  );
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "context window exhausted");
});

test("a worker error stop without a message uses the fallback text", async () => {
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  child.emitStdout(messageLine(assistantMessage("boom", { stopReason: "error" })));
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "Subagent stopped with error");
});

test("an abort sends SIGTERM and escalates to SIGKILL after the grace period", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child });
  const controller = new AbortController();

  const pending = runSubagent("task", deps, controller.signal);
  await settleMicrotasks();
  controller.abort();

  assert.deepEqual(child.kills, ["SIGTERM"]);

  t.mock.timers.tick(5000);
  assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"]);

  child.close(143, null);
  const result = await pending;

  assert.equal(result.status, "aborted");
  assert.equal(result.errorMessage, "Subagent was aborted");
});

test("an abort the child refuses to take leaves the run to finish normally", async () => {
  const child = createChild();
  child.killResult = false;
  const deps = makeDeps({ spawnProcess: () => child });
  const controller = new AbortController();

  const pending = runSubagent("task", deps, controller.signal);
  await settleMicrotasks();
  controller.abort();
  child.close(0, null);

  const result = await pending;

  assert.equal(result.status, "completed");
});

test("a run past its deadline fails as timed out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child }, { timeoutMs: 1000 });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  t.mock.timers.tick(1000);

  assert.deepEqual(child.kills, ["SIGTERM"]);

  child.close(null, "SIGTERM");
  const result = await pending;

  assert.equal(result.status, "failed");
  assert.equal(result.errorMessage, "Subagent timed out after 1000ms");
});

test("a timeout that is ignored is escalated to SIGKILL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = createChild();
  const deps = makeDeps({ spawnProcess: () => child }, { timeoutMs: 1000 });

  const pending = runSubagent("task", deps);
  await settleMicrotasks();
  t.mock.timers.tick(1000);
  t.mock.timers.tick(5000);

  assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"]);

  child.close(null, "SIGKILL");
  const result = await pending;

  assert.equal(result.status, "failed");
});

test("an abort during the model probe kills the child as soon as it spawns", async () => {
  const child = createChild();
  let releaseProbe: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const deps = makeDeps(
    {
      probe: async () => {
        await gate;
        return { ok: true };
      },
      spawnProcess: () => child,
    },
    { probeHost: "box" },
  );
  const controller = new AbortController();

  const pending = runSubagent("task", deps, controller.signal);
  await settleMicrotasks();
  controller.abort();
  releaseProbe?.();
  await settleMicrotasks();

  assert.deepEqual(child.kills, ["SIGTERM"]);

  child.close(143, null);
  const result = await pending;

  assert.equal(result.status, "aborted");
});
