import type { Harness } from "@earendil-works/pi-durable";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  buildProductionHarness,
  createResearchServer,
  defaultFs,
  defaultSchedule,
  pidIsAlive,
  productionDeps,
  run,
  type MainDeps,
  type MainFs,
  type Schedule,
} from "./main.ts";
import type { ResearcherConfig } from "./config.ts";
import { durableDirPath, researchDbPath } from "./harness.ts";
import { JobsDoc, ResearchJob } from "./research.ts";
import { researchLog } from "./research.ts";
import type { FetchLike } from "./web.ts";

const HOME = "/home/x";

/** Config values deliberately unlike a real machine's, so threading is visible. */
const CONFIG: ResearcherConfig = {
  baseUrl: "http://box.test:8080/v1",
  providerId: "box",
  modelId: "worker-1",
  modelContextWindow: 65536,
  modelMaxTokens: 4096,
  ollamaBaseUrl: "http://ollama.test:11434",
  reserveTokens: 13107,
  keepRecentTokens: 5000,
  backgroundTokens: 16384,
  maxResults: 7,
  pumpMs: 2500,
};

// ---------------------------------------------------------------------------
// Production wiring (fake fs)

function fakeFs(
  overrides: Partial<MainFs> = {},
): MainFs & { writes: Map<string, string>; mkdirs: string[] } {
  const state = { writes: new Map<string, string>(), mkdirs: [] as string[] };
  return {
    existsSync: () => false,
    readFileSync: () => "",
    writeFileSync: (path: string, content: string) => {
      state.writes.set(path, content);
    },
    unlinkSync: () => {},
    mkdirSync: (path: string) => {
      state.mkdirs.push(path);
    },
    ...overrides,
    get writes() {
      return state.writes;
    },
    get mkdirs() {
      return state.mkdirs;
    },
  };
}

test("defaultFs exposes the real fs functions", () => {
  assert.equal(typeof defaultFs.existsSync, "function");
  assert.equal(typeof defaultFs.readFileSync, "function");
  assert.equal(typeof defaultFs.writeFileSync, "function");
  assert.equal(typeof defaultFs.unlinkSync, "function");
  assert.equal(typeof defaultFs.mkdirSync, "function");
});

test("productionDeps exposes this process's pid and liveness", () => {
  const fs = fakeFs();
  const deps = productionDeps(HOME, fs, fakeFetch(), CONFIG);
  assert.equal(deps.proc.pid, process.pid);
  assert.equal(deps.proc.isAlive(process.pid), true);
  assert.equal(deps.proc.isAlive(999999999), false);
});

test("pidIsAlive reports a pid that does not exist as dead", () => {
  assert.equal(pidIsAlive(999999999), false);
});

test("productionDeps mkdir writes the durable dir", () => {
  const fs = fakeFs();
  const deps = productionDeps(HOME, fs, fakeFetch(), CONFIG);
  deps.dirs.mkdir(durableDirPath(HOME));
  assert.deepEqual(fs.mkdirs, [durableDirPath(HOME)]);
});

test("defaultSchedule runs the fn on a timer and stops on cancel", async () => {
  let ticks = 0;
  const stop = defaultSchedule(
    () => {
      ticks += 1;
    },
    1,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  stop();
  const seen = ticks;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(seen > 0);
  assert.equal(ticks, seen);
});

// ---------------------------------------------------------------------------
// buildProductionHarness

function fakeFetch(): FetchLike {
  return async () => ({ ok: true, status: 200, statusText: "OK", json: async () => ({}) });
}

const fakeOpener = async () => ({ marker: "opener" }) as unknown as Harness;

test("createResearchServer builds an MCP server", () => {
  const server = createResearchServer();
  assert.equal(server.server.getClientCapabilities(), undefined);
});

test("buildProductionHarness opens storage and delegates to the harness factory", async () => {
  const web = { search: async () => [], fetchPage: async () => ({ title: "", content: "" }) };
  const opened: string[] = [];
  const storage = {} as never;
  const harness = await buildProductionHarness(web, "/db.sqlite", {
    config: CONFIG,
    openStorage: async (dbPath) => {
      opened.push(dbPath);
      return storage;
    },
    opener: fakeOpener,
    openHarnessFn: async (deps) => {
      assert.equal(deps.storage, storage);
      assert.equal(deps.web, web);
      assert.equal(deps.opener, fakeOpener);
      return { marker: "harness" } as unknown as Harness;
    },
  });
  assert.deepEqual(opened, ["/db.sqlite"]);
  assert.deepEqual(harness, { marker: "harness" } as unknown as Harness);
});

// ---------------------------------------------------------------------------
// run()

interface FakeServer {
  registered: string[];
  closes: number;
  connects: number;
  logged: { level: string; logger?: string; data: unknown }[];
}

function fakeServer(): FakeServer {
  return { registered: [], closes: 0, connects: 0, logged: [] };
}

/** A queued job as the driver sees it in JobsDoc. */
interface FakeJobEntry {
  topic: string;
  createdAt: number;
  mode: string;
  taskId?: number;
}

/** JobsDoc state the fake harness serves, plus what the pump wrote. */
interface FakeQueueState {
  jobs: Record<string, FakeJobEntry>;
  queue: string[];
  lease: { jobId: string; pid: number; leasedAt: number } | null;
}

interface FakeHarnessLog {
  snapshots: number;
  roots: number;
  resumes: number;
  closes: number;
  claims: { jobId: string; taskId: number }[];
}

const EMPTY_QUEUE: FakeQueueState = { jobs: {}, queue: [], lease: null };

/** Schedule that fires the driver immediately and installs no timer. */
const fireOnce: Schedule = (fn) => {
  fn();
  return () => undefined;
};

function buildRunDeps(
  overrides: Partial<MainDeps> = {},
  queue: FakeQueueState = EMPTY_QUEUE,
): {
  deps: MainDeps;
  harness: FakeHarnessLog;
  server: FakeServer;
  transport: { connects: number };
  timers: { installed: number; ms: number[]; cancel: number; fire(): void };
} {
  const harness: FakeHarnessLog = { snapshots: 0, roots: 0, resumes: 0, closes: 0, claims: [] };
  const server = fakeServer();
  const transport = { connects: 0 };
  const timers: {
    installed: number;
    ms: number[];
    cancel: number;
    fire: () => void;
  } = {
    installed: 0,
    ms: [],
    cancel: 0,
    fire: () => undefined,
  };
  const deps: MainDeps = {
    proc: { pid: 4242, isAlive: () => true },
    dirs: { mkdir: () => {} },
    homeDir: HOME,
    config: CONFIG,
    fetchFn: fakeFetch(),
    web: { search: async () => [], fetchPage: async () => ({ title: "", content: "" }) },
    buildHarness: async () => {
      return {
        snapshot: async (token: unknown) => {
          harness.snapshots += 1;
          return token === JobsDoc ? queue : undefined;
        },
        root: async () => {
          harness.roots += 1;
        },
        commit: async (change: (tx: never) => unknown) => {
          await change({
            createTask: async (task: unknown) => {
              assert.equal(task, ResearchJob);
              return 7;
            },
            doc: async () => queue,
          } as never);
        },
        getTask: async () => undefined,
        resume: () => {
          harness.resumes += 1;
        },
        close: async () => {
          harness.closes += 1;
        },
      } as unknown as Harness;
    },
    buildServer: () =>
      ({
        registerTool: (name: string) => {
          server.registered.push(name);
        },
        close: async () => {
          server.closes += 1;
        },
        connect: async (t: { connect(): Promise<void> }) => {
          server.connects += 1;
          await t.connect();
        },
        sendLoggingMessage: async (params: { level: string; logger?: string; data: unknown }) => {
          server.logged.push(params);
        },
      }) as unknown as McpServer,
    transport: {
      connect: async () => {
        transport.connects += 1;
      },
    } as unknown as StdioServerTransport,
    schedule: (fn: () => void, ms: number) => {
      timers.installed += 1;
      timers.ms.push(ms);
      timers.fire = fn;
      return () => {
        timers.cancel += 1;
      };
    },
    ...overrides,
  };
  return { deps, harness, server, transport, timers };
}

test("run opens the harness, pumps the queue, registers tools, and connects", async () => {
  const built = buildRunDeps();
  const originalExit = process.exit;
  const exits: number[] = [];
  try {
    process.exit = ((code?: number) => {
      exits.push(code ?? 0);
    }) as never;
    await run(built.deps);

    // Boot pumped the queue once at connect, and armed nothing: an empty queue
    // with no lease must not wake the model.
    assert.equal(built.harness.snapshots, 1);
    assert.equal(built.harness.resumes, 0);
    assert.deepEqual(built.server.registered.toSorted(), [
      "research_report",
      "research_resume",
      "research_status",
      "research_submit",
    ]);
    assert.equal(built.transport.connects, 1);
    assert.deepEqual(built.timers.ms, [CONFIG.pumpMs]);

    // The research logger seam is wired to the MCP logging channel.
    researchLog("probe line");
    assert.deepEqual(built.server.logged, [
      { level: "info", logger: "research", data: "probe line" },
    ]);

    // stdin close triggers shutdown: timer stopped, harness and server close, exit 0.
    process.stdin.emit("close");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(built.timers.cancel, 1);
    assert.equal(built.harness.closes, 1);
    assert.equal(built.server.closes, 1);
    assert.deepEqual(exits, [0]);

    // SIGTERM after close is a no-op thanks to the closing guard.
    process.emit("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(built.timers.cancel, 1);
    assert.equal(built.harness.closes, 1);
    assert.equal(built.server.closes, 1);
    assert.deepEqual(exits, [0]);
  } finally {
    process.exit = originalExit;
  }
});

test("run drives the queue on its timer: a queued head claims the slot", async () => {
  const queue: FakeQueueState = {
    jobs: { "job-uuid": { topic: "topic", createdAt: 0, mode: "light" } },
    queue: ["job-uuid"],
    lease: null,
  };
  const built = buildRunDeps({}, queue);
  await run(built.deps);

  // Connect pump claimed the head: the task exists and the slot is leased.
  assert.equal(queue.queue.length, 0);
  assert.equal(queue.lease?.jobId, "job-uuid");
  assert.equal(queue.lease?.pid, 4242);
  assert.equal(typeof queue.lease?.leasedAt, "number");
  assert.equal(queue.jobs["job-uuid"]?.taskId, 7);
  assert.equal(built.harness.resumes, 1);
  assert.equal(built.timers.installed, 1);
});

test("run keeps pumping: a second queued job starts when the slot frees", async () => {
  const queue: FakeQueueState = {
    jobs: {
      first: { topic: "one", createdAt: 0, mode: "light", taskId: 7 },
      second: { topic: "two", createdAt: 0, mode: "light" },
    },
    queue: ["second"],
    lease: { jobId: "first", pid: 4242, leasedAt: 0 },
  };
  const built = buildRunDeps(
    { proc: { pid: 4242, isAlive: () => true } },
    queue,
  );
  await run(built.deps);

  // The live lease holds the slot: the connect pump cannot start the second.
  assert.equal(built.harness.resumes, 0);
  assert.deepEqual(queue.queue, ["second"]);

  // The job settles and frees the lease; the next tick claims the head.
  queue.lease = null;
  built.timers.fire();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(queue.queue, []);
  assert.equal(built.harness.resumes, 1);
  assert.equal(queue.jobs["second"]?.taskId, 7);
});

test("run without an explicit web builds the Ollama web api", async () => {
  const built = buildRunDeps();
  let sawWebApi = false;
  built.deps.buildHarness = async (web) => {
    sawWebApi = web !== undefined;
    return {
      snapshot: async () => EMPTY_QUEUE,
      root: async () => undefined,
      commit: async () => undefined,
      getTask: async () => undefined,
      resume: () => undefined,
      close: async () => undefined,
    } as unknown as Harness;
  };
  delete (built.deps as Record<string, unknown>)["web"];
  await run(built.deps);
  assert.equal(sawWebApi, true);
});

test("run starts with no sessions and every session gets its own researcher", async () => {
  // Regression: the process refused to start while another researcher held a
  // pid lock, so pi's per-session spawns left every session after the first
  // without researcher tools. Connecting must never depend on other processes.
  const built = buildRunDeps();
  const otherRunning = buildRunDeps();
  await run(otherRunning.deps);
  await run(built.deps);
  assert.equal(built.transport.connects, 1);
  assert.equal(built.server.registered.length, 4);
});

test("run mkdirs the durable directory before the harness opens storage", async () => {
  // Regression: durable-dir creation used to sit after a write into that same
  // directory, so a first boot died with ENOENT.
  const events: string[] = [];
  const mkdirs: string[] = [];
  const built = buildRunDeps({
    dirs: {
      mkdir: (path: string) => {
        events.push("mkdir");
        mkdirs.push(path);
      },
    },
  });
  built.deps.buildHarness = async () => {
    events.push("open");
    return {
      snapshot: async () => EMPTY_QUEUE,
      root: async () => undefined,
      commit: async () => undefined,
      getTask: async () => undefined,
      resume: () => undefined,
      close: async () => undefined,
    } as unknown as Harness;
  };
  await run(built.deps);
  assert.deepEqual(mkdirs, [durableDirPath(HOME)]);
  assert.ok(researchDbPath(HOME).startsWith(durableDirPath(HOME)));
  assert.deepEqual(events, ["mkdir", "open"]);
});

test("run pumps the queue on an injected schedule interval", async () => {
  const queue: FakeQueueState = {
    jobs: { "job-uuid": { topic: "topic", createdAt: 0, mode: "deep" } },
    queue: ["job-uuid"],
    lease: null,
  };
  const built = buildRunDeps({ schedule: fireOnce, config: { ...CONFIG, pumpMs: 1 } }, queue);
  await run(built.deps);
  assert.equal(queue.queue.length, 0);
});
