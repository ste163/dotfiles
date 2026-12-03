import type { Harness } from "@earendil-works/pi-durable";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  acquireLock,
  buildProductionHarness,
  createResearchServer,
  defaultFs,
  productionDeps,
  releaseLock,
  run,
  type LockDeps,
  type MainDeps,
  type MainFs,
} from "./main.ts";
import { durableDirPath, researchDbPath } from "./harness.ts";
import { researchLog } from "./research.ts";
import type { FetchLike } from "./web.ts";

const HOME = "/home/x";

// ---------------------------------------------------------------------------
// Lock helpers

function fakeLock(overrides: Partial<LockDeps>): LockDeps & {
  writes: string[];
  removes: number;
} {
  const state = { writes: [] as string[], removes: 0 };
  return {
    read: () => null,
    write: (pid: string) => {
      state.writes.push(pid);
    },
    remove: () => {
      state.removes += 1;
    },
    isAlive: () => false,
    ...overrides,
    get writes() {
      return state.writes;
    },
    get removes() {
      return state.removes;
    },
  };
}

test("acquireLock writes the pid when no lock is held", () => {
  const lock = fakeLock({});
  assert.equal(acquireLock(lock, 42), "acquired");
  assert.deepEqual(lock.writes, ["42"]);
});

test("acquireLock refuses when the holder is alive", () => {
  const lock = fakeLock({ read: () => "123", isAlive: () => true });
  assert.equal(acquireLock(lock, 42), "held");
  assert.deepEqual(lock.writes, []);
});

test("acquireLock takes over a stale lock", () => {
  const lock = fakeLock({ read: () => "123", isAlive: () => false });
  assert.equal(acquireLock(lock, 42), "acquired");
  assert.deepEqual(lock.writes, ["42"]);
});

test("releaseLock removes the pidfile", () => {
  const lock = fakeLock({});
  releaseLock(lock);
  assert.equal(lock.removes, 1);
});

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

test("productionDeps lock reads, writes, and removes the pidfile through the fs", () => {
  const fs = fakeFs({
    existsSync: (path) => path.endsWith("research.pid"),
    readFileSync: () => "77",
  });
  const deps = productionDeps(HOME, fs, fakeFetch());
  assert.equal(deps.lock.read(), "77");
  deps.lock.write("88");
  assert.equal(fs.writes.get(`${durableDirPath(HOME)}/research.pid`), "88");
  deps.lock.remove();
  assert.ok(fs.mkdirs.length === 0);
  assert.equal(deps.lock.isAlive(process.pid), true);
  assert.equal(deps.lock.isAlive(999999999), false);
});

test("productionDeps mkdir writes the durable dir", () => {
  const fs = fakeFs();
  const deps = productionDeps(HOME, fs, fakeFetch());
  deps.dirs.mkdir(durableDirPath(HOME));
  assert.deepEqual(fs.mkdirs, [durableDirPath(HOME)]);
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

function buildRunDeps(overrides: Partial<MainDeps> = {}): {
  deps: MainDeps;
  harness: { resumes: number; closes: number };
  server: FakeServer;
  transport: { connects: number };
  lock: ReturnType<typeof fakeLock>;
} {
  const lock = fakeLock({});
  const harness = { resumes: 0, closes: 0 };
  const server = fakeServer();
  const transport = { connects: 0 };
  const deps: MainDeps = {
    lock,
    dirs: { mkdir: () => {} },
    homeDir: HOME,
    fetchFn: fakeFetch(),
    web: { search: async () => [], fetchPage: async () => ({ title: "", content: "" }) },
    buildHarness: async () => {
      return {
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
    ...overrides,
  };
  return { deps, harness, server, transport, lock };
}

test("run acquires the lock, opens the harness, registers tools, and connects", async () => {
  const built = buildRunDeps();
  const originalExit = process.exit;
  const exits: number[] = [];
  try {
    process.exit = ((code?: number) => {
      exits.push(code ?? 0);
    }) as never;
    await run(built.deps);

    assert.deepEqual(built.lock.writes, [String(process.pid)]);
    // Boot must NOT auto-resume: frozen jobs wait for research_resume.
    assert.equal(built.harness.resumes, 0);
    assert.deepEqual(built.server.registered.toSorted(), [
      "research_report",
      "research_resume",
      "research_status",
      "research_submit",
    ]);
    assert.equal(built.transport.connects, 1);

    // The research logger seam is wired to the MCP logging channel.
    researchLog("probe line");
    assert.deepEqual(built.server.logged, [
      { level: "info", logger: "research", data: "probe line" },
    ]);

    // stdin close triggers shutdown: harness and server close, lock released, exit 0.
    process.stdin.emit("close");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(built.harness.closes, 1);
    assert.equal(built.server.closes, 1);
    assert.equal(built.lock.removes, 1);
    assert.deepEqual(exits, [0]);

    // SIGTERM after close is a no-op thanks to the closing guard.
    process.emit("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(built.harness.closes, 1);
    assert.equal(built.server.closes, 1);
    assert.equal(built.lock.removes, 1);
    assert.deepEqual(exits, [0]);
  } finally {
    process.exit = originalExit;
  }
});

test("run without an explicit web builds the Ollama web api", async () => {
  const built = buildRunDeps();
  let sawWebApi = false;
  built.deps.buildHarness = async (web) => {
    sawWebApi = web !== undefined;
    return { resume: () => {}, close: async () => {} } as unknown as Harness;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (built.deps as Record<string, unknown>)["web"];
  await run(built.deps);
  assert.equal(sawWebApi, true);
});

test("run refuses to start when another process holds the lock", async () => {
  const built = buildRunDeps({
    lock: fakeLock({ read: () => "123", isAlive: () => true }),
  });
  await assert.rejects(() => run(built.deps), /Another researcher process holds the lock/);
  assert.equal(built.harness.resumes, 0);
});

test("run mkdirs the durable directory before writing the pidfile", async () => {
  // Regression: pidfile write used to precede mkdir, so a first boot died with
  // ENOENT on a missing durable dir.
  const events: string[] = [];
  const mkdirs: string[] = [];
  const lock = fakeLock({});
  const originalWrite = lock.write;
  lock.write = (pid: string) => {
    events.push("lock");
    originalWrite(pid);
  };
  const built = buildRunDeps({
    lock,
    dirs: {
      mkdir: (path: string) => {
        events.push("mkdir");
        mkdirs.push(path);
      },
    },
  });
  await run(built.deps);
  assert.deepEqual(mkdirs, [durableDirPath(HOME)]);
  assert.ok(researchDbPath(HOME).startsWith(durableDirPath(HOME)));
  assert.deepEqual(events, ["mkdir", "lock"]);
});
