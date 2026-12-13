import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentDeps, SpawnedProcess } from "./deps.ts";
import createExtension, { createDelegateTool, type DelegateDetails } from "./index.ts";

/** Deps config the tool tests run with; unrelated to the settings defaults. */
const CONFIG = {
  model: "steambox/swift-1.5-iq3_xxs",
  outputCap: 50 * 1024,
  timeoutMs: 600000,
  probeHost: "steamdeck.local",
  probePort: 8080,
  probeTimeoutMs: 5000,
};

interface FakeHandlers {
  stdout: ((chunk: string) => void)[];
  close: ((code: number | null, signal: string | null) => void)[];
}

interface FakeProcess extends SpawnedProcess {
  handlers: FakeHandlers;
}

function createFakeProcess(): FakeProcess {
  const handlers: FakeHandlers = { stdout: [], close: [] };
  return {
    handlers,
    onStdout(callback) {
      handlers.stdout.push(callback);
    },
    onStderr() {},
    onClose(callback) {
      handlers.close.push(callback);
    },
    onError() {},
    kill() {
      return true;
    },
  };
}

function completedEvent(summary: string): string {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: summary }],
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0 },
        totalTokens: 150,
      },
      model: "steambox/swift-1.5-iq3_xxs",
      stopReason: "end",
    },
  });
}

function makeDeps(onSpawn?: (proc: FakeProcess) => void): SubagentDeps {
  return {
    spawnProcess: () => {
      const proc = createFakeProcess();
      if (onSpawn) {
        queueMicrotask(() => {
          proc.handlers.stdout.forEach((cb) => cb(`${completedEvent("task done")}\n`));
          proc.handlers.close.forEach((cb) => cb(0, null));
        });
      }
      return proc;
    },
    cwd: "/work/repo",
    workerPromptPath: "/ext/worker.md",
    probe: async () => ({ ok: true }),
    config: CONFIG,
  };
}

function abortedEvent(): string {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "stopped early" }],
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0 },
        totalTokens: 15,
      },
      model: "steambox/swift-1.5-iq3_xxs",
      stopReason: "aborted",
    },
  });
}

test("extension registers the delegate tool", () => {
  const registered: unknown[] = [];
  const pi = {
    registerTool: (tool: unknown) => {
      registered.push(tool);
    },
    getSettings: () => ({ subagent: CONFIG }),
  } as unknown as ExtensionAPI;
  createExtension(pi);

  assert.equal(registered.length, 1);
  const tool = registered[0] as { name: string; description: string };
  assert.equal(tool.name, "delegate");
  assert.ok(tool.description.includes("ONLY when the user explicitly says to delegate"));
  assert.ok(tool.description.includes("reads stay local"));
});

test("a bad settings namespace fails the first delegate call loudly", async () => {
  const registered: unknown[] = [];
  const pi = {
    registerTool: (tool: unknown) => {
      registered.push(tool);
    },
    getSettings: () => ({ subagent: { ...CONFIG, probePort: "8080" } }),
  } as unknown as ExtensionAPI;
  // Registering must succeed: pi rejects getSettings() while the factory runs.
  createExtension(pi);
  const tool = registered[0] as {
    execute(id: string, params: { task: string }, signal: AbortSignal): Promise<unknown>;
  };
  await assert.rejects(
    tool.execute("call-1", { task: "task" }, new AbortController().signal),
    /subagent\.probePort must be an integer/,
  );
});

test("an unconfigured subagent fails the first delegate call loudly", async () => {
  const registered: unknown[] = [];
  const pi = {
    registerTool: (tool: unknown) => {
      registered.push(tool);
    },
    getSettings: () => ({}),
  } as unknown as ExtensionAPI;
  createExtension(pi);
  const tool = registered[0] as {
    execute(id: string, params: { task: string }, signal: AbortSignal): Promise<unknown>;
  };
  await assert.rejects(
    tool.execute("call-1", { task: "task" }, new AbortController().signal),
    /missing the subagent namespace/,
  );
});

test("the delegate tool's parameter schema is the JSON Schema the model sees", () => {
  const tool = createDelegateTool(makeDeps());

  assert.deepEqual(tool.parameters, {
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "The edit/write task to delegate, with the paths involved",
      },
    },
    required: ["task"],
  });
});

test("execute returns the subagent summary and details on success", async () => {
  const tool = createDelegateTool(makeDeps(() => {}));
  const result = await tool.execute(
    "call-1",
    { task: "rename the file" },
    new AbortController().signal,
  );

  assert.deepEqual(result.content, [{ type: "text", text: "task done" }]);
  const details = result.details as DelegateDetails;
  assert.equal(details.task, "rename the file");
  assert.equal(details.status, "completed");
  assert.equal(details.usage.turns, 1);
});

test("execute surfaces failure text for a failed run", async () => {
  const deps: SubagentDeps = {
    spawnProcess: () => {
      const proc = createFakeProcess();
      queueMicrotask(() => {
        proc.handlers.close.forEach((cb) => cb(9, null));
      });
      return proc;
    },
    cwd: "/work/repo",
    workerPromptPath: "/ext/worker.md",
    probe: async () => ({ ok: true }),
    config: CONFIG,
  };
  const tool = createDelegateTool(deps);
  const result = await tool.execute("call-1", { task: "bad task" }, new AbortController().signal);

  assert.equal(result.content[0]?.text, "Subagent exited with code 9");
  assert.equal((result.details as DelegateDetails).status, "failed");
});

test("execute reports aborted when the signal is already aborted", async () => {
  const tool = createDelegateTool(makeDeps());
  const controller = new AbortController();
  controller.abort();
  const result = await tool.execute("call-1", { task: "never runs" }, controller.signal);

  assert.equal(result.content[0]?.text, "Subagent was aborted before starting");
  assert.equal((result.details as DelegateDetails).status, "aborted");
});

test("execute reports a completed run with no output", async () => {
  const deps: SubagentDeps = {
    spawnProcess: () => {
      const proc = createFakeProcess();
      queueMicrotask(() => {
        proc.handlers.close.forEach((cb) => cb(0, null));
      });
      return proc;
    },
    cwd: "/work/repo",
    workerPromptPath: "/ext/worker.md",
    probe: async () => ({ ok: true }),
    config: CONFIG,
  };
  const tool = createDelegateTool(deps);
  const result = await tool.execute(
    "call-1",
    { task: "silent task" },
    new AbortController().signal,
  );

  assert.equal(result.content[0]?.text, "(subagent completed with no output)");
});

test("execute falls back to a status sentence when a failure has no message", async () => {
  const deps: SubagentDeps = {
    spawnProcess: () => {
      const proc = createFakeProcess();
      queueMicrotask(() => {
        proc.handlers.stdout.forEach((cb) => cb(`${abortedEvent()}\n`));
        proc.handlers.close.forEach((cb) => cb(0, null));
      });
      return proc;
    },
    cwd: "/work/repo",
    workerPromptPath: "/ext/worker.md",
    probe: async () => ({ ok: true }),
    config: CONFIG,
  };
  const tool = createDelegateTool(deps);
  const result = await tool.execute(
    "call-1",
    { task: "aborted task" },
    new AbortController().signal,
  );

  assert.equal(result.content[0]?.text, "Subagent aborted with no output.");
  assert.equal((result.details as DelegateDetails).status, "aborted");
});
