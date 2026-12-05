import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  PodmanDriver,
  type ContainerDriver,
  type ContainerInfo,
  type ExecResult,
  type RunPodman,
} from "./container.ts";
import { buildWorkerTools, type WorkerToolDeps } from "./worker-tools.ts";

const container: ContainerInfo = { name: "deep-task-7", id: "abc123def" };

interface ExecCall {
  command: string;
  options?: { input?: string };
}

interface FakeHarness {
  deps: WorkerToolDeps;
  calls: ExecCall[];
  findings: string[];
  reports: string[];
}

/** WorkerToolDeps over a fake driver and fake document sinks: no podman, no fs, no network. */
function fakeHarness(results: ExecResult[], workspace = "/workspace/task"): FakeHarness {
  const calls: ExecCall[] = [];
  const findings: string[] = [];
  const reports: string[] = [];
  const driver: ContainerDriver = {
    spawn: async (name: string) => ({ name, id: "fake-id" }),
    exec: async (_container: ContainerInfo, command: string, options?: { input?: string }) => {
      calls.push(options === undefined ? { command } : { command, options });
      const result = results[calls.length - 1];
      if (result === undefined) throw new Error(`unscripted exec call: ${command}`);
      return result;
    },
    execArgv: async (_container: ContainerInfo, argv: string[]) => {
      calls.push({ command: argv.join(" ") });
      const result = results[calls.length - 1];
      if (result === undefined) throw new Error(`unscripted exec call: ${argv.join(" ")}`);
      return result;
    },
    copyTree: async (_container: ContainerInfo, _hostPath: string, _destPath: string) => {
      const result = results[calls.length - 1];
      if (result === undefined) throw new Error("unscripted copyTree call");
      return result;
    },
    teardown: async () => {},
    listByPrefix: async () => [],
  };
  const deps: WorkerToolDeps = {
    driver,
    workspace,
    resolveContainer: async () => container,
    writeFindings: async (_api: ToolExecutionApi, text: string) => {
      findings.push(text);
    },
    writeReport: async (_api: ToolExecutionApi, markdown: string) => {
      reports.push(markdown);
    },
  };
  return { deps, calls, findings, reports };
}

type WorkerTools = ReturnType<typeof buildWorkerTools>;

/** Run one tool by name and return its single text output item. */
async function callTool(tools: WorkerTools, name: string, args: object): Promise<string> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool !== undefined, `missing tool: ${name}`);
  const execute = tool.execute as (
    args: unknown,
    api: never,
    context: Context,
  ) => Promise<{ output: { text: string }[] }>;
  const result = await execute(args, {} as never, BACKGROUND_CONTEXT);
  assert.equal(result.output.length, 1);
  const text = result.output[0]?.text;
  if (typeof text !== "string") {
    throw new Error(`tool ${name} returned no text output`);
  }
  return text;
}

test("buildWorkerTools returns the five worker tools", () => {
  const tools = buildWorkerTools(fakeHarness([]).deps);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["run_command", "read_file", "write_file", "record_findings", "record_report"],
  );
});

test("run_command assembles exit code and stdout, and appends stderr only when non-empty", async () => {
  const harness = fakeHarness([
    { exitCode: 0, stdout: "built\n", stderr: "" },
    { exitCode: 1, stdout: "", stderr: "boom\n" },
  ]);
  const tools = buildWorkerTools(harness.deps);

  assert.equal(
    await callTool(tools, "run_command", { command: "npm run build" }),
    "exit 0: built\n",
  );
  assert.equal(
    await callTool(tools, "run_command", { command: "npm test" }),
    "exit 1: \nstderr: boom\n",
  );
  assert.deepEqual(harness.calls, [{ command: "npm run build" }, { command: "npm test" }]);
});

test("read_file cats the workspace path and returns the file text", async () => {
  const harness = fakeHarness([{ exitCode: 0, stdout: "file body\n", stderr: "" }]);

  const text = await callTool(buildWorkerTools(harness.deps), "read_file", { path: "notes/a.md" });

  assert.equal(text, "file body\n");
  assert.deepEqual(harness.calls, [{ command: "cat /workspace/task/notes/a.md" }]);
});

test("read_file reports a failing cat with the exit code and stderr", async () => {
  const harness = fakeHarness([{ exitCode: 2, stdout: "", stderr: "cat: a.md: No such file\n" }]);

  const text = await callTool(buildWorkerTools(harness.deps), "read_file", { path: "a.md" });

  assert.equal(text, "read failed: exit 2: cat: a.md: No such file\n");
});

test("read_file refuses a path with a .. segment and runs nothing", async () => {
  const harness = fakeHarness([]);

  const text = await callTool(buildWorkerTools(harness.deps), "read_file", {
    path: "notes/../../etc/passwd",
  });

  assert.equal(
    text,
    'invalid path: notes/../../etc/passwd (".." segments are not allowed; use a workspace-relative path)',
  );
  assert.deepEqual(harness.calls, []);
});

test("read_file refuses an absolute path and runs nothing", async () => {
  const harness = fakeHarness([]);

  const text = await callTool(buildWorkerTools(harness.deps), "read_file", {
    path: "/etc/passwd",
  });

  assert.equal(
    text,
    "invalid path: /etc/passwd (absolute paths are not allowed; use a workspace-relative path)",
  );
  assert.deepEqual(harness.calls, []);
});

test("write_file streams content through the driver input seam and counts bytes", async () => {
  const harness = fakeHarness([{ exitCode: 0, stdout: "", stderr: "" }]);

  const text = await callTool(buildWorkerTools(harness.deps), "write_file", {
    path: "out/report.md",
    content: "abcé",
  });

  assert.equal(text, "written out/report.md (5 bytes)");
  assert.deepEqual(harness.calls, [
    { command: "sh -c 'cat > /workspace/task/out/report.md'", options: { input: "abcé" } },
  ]);
  assert.equal(harness.calls[0]?.command.includes("-i"), false);
});

test("write_file reports a failing write with the exit code and stderr", async () => {
  const harness = fakeHarness([{ exitCode: 1, stdout: "", stderr: "read-only filesystem\n" }]);

  const text = await callTool(buildWorkerTools(harness.deps), "write_file", {
    path: "a.txt",
    content: "hi",
  });

  assert.equal(text, "write failed: exit 1: read-only filesystem\n");
});

test("write_file refuses .. and absolute paths and runs nothing", async () => {
  const harness = fakeHarness([]);
  const tools = buildWorkerTools(harness.deps);

  const escaped = await callTool(tools, "write_file", { path: "../escape.txt", content: "x" });
  const absolute = await callTool(tools, "write_file", { path: "/etc/hosts", content: "x" });

  assert.equal(
    escaped,
    'invalid path: ../escape.txt (".." segments are not allowed; use a workspace-relative path)',
  );
  assert.equal(
    absolute,
    "invalid path: /etc/hosts (absolute paths are not allowed; use a workspace-relative path)",
  );
  assert.deepEqual(harness.calls, []);
});

test("write_file leaves the attached-exec flag to the driver, not to the tool", async () => {
  const podmanCalls: { args: string[]; options?: { input?: string } }[] = [];
  const runPodman: RunPodman = async (args, options) => {
    podmanCalls.push(options === undefined ? { args } : { args, options });
    return { code: 0, stdout: "", stderr: "" };
  };
  const harness = fakeHarness([]);
  const deps: WorkerToolDeps = { ...harness.deps, driver: new PodmanDriver(runPodman) };

  const text = await callTool(buildWorkerTools(deps), "write_file", {
    path: "a.txt",
    content: "hi",
  });

  assert.equal(text, "written a.txt (2 bytes)");
  assert.deepEqual(podmanCalls, [
    {
      args: ["exec", "-i", "deep-task-7", "sh", "-c", "sh -c 'cat > /workspace/task/a.txt'"],
      options: { input: "hi" },
    },
  ]);
});

test("record_findings writes the synthesis to the sink and answers recorded", async () => {
  const harness = fakeHarness([]);

  const text = await callTool(buildWorkerTools(harness.deps), "record_findings", {
    text: "site synthesis",
  });

  assert.equal(text, "recorded");
  assert.deepEqual(harness.findings, ["site synthesis"]);
  assert.deepEqual(harness.calls, []);
});

test("record_report writes the markdown to the sink and answers report written", async () => {
  const harness = fakeHarness([]);

  const text = await callTool(buildWorkerTools(harness.deps), "record_report", {
    markdown: "# Report\n\ndone",
  });

  assert.equal(text, "report written");
  assert.deepEqual(harness.reports, ["# Report\n\ndone"]);
  assert.deepEqual(harness.calls, []);
});
