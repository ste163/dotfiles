/**
 * The pi-to-go end-to-end driver : real
 * gate. Plain node, no dependency, a script and not a spec — it runs a real api-hub,
 * two real `pi --mode rpc` harnesses bridged to it, and the real local model at the
 * provider base URL the environment supplies, then asserts the whole list in order.
 *
 * Nothing here is gated or skipped: the provider is proved reachable first, and an
 * unreachable provider fails the run immediately with a non-zero exit . The
 * driver owns the whole show, so every child, every hub and the scratch tree it
 * creates are torn down on every exit path, including a thrown assertion.
 *
 * Scratch : everything under `pi-extension-development/.pi-to-go-e2e/`
 * (gitignored), created by this script and emptied by it. The five `PI_TO_GO_*`
 * overrides go to the api-hub and to every pi child, so nothing touches
 * the extension's `runtime/` and nothing touches a live hub. The scratch port is asserted free
 * before anything binds it. Children run with `--mode rpc`, `--session-dir` and
 * `--agent-dir` inside the scratch tree, a scratch `models.json` built from the
 * env-supplied provider base URL and model id (an address, never a `.local` name —
 * limit 13),
 * `--no-extensions` so only what the run needs loads, and `-e` pointing at this
 * extension (plus the dialog fixture where the blocked leg needs it).
 *
 * Protocol: RPC JSONL over each child's stdio. `extension_ui_request` lines that
 * block (`select`, `input`, `confirm`, `editor`) are answered with the matching
 * `extension_ui_response` — the blocked leg answers on demand, so it can read
 * `blocked: true` while the dialog is open. Fire-and-forget lines (`notify`,
 * `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are recorded and ignored,
 * except where an assertion reads them: `notify` for the toast assertions and
 * `setStatus` for the footer's client count.
 *
 * Style rules this file obeys: `Promise.all` for independent waits, recursion for
 * dependent ones, no `await` inside a loop, a timeout on every wait, one short
 * sentence per prompt, and assertions on frame shapes and state transitions — never
 * on the quality of model prose.
 *
 * Hygiene rules: every discovery-dependent assertion polls the published harness list
 * through the bounded `waitFor` (a single immediate read of a list the hub publishes
 * asynchronously is not a check); the first failed assertion tears everything down and
 * ends this process by itself with exit 1; and the run's whole output is appended
 * synchronously to `pi-extension-development/.e2e-latest.log` — outside the scratch
 * tree `makeTree()` wipes — so a failed run always leaves a readable log.
 */

import { spawn } from "node:child_process";
import { readDotEnv, resolveValue } from "./dotenv.mjs";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";

// --- Layout ---

const HERE = dirname(fileURLToPath(import.meta.url));
/** `extensions/pi-to-go`: the extension this run bridges. */
const EXT_DIR = join(HERE, "..");
/** The extension's one runtime directory: scratch, run log and config. */
const SCRATCH = join(EXT_DIR, "runtime", "e2e");

/**
 * What the run started, in the shape a failure needs to be read: every hub with
 * its log base, every child with its label. `main` prints these when an
 * assertion throws, so a failed run reports its own frames and log lines.
 */
const report = { hubs: [], children: [] };
const HUB_ENTRY = join(EXT_DIR, "api-hub", "index.ts");
const BRIDGE = join(EXT_DIR, "index.ts");
const FIXTURE = join(EXT_DIR, "test-fixtures", "ask-dialog.ts");

/**
 * The durable run log, deliberately outside the scratch tree: `makeTree()` empties
 * `.pi-to-go-e2e/` at the start of every run, so a log written inside it is wiped by
 * the run that wrote it. `.e2e-latest.log` sits in `pi-extension-development`, where
 * the project's `*.log` rule gitignores it, and every line is appended synchronously,
 * so a failed run — and a run killed by a signal — leaves a readable log on disk.
 */
const LOG_PATH = join(EXT_DIR, "runtime", "e2e-latest.log");

/** One log line, written synchronously. A log never decides the run's outcome. */
const appendLog = (line) => {
  try {
    appendFileSync(LOG_PATH, `${line}\n`);
  } catch {
    // A log file that cannot be written is reported on the console, never fatal.
  }
};

/** Run output: durable in `.e2e-latest.log`, and mirrored to stdout. */
const log = (...args) => {
  const line = args.join(" ");
  appendLog(line);
  console.log(line);
};

/** Failure output: durable in `.e2e-latest.log`, and mirrored to stderr. */
const err = (...args) => {
  const line = args.join(" ");
  appendLog(line);
  console.error(line);
};

/**
 * The provider is an input, never a constant. A base URL, a model id, and a label
 * for the provider block: the run refuses to start without the first two, so no
 * machine's address, provider name, or model is baked into this file, and a bench
 * with a different box runs the same script by setting two variables.
 */
/** The provider values live beside the run, in the extension's runtime directory. */
const ENV_FILE = join(EXT_DIR, "runtime", "env");
const fileValues = readDotEnv(ENV_FILE);

const requireProviderValue = (name) => {
  const value = resolveValue(process.env, fileValues, name);
  if (value !== undefined) return value;
  console.error(
    `pi-to-go e2e: ${name} is not set. Put it in ${ENV_FILE} (mode 600) or in the environment; the run binds nothing before it is present.`,
  );
  process.exit(1);
};

const PROVIDER_BASE_URL = requireProviderValue("PI_TO_GO_E2E_PROVIDER_BASE_URL");
const PROVIDER_MODEL = requireProviderValue("PI_TO_GO_E2E_PROVIDER_MODEL");
const PROVIDER_LABEL =
  resolveValue(process.env, fileValues, "PI_TO_GO_E2E_PROVIDER_LABEL") ?? "lan";
const PROVIDER_MODELS_URL = `${PROVIDER_BASE_URL.replace(/\/+$/, "")}/models`;

/** The fixture command the blocked leg fires, the name `ask-dialog.ts` registers. */
const ASK_COMMAND = "/pi-to-go-ask";

/** A scratch port, deliberately away from the 4599 default. */
const PORT = 45199;
/**
 * A second scratch port for the origin leg : the run's own hub is
 * listening on `PORT` for the whole run, so the leg's hub needs a port of its own.
 * Both are far from the plan's 4599, which is the user's live hub and never probed.
 */
const ORIGIN_PORT = 45198;
/**
 * A third scratch port for the protocol gate : the gate needs a hub that
 * is nobody else's, so a refused register cannot be confused with a live harness.
 * Also far from the user's live hub on 4599, which is never probed.
 */
const PROTO_PORT = 45197;
/**
 * The protocol tag the scratch hubs speak, the same literal the HTTP asserts read.
 * protocol "2": the frame set gained the `user` frame and `turn_end.stopped`,
 * and a bridge reporting anything else is refused at register.
 */
const PROTOCOL_TAG = "2";
/** The mixed-case advertised name the origin leg puts in play. */
const MIXED_CASE_HOST = "Box-1.Local";
/** The plan's default port, asserted distinct from the scratch port. */
const DEFAULT_PORT = 4599;

// Timeouts. Generous for a local 262k-context model; every wait has one.
const T = {
  provider: 15_000,
  hubStart: 20_000,
  http: 15_000,
  register: 45_000,
  discovery: 30_000,
  keepalive: 50_000,
  turn: 120_000,
  steer: 120_000,
  settle: 120_000,
  abort: 90_000,
  blocked: 45_000,
  kill: 30_000,
  clients: 45_000,
  respawn: 120_000,
  grace: 15_000,
  refusal: 30_000,
  timeout504: 20_000,
};

/** keepalive interval, mirrored for the cadence assertion. */
const KEEPALIVE_MS = 15_000;

/**
 * Hub grace window, mirrored for the grace-exit assertion. The hub exits this long
 * after its last bridge disconnects, so a pi restart inside the window keeps the same
 * hub and the same port; past it the port is free and the next session spawns one.
 */
const GRACE_MS = 5_000;

/** Poll and timer slack the grace assertion allows the measured exit. */
const GRACE_SLACK_MS = 6_000;

// --- Process bookkeeping: the driver kills only what it started ---

/** Every process this run started, with a label for the log line. */
const started = [];

const track = (proc, label) => {
  started.push({ proc, label });
  return proc;
};

/**
 * Kill everything this run started, bridges first.
 *
 * Reverse start order matters: a bridge respawns its hub when the hub dies under it,
 * and a bridge-spawned hub is detached and unref'd, so it outlives the pi that made it.
 * Killing in start order therefore kills a hub while its bridge is still alive and
 * arms a respawn that appears after the sweep. Start order reversed kills every bridge
 * before the hub it is connected to, so no bridge is alive to respawn anything.
 */
const killStarted = () => {
  for (const { proc, label } of started.toReversed()) {
    if (proc.exitCode !== null || proc.exitSignal !== null) continue;
    try {
      proc.kill("SIGKILL");
      log(`cleanup: killed ${label} pid ${String(proc.pid)}`);
    } catch (error) {
      log(`cleanup: ${label} pid ${String(proc.pid)} already gone (${String(error.code)})`);
    }
  }
};

// --- Assertion machinery: loud, first failure ends the run ---

let passed = 0;
const assertionNames = [];
/** Wall clock from the start of the run, printed with every assertion. */
let runStartedAt = Date.now();
const elapsed = () => `${((Date.now() - runStartedAt) / 1_000).toFixed(1)}s`;

const ok = (name, detail) => {
  passed += 1;
  assertionNames.push(name);
  log(
    `ok   ${String(passed).padStart(2, "0")}  ${name}  @${elapsed()}${detail === undefined ? "" : ` (${detail})`}`,
  );
};

/** Fail loudly: name, detail, non-zero exit. Nothing is weakened. */
const check = (name, condition, detail) => {
  if (condition) {
    ok(name, detail);
    return;
  }
  err(`FAIL ${name}  @${elapsed()}: ${detail ?? "assertion failed"}`);
  throw new Error(`assertion failed: ${name} — ${detail ?? ""}`);
};

const failLoudly = (message) => {
  err(`FAIL ${message}`);
  throw new Error(message);
};

/** One short-lived helper command, captured. `pgrep` and `lsof` are node-free tools. */
const capture = (command, ...args) =>
  new Promise((resolve) => {
    const proc = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    let text = "";
    proc.stdout.on("data", (chunk) => {
      text += chunk.toString("utf8");
    });
    proc.on("error", () => resolve(""));
    proc.on("exit", () => resolve(text));
  });

/**
 * Sweep the api-hub processes this run caused, including the ones a bridge spawned.
 *
 * A bridge spawns the hub detached, so those hubs are not in `started` and they outlive
 * the pi that spawned them. Each candidate is matched by its working directory: a hub
 * whose cwd is inside the scratch tree belongs to this run and nothing else, so only
 * those are killed. Foreign hubs — a hub on the default port, outside this run's tree
 * — are never touched.
 */
const sweepStaleHubs = async () => {
  const found = await capture("pgrep", "-f", "api-hub/index.ts");
  const pids = found
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
  const known = new Set(started.map(({ proc }) => proc.pid));
  const mine = pids.filter((pid) => !known.has(pid));
  const verdicts = await Promise.all(
    mine.map(async (pid) => {
      const lines = (await capture("lsof", "-a", "-d", "cwd", "-p", String(pid), "-Fn"))
        .split("\n")
        .filter((line) => line.startsWith("n"))
        .map((line) => line.slice(1));
      const insideScratch = lines.some(
        (path) => path === SCRATCH || path.startsWith(SCRATCH + "/"),
      );
      if (!insideScratch) return { pid, killed: false, cwd: lines[0] ?? "" };
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        return { pid, killed: false, cwd: "already gone" };
      }
      return { pid, killed: true, cwd: lines[0] ?? "" };
    }),
  );
  const killed = verdicts.filter((verdict) => verdict.killed);
  log(
    `cleanup: ${String(mine.length)} untracked api-hub candidates, ${String(killed.length)} killed (${killed.map((verdict) => `${String(verdict.pid)} cwd ${verdict.cwd}`).join("; ")})`,
  );
};

/** Bind-probe the scratch port: "free" is the proof a hub let go of it. */
const portStateOf = (host, port = PORT) =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", (error) => {
      resolve(String(error.code ?? "unknown"));
    });
    probe.listen(port, host, () => {
      probe.close(() => resolve("free"));
    });
  });

/** The harness shape, checked field by field as it arrives over HTTP. */
const shapeOk = (harness) =>
  typeof harness.id === "string" &&
  typeof harness.cwd === "string" &&
  harness.model !== null &&
  typeof harness.model.id === "string" &&
  typeof harness.model.provider === "string" &&
  typeof harness.idle === "boolean" &&
  typeof harness.pending === "boolean" &&
  typeof harness.blocked === "boolean";

/** The harness of one child, matched by the cwd the child was started in. */
const findHarness = (list, child) => list.find((harness) => harness.cwd === child.cwd);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The hub's published state, kept current by one recursive poller so every wait's
 * condition stays synchronous. Discovery, `blocked`, `idle` and the client count are
 * all read from this snapshot, never from a fresh request inside a polling loop.
 */
const live = { harnesses: [], health: null };
const poller = { stop: true };
const startPoller = (host) => {
  poller.stop = false;
  const tick = async () => {
    if (poller.stop) return;
    try {
      const list = await get(host, "/api/harnesses", T.http);
      live.harnesses = list.json?.harnesses ?? [];
    } catch {
      live.harnesses = [];
    }
    try {
      const health = await get(host, "/api/health", T.http);
      live.health = health.json;
    } catch {
      live.health = null;
    }
    await sleep(250);
    return tick();
  };
  return tick();
};

/** Dependent waits recurse; a timeout on every one of them. */
const waitFor = async (label, timeoutMs, condition) => {
  const startedAt = Date.now();
  const tick = async () => {
    const value = condition();
    if (value !== undefined && value !== false && value !== null) return value;
    if (Date.now() - startedAt > timeoutMs) failLoudly(`timeout waiting for ${label}`);
    await sleep(200);
    return tick();
  };
  return tick();
};

/**
 * The same, for a condition that can only be measured asynchronously — a port
 * probe is the one here. `waitFor`'s condition must be synchronous, because a
 * Promise is truthy whatever the port is doing, so an async probe gets this.
 */
const waitForAsync = async (label, timeoutMs, probe) => {
  const startedAt = Date.now();
  const tick = async () => {
    const value = await probe();
    if (value === "free") return value;
    if (Date.now() - startedAt > timeoutMs) {
      failLoudly(`timeout waiting for ${label} (last port state ${String(value)})`);
    }
    await sleep(500);
    return tick();
  };
  return tick();
};

// --- Scratch tree ---

// ANSI spans arrive in the footer text pi reports over RPC; stripping them is the
// whole reason this regex matches a control character.
// oxlint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

const scratchPath = (...parts) => join(SCRATCH, ...parts);

const makeTree = () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  for (const dir of [
    "",
    "agent",
    // One scratch state root per hub leg: the socket directory, its log directory,
    // and the cwd the hub is spawned in. A spawn into a missing cwd is an ENOENT.
    "run",
    "run/logs",
    "origin",
    "origin/logs",
    "occ",
    "occ/logs",
    "final",
    "final/logs",
    "proto",
    "proto/logs",
    "sessions/a",
    "sessions/b",
    "sessions/c",
    "sessions/d",
    "h-a",
    "h-b",
    "h-c",
    "h-d",
  ]) {
    mkdirSync(scratchPath(dir), { recursive: true, mode: 0o700 });
  }
  // The scratch provider block, built from the env-supplied provider: the base URL
  // address, never a `.local` name, and a `"apiKey": "local"` dummy matching the shape
  // of a real local provider file. No secret of any kind is written here.
  writeFileSync(
    scratchPath("agent", "models.json"),
    `${JSON.stringify(
      {
        providers: {
          [PROVIDER_LABEL]: {
            api: "openai-completions",
            apiKey: "local",
            baseUrl: PROVIDER_BASE_URL,
            models: [
              { contextWindow: 262144, id: PROVIDER_MODEL, input: ["text"], reasoning: true },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
};

/** The bind address: this machine's LAN IPv4, resolved, never hardcoded. */
const lanAddress = () => {
  const interfaces = networkInterfaces();
  const names = ["en0", "en1"];
  for (const name of names) {
    for (const address of interfaces[name] ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  for (const list of Object.values(interfaces)) {
    for (const address of list ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return null;
};

/**
 * The config one leg's processes read. Written into each process's working
 * directory, because that is where the product resolves it — the driver has no
 * environment variable to set and no flag to pass.
 */
const legConfig = (base, host, over = {}) => ({
  port: over.port ?? PORT,
  socket: scratchPath(base, "api-hub.sock"),
  log: scratchPath(base, "logs", "api-hub.log"),
  bind: host,
  // The address, not the `.local` name: an mDNS lookup costs seconds here.
  // `over.advertiseHost` is the only place a *name* enters the driver, and the origin
  // leg is exactly why: an IPv4 literal has no case, so a case-folded origin guard is
  // invisible while every advertised host is an address.
  advertise: over.advertiseHost ?? host,
});

/** Write that config into a working directory, the way a user would. */
const writeLegConfig = (cwdDir, config) => {
  const dir = scratchPath(cwdDir, ".pi", "extensions", "pi-to-go");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
};

const hubUrl = (host) => `http://${host}:${String(PORT)}`;

// --- The api-hub process ---

/** Spawn the hub detached, exactly as a bridge spawns it. */
const startHub = (base, host, over = {}) => {
  writeLegConfig(base, legConfig(base, host, over));
  const proc = spawn(process.execPath, [HUB_ENTRY], {
    cwd: scratchPath(base),
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  proc.exits = [];
  proc.on("exit", (code, signal) => {
    proc.exits.push({ code, signal });
  });
  proc.unref();
  report.hubs.push({ proc, base, label: `api-hub/${base}` });
  return track(proc, `api-hub/${base}`);
};

const readLog = (base) => {
  try {
    return readFileSync(scratchPath(base, "logs", "api-hub.log"), "utf8");
  } catch {
    return "";
  }
};

const logLines = (base) =>
  readLog(base)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

// --- HTTP ---

const get = async (host, path, timeoutMs) => {
  const res = await fetch(`${hubUrl(host)}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
};

const post = async (host, path, body, timeoutMs) => {
  const res = await fetch(`${hubUrl(host)}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: hubUrl(host) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
};

// --- The page's one-file contract ---

/**
 * The accepted PoC page's byte size, the floor the app page must clear: the app shell
 * is the same one file, with the reducer and the shell styles added.
 */
const PAGE_BASELINE_BYTES = 6733;
/** The palette marker the app page's `:root` block carries. */
const PALETTE_MARKER = "--pi-accent";
/**
 * Every mount id the page's reducer writes into. A page that renders nothing in a
 * browser cannot carry all six, which is why the leg reads them from the served bytes.
 */
const PAGE_MOUNT_IDS = ["rail", "chat", "composer", "footer"];

/** Every quoted `src=`/`href=` value in a page, in source order. */
const srcHrefValues = (html) =>
  [...html.matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map(
    (match) => match[1] ?? match[2] ?? "",
  );

// --- The served page's reducer, exercised in-process ---
//
// The page has no spec file and needs none: its contract is the reducer, and the
// reducer is a pure function. This harness extracts the served page's own inline
// script, runs it in `node:vm` against a stubbed DOM, and drives it with frames — no
// browser, no disk I/O, no new dependency.

/** The body of the page's one inline script, null when the page has none. */
const pageScriptOf = (html) => {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  return match === null ? null : match[1];
};

/** One stub DOM node: enough shape for `el`, `clear`, `renderChat` and `follow`. */
const stubNode = (name) => ({
  name,
  className: "",
  hidden: false,
  value: "",
  scrollTop: 0,
  scrollHeight: 0,
  clientHeight: 0,
  children: [],
  textContent: "",
  appendChild(child) {
    this.children.push(child);
    return child;
  },
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  },
  addEventListener() {},
  get firstChild() {
    return this.children.length === 0 ? null : this.children[0];
  },
});

/** Every node under `node` carrying `className`, in document order. */
const nodesWithClass = (node, className, found = []) => {
  if (typeof node.className === "string" && node.className.split(" ").includes(className)) {
    found.push(node);
  }
  for (const child of node.children) nodesWithClass(child, className, found);
  return found;
};

/** True when a needle occurs exactly once: the count a no-duplication leg asserts. */
const exactlyOnce = (value) => value === 1;

/** The text a node renders: its own, or its descendants' joined. */
const renderedText = (node) =>
  node.children.length === 0 ? node.textContent : node.children.map(renderedText).join("");

/** A stubbed `fetch` response: the page reads `response.json()` and nothing else. */
const stubResponse = (body) => ({ ok: true, json: () => Promise.resolve(body) });

/** The stubbed browser the page's script runs against: DOM, location, fetch, EventSource. */
const stubPageWorld = (options = {}) => {
  // The ids the page actually has; nothing for a panel or a log that no longer exists.
  const ids = ["rail", "chat", "prompt", "hint", "footer", "form"];
  const byId = new Map(ids.map((id) => [id, stubNode(id)]));
  /** Every stream the page opened, in order. */
  const eventSources = [];
  const document = {
    createElement: (name) => stubNode(name),
    createTextNode: (text) => ({
      name: "#text",
      className: "",
      children: [],
      textContent: String(text),
    }),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, stubNode(id));
      return byId.get(id);
    },
    addEventListener: () => {},
    visibilityState: "visible",
  };
  const window = {
    location: { host: "scratch.test:45199" },
    // No media query engine here: the page asks about reduced motion and gets "no".
    matchMedia: () => ({ matches: false }),
    // The composer measures its own line height and padding to decide whether the send
    // button sits centred or pinned to the bottom edge.
    getComputedStyle: () => ({ lineHeight: "17.55px", paddingTop: "0px", paddingBottom: "0px" }),
  };
  const response = stubResponse;
  /** Every path the page fetched, so a leg can assert what it asked for. */
  const fetches = [];
  const fetchStub = (path) => {
    fetches.push(String(path));
    if (String(path).includes("health")) {
      return Promise.resolve(
        response({
          protocol: PROTOCOL_TAG,
          uptime: 0,
          bindAddress: "scratch.test",
          advertisedName: "scratch.test",
          bridges: 0,
          clients: 0,
          drops: 0,
        }),
      );
    }
    if (String(path).includes("/history")) return Promise.resolve(response({ turns: [] }));
    return Promise.resolve(
      response({ protocol: PROTOCOL_TAG, harnesses: options.harnesses ?? [] }),
    );
  };
  const context = createContext(undefined);
  Object.assign(context, {
    document,
    window,
    fetch: fetchStub,
    EventSource: class ScratchEventSource {
      constructor(url) {
        this.url = url;
        eventSources.push(String(url));
      }
      close() {}
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    console: { log: () => {}, error: () => {}, warn: () => {} },
  });
  return { context, byId, fetches, eventSources };
};

/**
 * Drive the served page's reducer through one frame sequence and report what it
 * produced. `applyFrame` runs with no rendering in play, so the purity of the reducer
 * is measured, not assumed: a reducer that touched the DOM would show up as chat
 * children appearing before any render.
 */
const pageReducerFacts = async (served) => {
  const script = pageScriptOf(served);
  if (script === null) failLoudly("the served page carries no inline script to exercise");
  const { context, byId } = stubPageWorld();
  runInContext(script, context, { filename: "served-page-inline-script" });
  await sleep(0);
  const chat = byId.get("chat");
  const frames = [
    { type: "user", at: 2, text: "Name three mountains.", origin: "bridge", reqId: "req-op1" },
    { type: "turn_start", at: 3 },
    { type: "delta", at: 4, text: "Everest, Kilimanjaro, Fuji." },
    { type: "tool", at: 5, toolCallId: "call-1", name: "bash", state: "ok" },
    { type: "turn_end", at: 6, id: "turn-op1", stopped: "aborted" },
  ];
  // The `user` frame alone, rendered: the user line must be there before any delta.
  const opened = context.applyFrame(context.state, frames[0]);
  context.state = opened;
  context.renderChat();
  const userRowsBeforeDelta = nodesWithClass(chat, "user").length;
  const asstRowsBeforeDelta = nodesWithClass(chat, "asst").length;
  const userTextBeforeDelta = nodesWithClass(chat, "user").map((row) => renderedText(row))[0];
  // The rest of the sequence, applied with no render in between: purity probe. The
  // chat's child count is captured after the first render; a reducer that touched the
  // DOM would move it, and a reducer that does not leaves it exactly where it was.
  let state = opened;
  const baseChildren = chat.children.length;
  const appliedOnly = [];
  for (const frame of frames.slice(1)) {
    state = context.applyFrame(state, frame);
    appliedOnly.push(chat.children.length);
  }
  context.state = state;
  context.renderChat();
  const turn = state.live[0];
  const userRows = nodesWithClass(chat, "user");
  const stopRows = nodesWithClass(chat, "stop");
  return {
    userRowsBeforeDelta,
    asstRowsBeforeDelta,
    userTextBeforeDelta,
    chatUntouchedByApply: appliedOnly.every((count) => count === baseChildren),
    baseChildren,
    appliedCounts: appliedOnly,
    userRows: userRows.length,
    emptyUserRows: userRows.filter((row) => renderedText(row).trim() === "").length,
    asstRows: nodesWithClass(chat, "asst").length,
    toolRows: nodesWithClass(chat, "tool").length,
    toolText: nodesWithClass(chat, "tool")
      .map((row) => renderedText(row))
      .join("|"),
    stopRows: stopRows.length,
    stopText: stopRows.map((row) => renderedText(row)).join("|"),
    turnCount: state.live.length,
    blocks: turn.userBlocks.length,
    stopped: turn.stopped,
    reqId: turn.reqId,
    open: turn.open,
    assistantText: turn.assistantText,
  };
};

/**
 * The single status strip, rendered for one harness: every fact the page knows must
 * appear, and none of them twice.
 */
const pageStatusStripFacts = async (served) => {
  const script = pageScriptOf(served);
  if (script === null) failLoudly("the served page carries no inline script to exercise");
  const { context, byId } = stubPageWorld();
  runInContext(script, context, { filename: "served-page-inline-script" });
  await sleep(0);
  context.state.clients = 2;
  const harness = {
    id: "4f8ca9",
    cwd: "/repo/app",
    model: { provider: "lan", id: "test-model" },
    thinking: "high",
    idle: false,
    pending: true,
    blocked: true,
  };
  context.state.harness = harness;
  context.renderFooter(harness);
  // The rail is where a harness is named and where the selected one is marked, so the
  // id is asserted there: it must not be lost, and it must not be repeated below.
  context.renderRail([harness]);
  const footer = byId.get("footer");
  const text = renderedText(footer);
  const railText = renderedText(byId.get("rail"));
  const count = (needle) => text.split(needle).length - 1;
  return {
    text,
    app: count("pi-to-go"),
    idInStrip: count("4f8ca9"),
    idInRail: railText.split("4f8ca9").length - 1,
    cwd: count("/repo/app"),
    model: count("lan/test-model"),
    thinking: count("high"),
    working: count("Working…"),
    queued: count("queued"),
    blocked: count("blocked"),
    url: count("url:"),
    clients: count("2 clients connected"),
    headerPresent: byId.has("header") && byId.get("header").children.length > 0,
  };
};

/**
 * Open the served page against a stubbed world holding two harnesses and nothing
 * selected, then report what the page did by itself: the harness it adopted, the
 * history it read and the stream it opened.
 */
const pageAutoSelectFacts = async (served) => {
  const script = pageScriptOf(served);
  if (script === null) failLoudly("the served page carries no inline script to exercise");
  const harnesses = [
    {
      id: "aaaaaa",
      cwd: "/repo/one",
      model: { provider: "lan", id: "m" },
      thinking: "high",
      idle: true,
      pending: false,
      blocked: false,
    },
    {
      id: "bbbbbb",
      cwd: "/repo/two",
      model: { provider: "lan", id: "m" },
      thinking: "high",
      idle: true,
      pending: false,
      blocked: false,
    },
  ];
  const { context, fetches, eventSources } = stubPageWorld({ harnesses });
  runInContext(script, context, { filename: "served-page-inline-script" });
  // The page's discovery runs on load; one tick lets its promise chain settle.
  await sleep(0);
  await sleep(0);
  return {
    selected: context.state.harnessId,
    historyFor: fetches.filter((path) => path.includes("/history")),
    streams: eventSources,
    firstId: harnesses[0].id,
    secondId: harnesses[1].id,
  };
};

/**
 * Publish one harness on a scratch hub with a raw `register` line on that hub's own
 * scratch unix socket. No `pi` process is involved: the harness exists so the hub's
 * POST guards run at all (the harness lookup answers 404 before them), and its
 * socket never answers a forwarded request — which no leg request can reach, because
 * every body in the origin leg dies at a guard . The socket stays open for
 * the leg: closing it would prune the row and arm the hub's grace exit.
 */
const registerScratchHarness = (base, harness, protocol = PROTOCOL_TAG) =>
  new Promise((resolve, reject) => {
    const socket = createConnection(scratchPath(base, "api-hub.sock"));
    socket.once("error", (error) => {
      socket.destroy();
      reject(error);
    });
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ type: "register", ...harness, protocol })}\n`);
      resolve(socket);
    });
  });

/**
 * A `waitFor` for a condition that can only be measured asynchronously and answers
 * with something other than "free" — the protocol gate's discovery reads.
 * Timeouts are loud (a fail, never an assertion), so it adds no assertion count.
 */
const waitForProbe = async (label, timeoutMs, probe) => {
  const startedAt = Date.now();
  const tick = async () => {
    const value = await probe();
    if (value === true) return true;
    if (Date.now() - startedAt > timeoutMs) failLoudly(`timeout waiting for ${label}`);
    await sleep(250);
    return tick();
  };
  return tick();
};

/** HTTP GET on an explicit scratch port: the protocol gate's hub is not the run hub. */
const getOnPort = async (host, port, path, timeoutMs) => {
  const res = await fetch(`http://${host}:${String(port)}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
};

// --- SSE stream client ---

/**
 * One open `/api/harness/<id>/stream`. Frames arrive on a recursive read pump; the
 * client keeps every frame with its arrival time, so cadence and ordering are
 * assertable, and `done` records the hub closing the stream.
 */
const openStream = async (host, id, label) => {
  const controller = new AbortController();
  const res = await fetch(`${hubUrl(host)}/api/harness/${id}/stream`, {
    signal: controller.signal,
  });
  const status = res.status;
  const client = {
    id,
    label,
    status,
    frames: [],
    done: false,
    controller,
    reader: null,
    openedAt: Date.now(),
  };
  log(`stream ${label}: GET /api/harness/${id}/stream -> ${String(status)}`);
  if (!res.ok || res.body === null) return client;
  const reader = res.body.getReader();
  client.reader = reader;
  let fragment = "";
  const push = (chunk) => {
    // `reader.read()` hands back a Uint8Array: `Array.prototype.toString` ignores the
    // encoding argument, so the bytes must go through Buffer to become text.
    fragment += Buffer.from(chunk).toString("utf8");
    const parts = fragment.split("\n\n");
    fragment = parts.pop() ?? "";
    for (const block of parts) {
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (dataLine === undefined) continue;
      try {
        client.frames.push({ frame: JSON.parse(dataLine.slice(6)), at: Date.now() });
      } catch {
        log(`stream ${label}: unparseable frame ${JSON.stringify(dataLine.slice(0, 80))}`);
      }
    }
  };
  const pump = async () => {
    const chunk = await reader.read();
    if (chunk.done) {
      client.done = true;
      return;
    }
    // `chunk.value` is a Uint8Array: hand the bytes to `push`, which decodes them.
    push(chunk.value);
    return pump();
  };
  // The pump owns the read loop; a failed stream read is recorded, never thrown.
  pump().catch((error) => {
    client.error = String(error.code ?? error.message ?? error);
    client.done = true;
  });
  return client;
};

const closeStream = (client) => {
  client.controller.abort();
};

const frameTypes = (client) => client.frames.map((entry) => entry.frame.type);

/** The frames of one type, in arrival order. */
const framesOf = (client, type) =>
  client.frames.filter((entry) => entry.frame.type === type).map((entry) => entry.frame);

/**
 * The stream's whole frame census, hub-stamped and client-arrived. A failed stream
 * assertion prints this, so the run reports the frames it saw.
 */
const frameCensus = (client) =>
  client.frames.map(
    (entry) =>
      `${entry.frame.type}@hub+${String(entry.frame.at - client.openedAt)}/in+${String(entry.at - client.openedAt)}`,
  );

const waitForFrame = (client, timeoutMs, label, predicate) =>
  waitFor(
    `${label}: a ${client.label} stream frame (${client.frames.length} seen: ${frameTypes(client).join(",")})`,
    timeoutMs,
    () => {
      const found = client.frames.find((entry) => predicate(entry.frame, entry.at));
      return found === undefined ? false : found;
    },
  );

// --- The RPC child ---

/** Answer shapes for the blocking `extension_ui_request` methods. */
const uiResponse = (request) => {
  if (request.method === "confirm")
    return { type: "extension_ui_response", id: request.id, confirmed: true };
  if (request.method === "input")
    return { type: "extension_ui_response", id: request.id, value: "yes" };
  if (request.method === "editor")
    return { type: "extension_ui_response", id: request.id, value: "yes" };
  const first = (request.options ?? ["yes"])[0] ?? "yes";
  return { type: "extension_ui_response", id: request.id, value: first };
};

/**
 * One `pi --mode rpc` harness. The line protocol is spoken over its stdio: requests
 * carry an id and the matching `response` resolves the waiter; UI requests are
 * recorded so a blocking one can be answered on demand.
 */
const startChild = (name, host, base, extraExtensions) => {
  const extensions = [BRIDGE, ...extraExtensions];
  const args = [
    "--mode",
    "rpc",
    "--provider",
    PROVIDER_LABEL,
    "--model",
    PROVIDER_MODEL,
    //a 262k-context local model against a 700s wall clock. The thinking level
    // is a run knob, not an assertion: every assertion reads frame shapes and
    // state transitions, and none of them reads model prose.
    "--thinking",
    "minimal",
    "--agent-dir",
    scratchPath("agent"),
    "--session-dir",
    scratchPath("sessions", name),
    "--no-extensions",
    ...extensions.flatMap((path) => ["-e", path]),
    "--approve",
  ];
  // The child resolves the config from its own working directory: the same file the
  // hub it spawns will read, because a spawned hub inherits this cwd.
  writeLegConfig(`h-${name}`, legConfig(base, host));
  const proc = spawn("pi", args, {
    cwd: scratchPath(`h-${name}`),
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const child = {
    name,
    proc,
    cwd: scratchPath(`h-${name}`),
    seq: 0,
    lines: [],
    events: [],
    uiRequests: [],
    answers: [],
    notifies: [],
    statuses: [],
    responses: [],
    errors: [],
    pending: new Map(),
    harnessId: null,
  };
  report.children.push(child);
  let fragment = "";
  proc.stdout.on("data", (chunk) => {
    fragment += chunk.toString("utf8");
    const parts = fragment.split("\n");
    fragment = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      dispatch(child, line);
    }
  });
  proc.stderr.on("data", (chunk) => {
    child.errors.push(chunk.toString("utf8").trim());
  });
  track(proc, `pi/${name}`);
  return child;
};

const dispatch = (child, line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    child.errors.push(`unparseable rpc line ${JSON.stringify(line.slice(0, 120))}`);
    return;
  }
  child.lines.push(message.type);
  if (message.type === "extension_ui_request") {
    child.uiRequests.push(message);
    if (message.method === "notify") child.notifies.push(message);
    if (message.method === "setStatus") child.statuses.push(message);
    return;
  }
  if (message.type === "response") {
    child.responses.push(message);
    const waiter = child.pending.get(message.id);
    if (waiter !== undefined) {
      child.pending.delete(message.id);
      waiter(message);
    }
    return;
  }
  child.events.push({ type: message.type, at: Date.now(), message });
};

/**
 * Fire a request line and return its id without waiting for the `response`.
 *
 * This is what a blocking dialog needs: pi answers a `prompt` line from inside
 * `session.prompt`, and an extension command's handler is awaited first
 * (`agent-session.js:1728-1733`, `preflightResult?.("handled")` after
 * `_tryExecuteExtensionCommand`). A dialog *is* that handler, so its response lands
 * only after the dialog is answered — waiting for it first would wait on an answer
 * the driver has not given.
 */
const rpcFire = (child, command) => {
  child.seq += 1;
  const id = `${child.name}-${String(child.seq)}`;
  child.proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
  return id;
};

const answerUi = (child, request) => {
  const response = uiResponse(request);
  child.answers.push(response);
  child.proc.stdin.write(`${JSON.stringify(response)}\n`);
  return response;
};

const lastStatus = (child) => {
  const last = child.statuses[child.statuses.length - 1];
  return last === undefined ? "" : stripAnsi(last.statusText ?? "");
};

const eventCount = (child, type) => child.events.filter((event) => event.type === type).length;

/**
 * The whole list, in order. Independent waits run under `Promise.all`; legs that
 * depend on each other are one async function that recurses into the next. Every wait
 * carries a timeout; the first failed assertion throws and `main` tears everything down.
 */
const run = async () => {
  const host = lanAddress();
  if (host === null) failLoudly("no non-loopback IPv4 here: the api-hub has no address to bind");
  log(`bind and advertise host: ${host}`);
  makeTree();

  // --- Provider first, loudly. Unreachable ends the run: no gating, no skipping ---
  const provider = await fetch(PROVIDER_MODELS_URL, { signal: AbortSignal.timeout(T.provider) })
    .then(async (res) => ({ status: res.status, json: await res.json() }))
    .catch((error) => ({ status: 0, json: null, error: String(error.code ?? error.message) }));
  const providerIds = (provider.json?.data ?? []).map((entry) => entry.id);
  check(
    "0-provider-reachable",
    provider.status === 200 && providerIds.includes(PROVIDER_MODEL),
    `GET ${PROVIDER_MODELS_URL} -> ${String(provider.status)} ${JSON.stringify(providerIds)} ${String(provider.error ?? "")}`,
  );

  // --- The scratch port, asserted free before anything binds it ---
  check("0-scratch-port-is-not-the-default", PORT !== DEFAULT_PORT, `scratch port ${String(PORT)}`);
  // A hub from an earlier run exits 5s after its last bridge disconnects, so the
  // port can still be held for a moment. Bounded wait, then the same assertion: a
  // port that never frees is still a failure.
  await waitForAsync("the scratch port to be free", T.hubStart, () => portStateOf(host));
  const portState = await portStateOf(host);
  check("0-scratch-port-free", portState === "free", `port ${String(PORT)}: ${portState}`);

  // --- The api-hub, on the scratch socket, log, port and addresses ---
  const hub = startHub("run", host);
  const listening = await waitFor("the hub logging that it listens", T.hubStart, () => {
    const line = logLines("run").find((candidate) => candidate.startsWith("api-hub listening on "));
    return line === undefined ? false : line;
  });
  ok("0-api-hub-started", listening);
  void startPoller(host);

  // --- The page, served from the exact WEB_ROOT that static.ts resolves ---
  const root = await get(host, "/", T.http);
  const webPath = await get(host, "/web/index.html", T.http);
  const served = root.text;
  const pageBytes = Buffer.byteLength(served, "utf8");
  const styleBlocks = (served.match(/<style\b/g) ?? []).length;
  const externalRefs = srcHrefValues(served).filter((value) => value.includes("http://"));
  // This leg's letter changed when the page gained a style block; its intent is the
  // accepted page's: the accepted page had no CSS at all, and the app page has exactly
  // one `<style>` block and no other asset. The
  // one-file contract is what the leg proves — one style block, no `<link rel>`, no
  // `<script src>`, no external URL in any `src`/`href`, and a page that grew past the
  // accepted one.
  check(
    "0-page-served-at-root",
    root.status === 200 &&
      String(root.headers.get("content-type")).startsWith("text/html") &&
      served.includes("pi-to-go") &&
      served.includes("Send") &&
      served.includes("Abort") &&
      !served.includes("<link rel") &&
      !served.includes("<script src") &&
      externalRefs.length === 0 &&
      styleBlocks === 1 &&
      pageBytes > PAGE_BASELINE_BYTES,
    `GET / -> ${String(root.status)}, ${String(pageBytes)} bytes (accepted page ${String(PAGE_BASELINE_BYTES)}), ${String(styleBlocks)} <style> block, no <link rel>, no <script src>, no http:// in any src/href (${String(externalRefs.length)} external refs)`,
  );
  check(
    "0-page-served-at-web-path",
    webPath.status === 200 && webPath.text === served,
    `GET /web/index.html -> ${String(webPath.status)}, identical bytes to GET /`,
  );
  const emptyList = await get(host, "/api/harnesses", T.http);
  check(
    "0-harnesses-endpoint-answers",
    emptyList.status === 200 &&
      emptyList.json?.protocol === PROTOCOL_TAG &&
      Array.isArray(emptyList.json.harnesses),
    `GET /api/harnesses -> ${String(emptyList.status)} ${JSON.stringify(emptyList.json)}`,
  );

  // --- the served page's reducer, run in-process against a stubbed DOM ---
  // The page ships with no spec file: its contract is the reducer, and the reducer is
  // proven here by feeding the served page's own script the frames it must handle.
  const reducerFacts = await pageReducerFacts(served);
  check(
    "0-served-page-reducer-renders-the-user-frame-and-the-stop-stamp",
    reducerFacts.userRowsBeforeDelta === 1 &&
      reducerFacts.asstRowsBeforeDelta === 0 &&
      reducerFacts.userTextBeforeDelta.startsWith("Name three mountains.") &&
      reducerFacts.userTextBeforeDelta.includes("confirmed") &&
      reducerFacts.chatUntouchedByApply === true &&
      reducerFacts.turnCount === 1 &&
      reducerFacts.userRows === 1 &&
      reducerFacts.emptyUserRows === 0 &&
      reducerFacts.blocks === 1 &&
      reducerFacts.reqId === "req-op1" &&
      reducerFacts.asstRows === 1 &&
      reducerFacts.toolRows === 1 &&
      reducerFacts.toolText.includes("bash") &&
      reducerFacts.stopRows === 1 &&
      reducerFacts.stopText === "· stopped: aborted" &&
      reducerFacts.stopped === "aborted" &&
      reducerFacts.open === false,
    `user(bridge,reqId) -> turn_start -> delta -> tool -> turn_end(aborted) in node:vm: user line ${JSON.stringify(reducerFacts.userTextBeforeDelta)} rendered with ${String(reducerFacts.asstRowsBeforeDelta)} assistant rows before any delta; reducer touched no DOM across ${String(reducerFacts.appliedCounts.length)} applies (chat children ${JSON.stringify(reducerFacts.appliedCounts)} against ${String(reducerFacts.baseChildren)}); 1 turn row, ${String(reducerFacts.userRows)} user row (${String(reducerFacts.emptyUserRows)} empty), ${String(reducerFacts.blocks)} injected block${reducerFacts.reqId === undefined ? "" : ` reqId ${reducerFacts.reqId}`}, ${String(reducerFacts.toolRows)} tool row ${JSON.stringify(reducerFacts.toolText)}, stamp ${JSON.stringify(reducerFacts.stopText)}, turn.open ${String(reducerFacts.open)}`,
  );

  // The page adopts a harness by itself: with two on offer and nothing selected, the
  // first in discovery order is selected, its history read and its stream opened, and
  // the second is left alone. No click, no query string.
  const autoSelect = await pageAutoSelectFacts(served);
  check(
    "0-page-selects-the-first-harness-by-itself",
    autoSelect.selected === autoSelect.firstId &&
      autoSelect.historyFor.length === 1 &&
      autoSelect.historyFor[0].includes(autoSelect.firstId) &&
      autoSelect.streams.length === 1 &&
      autoSelect.streams[0].endsWith(`/api/harness/${autoSelect.firstId}/stream`),
    `page opened with two harnesses: selected ${JSON.stringify(autoSelect.selected)} (first is ${JSON.stringify(autoSelect.firstId)}, second ${JSON.stringify(autoSelect.secondId)}), history read ${JSON.stringify(autoSelect.historyFor)}, streams opened ${JSON.stringify(autoSelect.streams)}`,
  );

  // One status strip, every fact once. The page knows ten things about a harness and
  // its connection; a fact printed twice is the duplication this leg exists to catch,
  // and a fact printed zero times is the loss it also catches.
  const strip = await pageStatusStripFacts(served);
  const stripCounts = `pi-to-go×${String(strip.app)} cwd×${String(strip.cwd)} model×${String(strip.model)} thinking×${String(strip.thinking)} working×${String(strip.working)} queued×${String(strip.queued)} blocked×${String(strip.blocked)} url×${String(strip.url)} clients×${String(strip.clients)}; id: ${String(strip.idInRail)} in the rail, ${String(strip.idInStrip)} in the strip`;
  check(
    "0-status-strip-carries-every-fact-once",
    exactlyOnce(strip.app) &&
      strip.idInStrip === 0 &&
      strip.idInRail === 1 &&
      exactlyOnce(strip.cwd) &&
      exactlyOnce(strip.model) &&
      exactlyOnce(strip.thinking) &&
      exactlyOnce(strip.working) &&
      exactlyOnce(strip.queued) &&
      exactlyOnce(strip.blocked) &&
      exactlyOnce(strip.url) &&
      exactlyOnce(strip.clients) &&
      strip.headerPresent === false,
    `strip ${JSON.stringify(strip.text)}: ${stripCounts}; separate second panel present: ${String(strip.headerPresent)}`,
  );

  // --- two real bridged rpc harnesses ---
  const a = startChild("a", host, "run", []);
  const b = startChild("b", host, "run", [FIXTURE]);
  const two = await waitFor("both harnesses published", T.register, () => {
    const list = live.harnesses;
    const first = findHarness(list, a);
    const second = findHarness(list, b);
    if (first === undefined || second === undefined) return false;
    return { list, first, second };
  });
  const bridged = (child) => {
    const footer = lastStatus(child);
    return footer.includes("id:") && footer.includes("url:") && !footer.includes("api-hub failed");
  };
  // The footer is written on the bridge's first `state` frame, which the desk sees
  // as a `setStatus` line. Registration lands before it, so the footer is waited
  // for, never sampled: a sample races the first state frame by milliseconds.
  const footers = await waitFor("both bridged harnesses rendering their footer", T.register, () =>
    bridged(a) && bridged(b) ? [lastStatus(a), lastStatus(b)] : false,
  );
  check(
    "1-two-bridged-rpc-harnesses",
    two.list.length === 2 &&
      /^[0-9a-f]{6}$/.test(two.first.id) &&
      /^[0-9a-f]{6}$/.test(two.second.id) &&
      two.first.id !== two.second.id &&
      bridged(a) &&
      bridged(b),
    `ids ${two.first.id} (${a.name}) and ${two.second.id} (${b.name}); footers: ${JSON.stringify(footers)}`,
  );
  a.harnessId = two.first.id;
  b.harnessId = two.second.id;

  // --- discovery lists both with live state ---
  const listed = two.list;
  check(
    "2-discovery-lists-both-with-live-state",
    listed.length === 2 &&
      listed.every(shapeOk) &&
      listed.every((harness) => harness.model.provider === PROVIDER_LABEL) &&
      listed.every((harness) => harness.blocked === false),
    listed
      .map((harness) => `${harness.id} ${harness.model.id} idle=${String(harness.idle)}`)
      .join("; "),
  );

  // --- (stream on b) and /4/6 (chat on a): independent, so they run together ---
  const keepaliveLeg = async () => {
    const streamB = await openStream(host, b.harnessId, "b");
    const opening = await waitForFrame(
      streamB,
      T.discovery,
      "the opening frame",
      (frame) => frame.type !== undefined,
    );
    check(
      "3-stream-opens-with-a-state-frame",
      opening.frame.type === "state" && opening.frame.payload?.id === b.harnessId,
      `first frame ${opening.frame.type} carrying harness ${String(opening.frame.payload?.id)}`,
    );
    const beats = await waitFor("two keepalive frames", T.keepalive, () => {
      const found = framesOf(streamB, "keepalive");
      return found.length >= 2 ? found : false;
    });
    // Cadence is measured on the hub's own `at` stamps: one client read can carry
    // several frames, and every frame in a chunk shares one arrival time, so the
    // client clock cannot measure a 15000ms interval. `frame.at` is the hub's
    // ticker stamp, which is the interval asserts.
    const stamps = framesOf(streamB, "keepalive").map((frame) => frame.at);
    const gaps = stamps.slice(1).map((at, index) => at - (stamps[index] ?? 0));
    const smallest = gaps.length === 0 ? 0 : Math.min(...gaps);
    const largest = gaps.length === 0 ? 0 : Math.max(...gaps);
    check(
      "3-then-keepalive-cadence",
      beats.length >= 2 &&
        gaps.length >= 1 &&
        smallest >= KEEPALIVE_MS &&
        largest <= KEEPALIVE_MS + 6_000,
      `${String(beats.length)} keepalive frames, hub-stamped gaps ${JSON.stringify(gaps)}ms against the ${String(KEEPALIVE_MS)}ms interval; stream b census ${JSON.stringify(frameCensus(streamB))}`,
    );
    return streamB;
  };

  const chatLeg = async () => {
    const streamA = await openStream(host, a.harnessId, "a");
    const openedAt = Date.now();
    const handoff = await post(
      host,
      `/api/harness/${a.harnessId}/chat`,
      { type: "auto", message: "Say hello in three words." },
      T.http,
    );
    check(
      "5-chat-answers-a-handoff",
      handoff.status === 200 && handoff.json?.ok === true,
      `POST chat -> ${String(handoff.status)} ${JSON.stringify(handoff.json)}`,
    );
    const turnStart = await waitForFrame(
      streamA,
      T.turn,
      "turn_start",
      (frame) => frame.type === "turn_start",
    );
    // pi's own delivery point reaches the stream, so the user frame of this run
    // is on it before the run's first delta. `openedAt` is the client clock
    // stamped right before the POST, so only this run's frames can match.
    const userFrame = await waitForFrame(
      streamA,
      T.turn,
      "the user frame of this run",
      (frame, at) =>
        frame.type === "user" &&
        frame.text === "Say hello in three words." &&
        frame.origin === "bridge" &&
        at >= openedAt,
    );
    const delta = await waitForFrame(
      streamA,
      T.turn,
      "a delta with text",
      (frame) => frame.type === "delta" && frame.text.length > 0,
    );
    const userIdx = streamA.frames.indexOf(userFrame);
    const firstDeltaIdx = streamA.frames.findIndex(
      (entry) => entry.frame.type === "delta" && entry.at >= openedAt,
    );
    check(
      "17-user-frame-precedes-the-first-delta",
      userIdx >= 0 &&
        firstDeltaIdx >= 0 &&
        userIdx < firstDeltaIdx &&
        userFrame.frame.text === "Say hello in three words." &&
        userFrame.frame.origin === "bridge" &&
        typeof userFrame.frame.reqId === "string" &&
        userFrame.frame.reqId.length > 0,
      `user frame at stream index ${String(userIdx)} (origin ${userFrame.frame.origin}, reqId ${String(userFrame.frame.reqId)}, text ${JSON.stringify(userFrame.frame.text)}) precedes this run's first delta at index ${String(firstDeltaIdx)}; turn_start at index ${String(streamA.frames.indexOf(turnStart))}`,
    );
    const turnEnd = await waitForFrame(
      streamA,
      T.turn,
      "turn_end carrying a turn id",
      (frame) => frame.type === "turn_end" && typeof frame.id === "string" && frame.id.length > 0,
    );
    const settled = await waitForFrame(
      streamA,
      T.settle,
      "agent_settled as a state frame with idle true",
      (frame, at) => frame.type === "state" && frame.payload.idle === true && at >= turnEnd.at,
    );
    const piSettled = await waitFor(
      "pi's own agent_settled event line",
      T.settle,
      () => eventCount(a, "agent_settled") >= 1,
    );
    check(
      "5-turn-start-delta-turn-end-agent-settled",
      turnStart.frame.type === "turn_start" &&
        delta.frame.text.length > 0 &&
        typeof turnEnd.frame.id === "string" &&
        settled.frame.payload.idle === true &&
        piSettled === true &&
        turnStart.at >= openedAt,
      `turn_start, then ${String(delta.frame.text.length)} chars of cumulative delta, then turn_end id ${turnEnd.frame.id}, then state idle true and pi's agent_settled`,
    );
    const settledRows = await get(host, `/api/harness/${a.harnessId}/history`, T.http);
    const rows = settledRows.json?.turns ?? [];
    const first = rows[0];
    check(
      "4-history-returns-settled-turns-only",
      settledRows.status === 200 &&
        rows.length === 1 &&
        first !== undefined &&
        first.userText === "Say hello in three words." &&
        first.assistantText.length > 0 &&
        Array.isArray(first.tools) &&
        typeof first.at === "number" &&
        typeof first.id === "string",
      `${String(rows.length)} settled row: userText ${JSON.stringify(first?.userText)}, assistantText ${String(first?.assistantText.length ?? 0)} chars, stopped ${JSON.stringify(first?.stopped)}`,
    );

    // The live stream says why the turn ended, and it says the same thing
    // the settled-only history says.
    const stoppedRow = rows.find((row) => row.id === turnEnd.frame.id);
    check(
      "17-turn-end-carries-stopped-and-the-settled-history-agrees",
      (typeof turnEnd.frame.stopped === "string" || turnEnd.frame.stopped === null) &&
        stoppedRow !== undefined &&
        stoppedRow.stopped === turnEnd.frame.stopped &&
        first !== undefined &&
        first.userText === "Say hello in three words.",
      `turn_end id ${turnEnd.frame.id} carries stopped ${JSON.stringify(turnEnd.frame.stopped)}; the settled history's row for that id carries ${JSON.stringify(stoppedRow?.stopped)}; they agree`,
    );

    // An in-flight turn belongs to the stream and never to history.
    const inflight = await post(
      host,
      `/api/harness/${a.harnessId}/chat`,
      { type: "auto", message: "Describe the sea in ninety words." },
      T.http,
    );
    check(
      "4-in-flight-run-started",
      inflight.status === 200 && inflight.json?.ok === true,
      `POST chat -> ${String(inflight.status)} ${JSON.stringify(inflight.json)}`,
    );
    const inflightStart = await waitForFrame(
      streamA,
      T.turn,
      "the in-flight turn_start",
      (frame, at) => frame.type === "turn_start" && at > turnEnd.at,
    );
    const inflightDelta = await waitForFrame(
      streamA,
      T.turn,
      "an in-flight delta",
      (frame, at) => frame.type === "delta" && at > inflightStart.at,
    );
    const duringRun = await get(host, `/api/harness/${a.harnessId}/history`, T.http);
    const duringRows = duringRun.json?.turns ?? [];
    check(
      "4-history-never-carries-the-in-flight-turn",
      duringRows.length === rows.length && duringRows.every((row) => row.assistantText.length > 0),
      `mid-run history returns ${String(duringRows.length)} settled rows while the stream is mid turn (delta of ${String(inflightDelta.frame.text.length)} chars in flight)`,
    );

    // --- the page the reducer writes into ---
    const app = await get(host, "/", T.http);
    const mountAttrs = PAGE_MOUNT_IDS.map((id) => `id="${id}"`);
    check(
      "0-page-carries-the-palette-and-every-mount-id",
      app.status === 200 &&
        app.text.includes(PALETTE_MARKER) &&
        mountAttrs.every((attribute) => app.text.includes(attribute)),
      `GET / -> ${String(app.status)}, ${PALETTE_MARKER} present; every reducer mount id present (${PAGE_MOUNT_IDS.join(", ")})`,
    );

    // --- steer mid-run, with the deltas continuing into the next turn ---
    const deltasBefore = framesOf(streamA, "delta").length;
    const steered = await post(
      host,
      `/api/harness/${a.harnessId}/chat`,
      { type: "steer", message: "Make it about mountains instead." },
      T.http,
    );
    check(
      "6-steer-is-accepted-mid-run",
      steered.status === 200 && steered.json?.ok === true,
      `POST steer -> ${String(steered.status)} ${JSON.stringify(steered.json)}`,
    );
    const nextTurn = await waitForFrame(
      streamA,
      T.steer,
      "the next turn_start",
      (frame, at) => frame.type === "turn_start" && at > inflightStart.at,
    );
    // pi delivers a queued steer inside the turn that follows the
    // in-flight turn's turn_end (pi-agent-core agent-loop.js:191,118,122), so its
    // `user` frame lands in the open turn, after a delta and before that turn's close.
    const steerUser = await waitForFrame(
      streamA,
      T.steer,
      "the steer's user frame",
      (frame, at) =>
        frame.type === "user" &&
        frame.text === "Make it about mountains instead." &&
        frame.origin === "bridge" &&
        at > inflightDelta.at,
    );
    const nextDelta = await waitForFrame(
      streamA,
      T.steer,
      "a delta in the next turn",
      (frame, at) => frame.type === "delta" && at > nextTurn.at,
    );
    const nextEnd = await waitForFrame(
      streamA,
      T.steer,
      "the next turn_end",
      (frame, at) => frame.type === "turn_end" && at > nextTurn.at,
    );
    const steerUserIdx = streamA.frames.indexOf(steerUser);
    const nextTurnIdx = streamA.frames.indexOf(nextTurn);
    const nextEndIdx = streamA.frames.indexOf(nextEnd);
    const inflightDeltaIdx = streamA.frames.indexOf(inflightDelta);
    check(
      "17-steer-user-frame-lands-inside-the-open-turn",
      steerUserIdx > inflightDeltaIdx &&
        steerUserIdx > nextTurnIdx &&
        steerUserIdx < nextEndIdx &&
        steerUser.frame.text === "Make it about mountains instead." &&
        steerUser.frame.origin === "bridge" &&
        typeof steerUser.frame.reqId === "string" &&
        steerUser.frame.reqId.length > 0,
      `steer user frame at stream index ${String(steerUserIdx)} (reqId ${String(steerUser.frame.reqId)}): after the in-flight delta at index ${String(inflightDeltaIdx)}, inside the turn opened at index ${String(nextTurnIdx)} and closed by its turn_end at index ${String(nextEndIdx)}; frames ${JSON.stringify(frameCensus(streamA).slice(Math.max(0, steerUserIdx - 3), nextEndIdx + 2))}`,
    );
    const settledAgain = await waitForFrame(
      streamA,
      T.settle,
      "the harness to settle",
      (frame, at) => frame.type === "state" && frame.payload.idle === true && at >= nextEnd.at,
    );
    check(
      "6-steer-continues-the-delta-stream-into-the-next-turn",
      framesOf(streamA, "delta").length > deltasBefore &&
        nextDelta.at > nextTurn.at &&
        nextEnd.at >= nextDelta.at &&
        settledAgain.frame.payload.idle === true,
      `${String(framesOf(streamA, "delta").length - deltasBefore)} delta frames after the steer, spanning a new turn_start and turn_end, ending idle`,
    );
    return { streamA, settledCount: rows.length };
  };

  const [streamB, legA] = await Promise.all([keepaliveLeg(), chatLeg()]);

  // --- abort a long run; the harness goes idle and takes the next prompt ---
  const longRun = await post(
    host,
    `/api/harness/${a.harnessId}/chat`,
    { type: "auto", message: "Describe the wind in a hundred and forty words." },
    T.http,
  );
  check(
    "7-a-long-run-is-running",
    longRun.status === 200 && longRun.json?.ok === true,
    `POST chat -> ${String(longRun.status)} ${JSON.stringify(longRun.json)}`,
  );
  const abortMarker = Date.now();
  const longDelta = await waitForFrame(
    legA.streamA,
    T.turn,
    "a delta from the long run",
    (frame, at) => frame.type === "delta" && frame.text.length > 0 && at > abortMarker,
  );
  const aborted = await post(host, `/api/harness/${a.harnessId}/abort`, {}, T.http);
  const idleFrame = await waitForFrame(
    legA.streamA,
    T.abort,
    "a state frame with idle true after the abort",
    (frame, at) => frame.type === "state" && frame.payload.idle === true && at > longDelta.at,
  );
  const idleInDiscovery = await waitFor("discovery reporting the harness idle", T.discovery, () => {
    const harness = findHarness(live.harnesses, a);
    return harness === undefined ? false : harness.idle === true;
  });
  const afterAbort = await post(
    host,
    `/api/harness/${a.harnessId}/chat`,
    { type: "auto", message: "Say goodbye in two words." },
    T.http,
  );
  const freshTurn = await waitForFrame(
    legA.streamA,
    T.turn,
    "a turn_start for the prompt after the abort",
    (frame, at) => frame.type === "turn_start" && at > longDelta.at,
  );
  check(
    "7-abort-leaves-the-harness-idle-and-accepting",
    aborted.status === 200 &&
      aborted.json?.ok === true &&
      idleFrame.frame.payload.idle === true &&
      idleInDiscovery === true &&
      afterAbort.status === 200 &&
      freshTurn.frame.type === "turn_start",
    `POST abort answered ${JSON.stringify(aborted.json)}; state idle true; discovery idle true; the next prompt opened a turn`,
  );

  // --- the fixture opens ctx.ui.select; blocked, then cleared ---
  const askId = rpcFire(b, { type: "prompt", message: ASK_COMMAND });
  const dialog = await waitFor("the fixture's ctx.ui.select request", T.blocked, () => {
    const request = b.uiRequests.find((candidate) => candidate.method === "select");
    return request === undefined ? false : request;
  });
  const blockedSeen = await waitFor("discovery reporting the harness blocked", T.discovery, () => {
    const harness = findHarness(live.harnesses, b);
    return harness === undefined ? false : harness.blocked === true;
  });
  const blockedHarness = findHarness(live.harnesses, b);
  answerUi(b, dialog);
  const clearedSeen = await waitFor("discovery clearing blocked", T.discovery, () => {
    const harness = findHarness(live.harnesses, b);
    return harness === undefined ? false : harness.blocked === false;
  });
  // The `prompt` answer arrives once the handler settles, i.e. after the answer: the
  // disposition is the proof the fixture command ran through pi's own command path.
  const handled = await waitFor(
    `the rpc response to the fixture command on ${b.name}`,
    T.blocked,
    () => {
      const found = b.responses.find((response) => response.id === askId);
      return found === undefined ? false : found;
    },
  );
  const answered = b.answers[0];
  check(
    "8-fixture-select-reports-blocked-then-cleared",
    blockedSeen === true &&
      clearedSeen === true &&
      answered !== undefined &&
      handled.success === true &&
      handled.data?.disposition === "handled",
    `extension_ui_request select ${JSON.stringify(dialog.options)} answered ${JSON.stringify(answered)}; blocked ${JSON.stringify(blockedHarness?.blocked)} then cleared; rpc response ${JSON.stringify(handled)}`,
  );

  // --- kill one harness; discovery drops it and the other keeps streaming ---
  const framesOnA = legA.streamA.frames.length;
  const bPid = b.proc.pid;
  const killAt = Date.now();
  b.proc.kill("SIGKILL");
  const goneB = await waitFor(
    "the killed harness leaving discovery",
    T.kill,
    () => findHarness(live.harnesses, b) === undefined,
  );
  // Bounded by the kill: only a frame that arrives after it proves the survivor streams.
  const keptStreaming = await waitForFrame(
    legA.streamA,
    T.keepalive,
    "a keepalive on the surviving harness after the kill",
    (frame, at) => frame.type === "keepalive" && at > killAt,
  );
  check(
    "9-kill-drops-a-harness-while-the-other-keeps-streaming",
    goneB === true && legA.streamA.frames.length > framesOnA && streamB.done === true,
    `pid ${String(bPid)} killed; ${b.harnessId} gone from discovery; the surviving stream delivered a ${keptStreaming.frame.type} frame after the kill; the killed harness's own stream closed`,
  );

  // A third harness keeps a bridge alive for the legs that follow.
  const c = startChild("c", host, "run", []);
  const cHarness = await waitFor("the third harness registering", T.register, () => {
    const harness = findHarness(live.harnesses, c);
    return harness === undefined ? false : harness;
  });
  c.harnessId = cHarness.id;
  ok("10-third-harness-bridged", `id ${cHarness.id}`);

  // --- kill one harness; that harness's open stream closes ---
  const killedStream = legA.streamA;
  const aPid = a.proc.pid;
  a.proc.kill("SIGKILL");
  const streamClosed = await waitFor(
    "the killed harness's open stream to close",
    T.kill,
    () => killedStream.done === true,
  );
  const goneA = await waitFor(
    "the killed harness leaving discovery",
    T.kill,
    () => findHarness(live.harnesses, a) === undefined,
  );
  check(
    "10-killing-a-harness-closes-its-open-stream",
    streamClosed === true && goneA === true,
    `pid ${String(aPid)} killed; stream on ${killedStream.id} reported done; harness absent from discovery`,
  );

  // --- the hub pushes the per-harness client count to the bridge ---
  const zeroBefore = await waitFor("health reporting zero clients", T.clients, () => {
    const health = live.health;
    return health === null ? false : health.clients === 0;
  });
  const streamC = await openStream(host, c.harnessId, "c");
  const oneClient = await waitFor("health reporting one client", T.clients, () => {
    const health = live.health;
    return health === null ? false : health.clients === 1;
  });
  const bridgeSawOne = await waitFor("the bridge's footer reporting one client", T.clients, () =>
    lastStatus(c).includes("1 client connected"),
  );
  closeStream(streamC);
  const zeroAfter = await waitFor("health reporting zero clients again", T.clients, () => {
    const health = live.health;
    return health === null ? false : health.clients === 0;
  });
  const footerCleared = await waitFor("the footer dropping the client segment", T.clients, () => {
    const footer = lastStatus(c);
    return footer.includes("url:") && !footer.includes("client connected");
  });
  check(
    "11-clients-push-reaches-the-bridge-and-returns-to-zero",
    zeroBefore === true &&
      oneClient === true &&
      bridgeSawOne === true &&
      zeroAfter === true &&
      footerCleared === true,
    `hub clients 1 then 0; bridge footer ${JSON.stringify(lastStatus(c))}`,
  );

  // --- kill the api-hub; a bridge respawns it and re-registers ---
  const notifiedBefore = c.notifies.length;
  const listeningBefore = logLines("run").filter((line) =>
    line.startsWith("api-hub listening on "),
  ).length;
  const hubPid = hub.pid;
  hub.kill("SIGKILL");
  const reListened = await waitFor("a respawned api-hub logging that it listens", T.respawn, () => {
    const lines = logLines("run").filter((line) => line.startsWith("api-hub listening on "));
    return lines.length > listeningBefore ? lines : false;
  });
  const reRegistered = await waitFor(
    "the bridge re-registered on the respawned hub",
    T.respawn,
    () => {
      const harness = findHarness(live.harnesses, c);
      return harness === undefined ? false : harness;
    },
  );
  const errorToasts = c.notifies
    .slice(notifiedBefore)
    .filter((note) => note.notifyType === "error");
  check(
    "12-a-bridge-respawns-the-hub-and-re-registers-with-no-error-toast",
    reListened.length === listeningBefore + 1 &&
      reRegistered.id === c.harnessId &&
      errorToasts.length === 0,
    `hub pid ${String(hubPid)} killed; the log gained exactly one listening line; ${reRegistered.id} is published again; ${String(c.notifies.slice(notifiedBefore).length)} toasts from the surviving bridge, ${String(errorToasts.length)} of them errors`,
  );

  // --- stop every bridge; the hub exits on its grace window ---
  const cPid = c.proc.pid;
  c.proc.kill("SIGKILL");
  const bridgesGone = await waitFor(
    "every bridge to disconnect",
    T.kill,
    () => live.health === null || live.health.bridges === 0,
  );
  const bridgesGoneAt = Date.now();
  const hubExited = await waitForAsync("the hub to exit on its grace window", T.grace, () =>
    portStateOf(host),
  );
  const graceDelay = Date.now() - bridgesGoneAt;
  check(
    "13-grace-exit-at-zero-bridges",
    bridgesGone !== undefined &&
      hubExited === "free" &&
      graceDelay >= 0 &&
      graceDelay <= GRACE_MS + GRACE_SLACK_MS,
    `pid ${String(cPid)} killed; no bridges left; the scratch port is bindable again ${String(graceDelay)}ms after the last bridge went, inside the ${String(GRACE_MS)}ms grace window (+${String(GRACE_SLACK_MS)}ms slack)`,
  );

  // --- the port is occupied with no bridges alive; the reason reaches the log ---
  const holder = createServer();
  // The driver's own discovery poller keeps asking this port for the whole run, and
  // from leg 13 on nothing but this holder answers. `net.Server#close` reports only
  // after every accepted connection is closed, so a holder that quietly accepts the
  // poller can never be closed: every accepted socket is destroyed the moment it
  // lands, which keeps the port held while leaving the holder closable.
  holder.on("connection", (socket) => {
    socket.destroy();
  });
  const held = await new Promise((resolve) => {
    holder.once("error", (error) => resolve(String(error.code ?? "unknown")));
    holder.listen(PORT, host, () => resolve("holding"));
  });
  check(
    "14-port-occupied-by-an-foreign-listener",
    held === "holding",
    `port ${String(PORT)}: ${held}`,
  );
  const rival = startHub("occ", host);
  const rivalExit = await waitFor("the rival hub to exit", T.refusal, () => {
    const exits = rival.exits;
    return exits.length > 0 ? exits[0] : false;
  });
  const refusal = logLines("occ").find((line) => line.startsWith("api-hub failed — "));
  check(
    "14-port-occupation-reports-its-reason-from-the-log",
    rivalExit.code === 1 && refusal !== undefined && refusal.includes("EADDRINUSE"),
    `exit code ${String(rivalExit.code)}; log line ${JSON.stringify(refusal)}`,
  );
  // Every wait here is bounded, this one included: a holder that never answers its
  // close is a hang, and a hang is the failure this driver must never have.
  const released = await Promise.race([
    new Promise((resolve) => holder.close(() => resolve("released"))),
    sleep(8_000).then(() => "close-never-answered"),
  ]);
  if (released !== "released") failLoudly(`the port holder would not close (${released})`);

  // --- a wedged harness answers a forwarded request as 504 timeout ---
  startHub("final", host);
  const wedgedListening = await waitFor("the last hub logging that it listens", T.hubStart, () => {
    const line = logLines("final").find((candidate) =>
      candidate.startsWith("api-hub listening on "),
    );
    return line === undefined ? false : line;
  });
  ok("15-last-hub-started", wedgedListening);
  const d = startChild("d", host, "final", []);
  const dHarness = await waitFor("the fourth harness registering", T.register, () => {
    const harness = findHarness(live.harnesses, d);
    return harness === undefined ? false : harness;
  });
  d.harnessId = dHarness.id;
  ok("15-fourth-harness-bridged", `id ${dHarness.id}`);
  const liveHistory = await get(host, `/api/harness/${dHarness.id}/history`, T.http);
  check(
    "15-forwarded-request-answers-before-the-sigstop",
    liveHistory.status === 200 && Array.isArray(liveHistory.json?.turns),
    `GET history -> ${String(liveHistory.status)} ${JSON.stringify(liveHistory.json)}`,
  );
  const dPid = d.proc.pid;
  let stopped = false;
  try {
    process.kill(dPid, "SIGSTOP");
    stopped = true;
    const wedged = await get(host, `/api/harness/${dHarness.id}/history`, T.timeout504).catch(
      (error) => ({
        status: 0,
        json: null,
        text: String(error.code ?? error.message),
      }),
    );
    check(
      "15-a-suspended-harness-answers-504-timeout",
      wedged.status === 504 && wedged.json?.code === "timeout",
      `SIGSTOP on pid ${String(dPid)}; GET history -> ${String(wedged.status)} ${JSON.stringify(wedged.json)} ${wedged.text ?? ""}`,
    );
  } finally {
    if (stopped) process.kill(dPid, "SIGCONT");
  }
  const recovered = await get(host, `/api/harness/${dHarness.id}/history`, T.http).catch(
    (error) => ({
      status: 0,
      text: String(error.code ?? error.message),
    }),
  );
  check(
    "15-sigcont-brings-the-harness-back",
    recovered.status === 200,
    `SIGCONT on pid ${String(dPid)}; GET history -> ${String(recovered.status)}`,
  );

  // --- the Origin guard folds host case, with a NAME in play ---
  // Every other leg advertises an IPv4 and sends an Origin naming an IPv4, and an
  // IPv4 literal has no case, so the hub's hostname comparison is invisible to them.
  // This hub advertises a mixed-case name — the shape `os.hostname()` produces — and
  // its harness is published by a raw `register` line on its own scratch socket: no
  // `pi`, no bridge, so nothing here can hand a chat to a harness. Every body is
  // `{ message: 7 }`, which dies at the `message` guard, so a guard *pass* is
  // observable as that 400 and a guard failure as the origin 400.
  check(
    "16-origin-scratch-port-is-not-the-default",
    ORIGIN_PORT !== DEFAULT_PORT && ORIGIN_PORT !== PORT,
    `origin port ${String(ORIGIN_PORT)}, run port ${String(PORT)}, plan port ${String(DEFAULT_PORT)}`,
  );
  const originPortState = await portStateOf(host, ORIGIN_PORT);
  check(
    "16-origin-scratch-port-free",
    originPortState === "free",
    `port ${String(ORIGIN_PORT)}: ${originPortState}`,
  );
  startHub("origin", host, { advertiseHost: MIXED_CASE_HOST, port: ORIGIN_PORT });
  const originListening = await waitFor(
    "the mixed-case hub logging that it listens",
    T.hubStart,
    () =>
      logLines("origin").find((candidate) => candidate.startsWith("api-hub listening on ")) ??
      false,
  );
  check(
    "16-origin-hub-advertises-a-mixed-case-name",
    String(originListening).includes(` as ${MIXED_CASE_HOST}`),
    `log line ${JSON.stringify(originListening)}`,
  );
  const scratchHarness = {
    id: "c9fak0",
    pid: process.pid,
    cwd: SCRATCH,
    harness: {
      id: "c9fak0",
      cwd: SCRATCH,
      model: { provider: PROVIDER_LABEL, id: PROVIDER_MODEL },
      thinking: "medium",
      idle: true,
      pending: false,
      blocked: false,
    },
  };
  const fakeBridge = await registerScratchHarness("origin", scratchHarness);
  const originChat = async (origin) => {
    const headers = { "Content-Type": "application/json" };
    if (origin !== undefined) headers.Origin = origin;
    const res = await fetch(`http://${host}:${String(ORIGIN_PORT)}/api/harness/c9fak0/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ message: 7 }),
      signal: AbortSignal.timeout(T.http),
    });
    const payload = await res.text();
    let json = null;
    try {
      json = JSON.parse(payload);
    } catch {
      json = null;
    }
    return `${String(res.status)} ${String(json?.code)} ${String(json?.error)}`;
  };
  const GUARD_PASS = "400 invalid_command message must be a string";
  const GUARD_REFUSAL = "400 invalid_command origin is not an api-hub origin";
  const ownSpellings = [
    `http://${MIXED_CASE_HOST}:${String(ORIGIN_PORT)}`,
    `http://${MIXED_CASE_HOST.toLowerCase()}:${String(ORIGIN_PORT)}`,
    `http://${MIXED_CASE_HOST.toUpperCase()}:${String(ORIGIN_PORT)}`,
  ];
  const ownVerdicts = await Promise.all(ownSpellings.map(async (origin) => originChat(origin)));
  check(
    "16-own-name-origin-passes-the-guard-in-every-case",
    ownVerdicts.every((verdict) => verdict === GUARD_PASS),
    `advertiseHost ${MIXED_CASE_HOST}; Origins ${JSON.stringify(ownSpellings)} -> ${JSON.stringify(ownVerdicts)}; every body died at the message guard, so nothing forwarded`,
  );
  const bindVerdict = await originChat(`http://${host}:${String(ORIGIN_PORT)}`);
  check(
    "16-bind-address-origin-still-passes-the-guard",
    bindVerdict === GUARD_PASS,
    `Origin http://${host}:${String(ORIGIN_PORT)} -> ${bindVerdict}`,
  );
  const absentVerdict = await originChat(undefined);
  check(
    "16-absent-origin-still-passes-the-guard",
    absentVerdict === GUARD_PASS,
    `no Origin header -> ${absentVerdict}`,
  );
  const foreignVerdict = await originChat(`http://Elsewhere.Local:${String(ORIGIN_PORT)}`);
  check(
    "16-foreign-origin-is-rejected",
    foreignVerdict === GUARD_REFUSAL,
    `Origin http://Elsewhere.Local:${String(ORIGIN_PORT)} -> ${foreignVerdict}`,
  );
  // The leg's harness socket goes last: while it is open the hub has a bridge, so no
  // grace exit is armed by it, and the driver kills the hub itself in cleanup.
  fakeBridge.destroy();

  // --- the protocol gate ---
  // The hub accepts `"2"` and nothing else. The refusal is proved on its own
  // scratch hub: refused register logged, socket gone, harness absent from discovery,
  // while a `"2"` bridge on the very same hub is published.
  await waitForAsync("the protocol scratch port to be free", T.refusal, () =>
    portStateOf(host, PROTO_PORT),
  );
  startHub("proto", host, { port: PROTO_PORT });
  const protoListening = await waitFor(
    "the protocol hub logging that it listens",
    T.hubStart,
    () =>
      logLines("proto").find((candidate) => candidate.startsWith("api-hub listening on ")) ?? false,
  );
  const protoHarness = (id) => ({
    id,
    pid: process.pid,
    cwd: SCRATCH,
    harness: {
      id,
      cwd: SCRATCH,
      model: { provider: PROVIDER_LABEL, id: PROVIDER_MODEL },
      thinking: "medium",
      idle: true,
      pending: false,
      blocked: false,
    },
  });
  const goodBridge = await registerScratchHarness("proto", protoHarness("c11ok00"), PROTOCOL_TAG);
  const published = await waitForProbe(
    "the protocol-2 harness to be published on the protocol hub",
    T.register,
    async () => {
      const list = await getOnPort(host, PROTO_PORT, "/api/harnesses", T.http).catch(() => null);
      return (list?.json?.harnesses ?? []).some((harness) => harness.id === "c11ok00");
    },
  );
  const refusedBridge = await registerScratchHarness("proto", protoHarness("c11bad0"), "1");
  let refusedClosed = false;
  refusedBridge.on("close", () => {
    refusedClosed = true;
  });
  const socketGone = await waitForProbe("the refused bridge's socket to close", T.refusal, () =>
    Promise.resolve(refusedClosed === true),
  );
  const refusalLine = logLines("proto").find(
    (line) => line.includes("protocol mismatch") && line.includes("c11bad0"),
  );
  const protoList = await getOnPort(host, PROTO_PORT, "/api/harnesses", T.http);
  const protoIds = (protoList.json?.harnesses ?? []).map((harness) => harness.id);
  check(
    "17-protocol-1-register-is-refused-and-protocol-2-registers",
    published === true &&
      socketGone === true &&
      refusedClosed === true &&
      refusalLine !== undefined &&
      refusalLine.includes("reported 1") &&
      refusalLine.includes(`hub protocol is ${PROTOCOL_TAG}`) &&
      protoIds.includes("c11ok00") &&
      !protoIds.includes("c11bad0"),
    `hub on port ${String(PROTO_PORT)} (${JSON.stringify(protoListening)}); protocol "${PROTOCOL_TAG}" bridge c11ok00 published; protocol "1" bridge c11bad0 refused — log ${JSON.stringify(refusalLine)}, socket closed ${String(refusedClosed)}; discovery ids ${JSON.stringify(protoIds)}`,
  );
  goodBridge.destroy();
};

/** A capped tail of a long list, with the whole count: a failure report stays readable. */
const tail = (list, n = 40) =>
  `${String(list.length)} [${JSON.stringify(list.slice(-n))}${list.length > n ? ", tail only" : ""}]`;

/**
 * What a failed run reported: every hub log tail and, for every bridged child,
 * its desk toasts, its stderr tail, its last footer and its RPC line census. A
 * failure that prints nothing is a failure nobody can read.
 */
const dumpDiagnostics = () => {
  for (const { base, label } of report.hubs) {
    log(`diag hub ${label}: ${tail(logLines(base), 6)}`);
  }
  for (const child of report.children) {
    log(
      `diag pi/${child.name}: harness ${String(child.harnessId)} rpc lines ${tail(child.lines)} pi events ${tail(child.events.map((event) => event.type))}`,
    );
    log(
      `diag pi/${child.name}: footer ${JSON.stringify(lastStatus(child))} ui requests ${tail(
        child.uiRequests.map((request) => request.method),
        8,
      )} toasts ${tail(
        child.notifies.map((note) => `[${String(note.notifyType)}] ${note.message}`),
        8,
      )}`,
    );
    log(
      `diag pi/${child.name}: stderr ${tail(
        child.errors.map((text) => text.slice(0, 200)),
        4,
      )}`,
    );
  }
};

/**
 * The gate. `run` asserts, `main` tears down: every process this script started is
 * killed on every exit path, including a thrown assertion, and the scratch tree is
 * emptied when the run passed. Nothing this run created survives it.
 * Both outcomes end this process by name — `exit 1` on a failure, `exit 0` on the
 * PASS line — so the driver never sits on an open handle waiting to be killed.
 */
const main = async () => {
  const startedAt = Date.now();
  runStartedAt = startedAt;
  // The log opens fresh: `.e2e-latest.log` always holds the newest run, and it holds
  // it before the scratch tree is created, so a failure in `makeTree()` is readable.
  writeFileSync(
    LOG_PATH,
    `pi-to-go e2e run started ${new Date(startedAt).toISOString()}
`,
  );
  // The run records the provider it was given, so a log names its own inputs and
  // this file never has to.
  log(`provider: label ${PROVIDER_LABEL}, base ${PROVIDER_BASE_URL}, model ${PROVIDER_MODEL}`);
  let failure = null;
  try {
    await run();
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  }
  poller.stop = true;
  if (failure !== null) dumpDiagnostics();
  killStarted();
  // Long enough for any respawn a bridge already armed to appear and bind, so the
  // sweep meets it while the scratch tree — the sweep's only evidence of ownership —
  // is still on disk.
  await sleep(2_500);
  await sweepStaleHubs();
  await sleep(500);
  const survivors = started.filter(
    ({ proc }) => proc.exitCode === null && proc.exitSignal === null,
  );
  const alive = survivors.filter(({ proc }) => {
    try {
      process.kill(proc.pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  log(`cleanup: ${String(started.length)} processes started, ${String(alive.length)} still alive`);
  for (const { proc, label } of survivors) {
    log(
      `cleanup: ${label} pid ${String(proc.pid)} state ${JSON.stringify([proc.exitCode, proc.exitSignal])}`,
    );
  }
  if (failure !== null) {
    err(`run failed after ${String(passed)} assertions: ${failure.message}`);
    err(`scratch tree kept for inspection: ${SCRATCH}`);
    err(`run log: ${LOG_PATH}`);
    // Fail fast and self-owned: cleanup ran and the log is flushed, so this process
    // leaves on its own. `exitCode` alone is not an exit — a child's stdio pipe, an
    // open SSE body or a registered signal handler keeps the event loop alive, and
    // the run then hangs until an external `timeout` kills it.
    process.exit(1);
  }
  // The one path this run is allowed to delete: the scratch tree inside the
  // extension's runtime directory, and nothing else.
  if (!SCRATCH.endsWith(join("runtime", "e2e")))
    failLoudly(`refusing to remove ${SCRATCH}: not the scratch tree`);
  rmSync(SCRATCH, { recursive: true, force: true });
  log(`cleanup: scratch tree emptied (${SCRATCH} present: ${String(existsSync(SCRATCH))})`);
  // Last look: a hub spawned by a bridge is detached, so it can appear after the first
  // sweep. The tree is gone now, so ownership is no longer provable by cwd — this pass
  // reports what it finds and kills only what it can still prove belongs to this run.
  await sleep(1_000);
  await sweepStaleHubs();
  const seconds = ((Date.now() - startedAt) / 1_000).toFixed(1);
  log(`PASS ${String(passed)} assertions in ${seconds} seconds`);
  // Same reason as the failure path: a PASS that leaves the process alive is a hung run.
  process.exit(0);
};

main().catch((error) => {
  err(`run aborted: ${String(error && error.stack ? error.stack : error)}`);
  err(`run log: ${LOG_PATH}`);
  process.exit(1);
});

// A `timeout` kill is an exit path too : a SIGTERM landing mid-run tears the
// tree down here, so a run that ran out of wall clock never leaves a child alive.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    err(`run aborted by ${signal} after ${String(passed)} assertions`);
    poller.stop = true;
    dumpDiagnostics();
    killStarted();
    void sweepStaleHubs().then(() => {
      process.exitCode = 2;
      process.exit(2);
    });
  });
}
