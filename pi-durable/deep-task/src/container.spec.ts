import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  cleanupOrphans,
  DEFAULT_EXEC_EXIT_CODE,
  DEFAULT_OUTPUT_CAP_BYTES,
  PodmanDriver,
  type ContainerDriver,
  type ContainerInfo,
  type RunPodman,
} from "./container.ts";

interface ScriptedResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface FakePodman {
  calls: { args: string[]; options?: { input?: string } }[];
  runPodman: RunPodman;
}

/** Records every podman invocation and replays the scripted results in order. */
function fakePodman(results: ScriptedResult[]): FakePodman {
  const calls: { args: string[]; options?: { input?: string } }[] = [];
  const runPodman: RunPodman = async (args, options) => {
    calls.push(options === undefined ? { args } : { args, options });
    const result = results[calls.length - 1];
    if (result === undefined) throw new Error(`unscripted podman call: ${args.join(" ")}`);
    return result;
  };
  return { calls, runPodman };
}

const container: ContainerInfo = { name: "deep-task-7", id: "abc123def" };

test("spawn runs the detached container and reports the trimmed id", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "abc123def\n", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  const info = await driver.spawn("deep-task-7", "deep-task-base:latest");

  assert.deepEqual(info, { name: "deep-task-7", id: "abc123def" });
  assert.deepEqual(calls, [
    {
      args: ["run", "-d", "--name", "deep-task-7", "deep-task-base:latest", "sleep", "infinity"],
    },
  ]);
});

test("exec runs the command through sh -c and reports the exit streams", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "hello\n", stderr: "note\n" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "echo hello");

  assert.deepEqual(result, { exitCode: 0, stdout: "hello\n", stderr: "note\n" });
  assert.deepEqual(calls, [{ args: ["exec", "deep-task-7", "sh", "-c", "echo hello"] }]);
});

test("exec with input runs attached and forwards the input to podman", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "cat > notes.md", { input: "file body" });

  assert.deepEqual(result, { exitCode: 0, stdout: "", stderr: "" });
  assert.deepEqual(calls, [
    {
      args: ["exec", "-i", "deep-task-7", "sh", "-c", "cat > notes.md"],
      options: { input: "file body" },
    },
  ]);
});

test("exec forwards an empty input through the attached exec", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  await driver.exec(container, "cat > empty.md", { input: "" });

  assert.deepEqual(calls, [
    {
      args: ["exec", "-i", "deep-task-7", "sh", "-c", "cat > empty.md"],
      options: { input: "" },
    },
  ]);
});

test("exec without input keeps the plain exec args and forwards no options", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "ok\n", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "echo ok");

  assert.deepEqual(result, { exitCode: 0, stdout: "ok\n", stderr: "" });
  assert.deepEqual(calls, [{ args: ["exec", "deep-task-7", "sh", "-c", "echo ok"] }]);
  assert.equal(calls[0]?.options, undefined);
});

test("exec keeps a non-zero exit code from the container", async () => {
  const { runPodman } = fakePodman([{ code: 127, stdout: "", stderr: "not found\n" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "missing-tool");

  assert.equal(result.exitCode, 127);
  assert.equal(result.stderr, "not found\n");
});

test("exec reports exitCode 1 when podman returns a null code", async () => {
  const { runPodman } = fakePodman([{ code: null, stdout: "", stderr: "killed\n" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "sleep 1000");

  assert.equal(result.exitCode, DEFAULT_EXEC_EXIT_CODE);
  assert.equal(result.stderr, "killed\n");
});

test("exec caps stdout and stderr at the configured byte limits", async () => {
  const { runPodman } = fakePodman([
    { code: 0, stdout: "0123456789".repeat(10), stderr: "stderr-tail" },
  ]);
  const driver = new PodmanDriver(runPodman, { stdoutMaxBytes: 8, stderrMaxBytes: 6 });

  const result = await driver.exec(container, "yes");

  assert.equal(result.stdout, "01234567");
  assert.equal(result.stderr, "stderr");
});

test("exec leaves output under the default caps untouched", async () => {
  const stdout = "x".repeat(DEFAULT_OUTPUT_CAP_BYTES);
  const { runPodman } = fakePodman([{ code: 0, stdout, stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  const result = await driver.exec(container, "cat file");

  assert.equal(DEFAULT_OUTPUT_CAP_BYTES, 100000);
  assert.equal(result.stdout.length, DEFAULT_OUTPUT_CAP_BYTES);
  assert.equal(result.stdout, stdout);
});

test("teardown force-removes the container by name", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  await driver.teardown(container);

  assert.deepEqual(calls, [{ args: ["rm", "-f", "deep-task-7"] }]);
});

test("teardown swallows a failing podman run", async () => {
  const calls: { args: string[] }[] = [];
  const runPodman: RunPodman = async (args) => {
    calls.push({ args });
    throw new Error(`podman ${args.join(" ")} failed`);
  };
  const driver = new PodmanDriver(runPodman);

  await assert.doesNotReject(async () => driver.teardown(container));
  assert.deepEqual(calls, [{ args: ["rm", "-f", "deep-task-7"] }]);
});

test("listByPrefix trims names, ignores empty lines, and filters by prefix", async () => {
  const { calls, runPodman } = fakePodman([
    {
      code: 0,
      stdout: "deep-task-1   \n\n  deep-task-2\nother-container\n\n",
      stderr: "",
    },
  ]);
  const driver = new PodmanDriver(runPodman);

  const names = await driver.listByPrefix("deep-task-");

  assert.deepEqual(names, ["deep-task-1", "deep-task-2"]);
  assert.deepEqual(calls, [{ args: ["ps", "-a", "--format", "{{.Names}}"] }]);
});

test("listByPrefix returns nothing when no container matches", async () => {
  const { runPodman } = fakePodman([{ code: 0, stdout: "\n  other\n", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  assert.deepEqual(await driver.listByPrefix("deep-task-"), []);
});

test("cleanupOrphans tears down every prefix match and returns them in order", async () => {
  const { calls, runPodman } = fakePodman([
    { code: 0, stdout: "deep-task-1\ndeep-task-2\n\nkeep-me\n", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
    { code: 0, stdout: "", stderr: "" },
  ]);
  const driver = new PodmanDriver(runPodman);

  const removed = await cleanupOrphans(driver, "deep-task-");

  assert.deepEqual(removed, ["deep-task-1", "deep-task-2"]);
  assert.deepEqual(calls, [
    { args: ["ps", "-a", "--format", "{{.Names}}"] },
    { args: ["rm", "-f", "deep-task-1"] },
    { args: ["rm", "-f", "deep-task-2"] },
  ]);
});

test("cleanupOrphans returns an empty list when there are no orphans", async () => {
  const { calls, runPodman } = fakePodman([{ code: 0, stdout: "\n", stderr: "" }]);
  const driver = new PodmanDriver(runPodman);

  const removed = await cleanupOrphans(driver, "deep-task-");

  assert.deepEqual(removed, []);
  assert.deepEqual(calls, [{ args: ["ps", "-a", "--format", "{{.Names}}"] }]);
});

test("cleanupOrphans works through any driver implementation", async () => {
  const torn: string[] = [];
  const driver: ContainerDriver = {
    spawn: async (name: string) => ({ name, id: "id" }),
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    execArgv: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    copyTree: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    teardown: async (info: ContainerInfo) => {
      torn.push(info.name);
    },
    listByPrefix: async () => ["deep-task-a", "deep-task-b"],
  };

  const removed = await cleanupOrphans(driver, "deep-task-");

  assert.deepEqual(removed, ["deep-task-a", "deep-task-b"]);
  assert.deepEqual(torn, ["deep-task-a", "deep-task-b"]);
});
