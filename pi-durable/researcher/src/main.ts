/**
 * main.ts — the researcher process: MCP stdio server + pi-durable harness.
 *
 * Pi spawns this process per session via mcp.json (entry: entry.ts), so many
 * sessions run researchers at once and every one of them connects. One research
 * job runs at a time on the box's single model: the slot is the JobsDoc lease
 * the queue driver claims (see queue.ts), not a lock on this process.
 *
 * The driver pumps the queue on connect, then on a timer, so the FIFO drains
 * while any researcher is alive. Pi closing sends SIGTERM / closes stdin, which
 * closes the harness gracefully; queued and running jobs resume from their
 * checkpoints in the next session that asks.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { workerModelRef, type ResearcherConfig } from "./config.ts";
import {
  durableDirPath,
  pidFilePath,
  researchDbPath,
  type HarnessOpener,
  type OpenHarnessDeps,
} from "./harness.ts";
import { registerResearchTools } from "./mcp-tools.ts";
import { pumpQueue } from "./queue.ts";
import { setResearchLogger } from "./research.ts";
import { createOllamaHttp, createWebApi, type FetchLike, type WebApi } from "./web.ts";

/** The process identity the worker-slot lease is written under, and liveness. */
export interface ProcProbe {
  pid: number;
  isAlive(pid: number): boolean;
}

/** Start a repeating timer; returns the function that stops it. */
export type Schedule = (fn: () => void, ms: number) => () => void;

export interface MkdirDeps {
  mkdir(path: string): void;
}

export interface ProductionHarnessDeps {
  config: ResearcherConfig;
  openStorage(dbPath: string): Promise<Storage>;
  /** Passed through to openHarness; production wires Harness.open (see entry.ts). */
  opener: HarnessOpener;
  openHarnessFn(deps: OpenHarnessDeps): Promise<Harness>;
}

export type MainDepsBase = {
  proc: ProcProbe;
  dirs: MkdirDeps;
  homeDir: string;
  config: ResearcherConfig;
  fetchFn: FetchLike;
  web?: WebApi;
  buildServer?: () => McpServer;
  transport?: StdioServerTransport;
  /** Injectable timer; tests drive the queue without real timers. */
  schedule?: Schedule;
};

export type MainDeps = MainDepsBase & {
  buildHarness: (web: WebApi, dbPath: string) => Promise<Harness>;
};

/**
 * The production MCP server. Declares the logging capability so
 * sendLoggingMessage notifications reach pi and land in mcp.log even when
 * the client does not negotiate logging itself.
 */
export function createResearchServer(): McpServer {
  return new McpServer({ name: "researcher", version: "0.1.0" }, { capabilities: { logging: {} } });
}

/** Opens the production harness: SQLite storage + steambox models + registry. */
export async function buildProductionHarness(
  web: WebApi,
  dbPath: string,
  deps: ProductionHarnessDeps,
): Promise<Harness> {
  const storage = await deps.openStorage(dbPath);
  return deps.openHarnessFn({ storage, web, config: deps.config, opener: deps.opener });
}

/** setInterval, unref'd so the queue driver never keeps the process alive. */
export const defaultSchedule: Schedule = (fn, ms) => {
  const handle = setInterval(fn, ms);
  handle.unref();
  return () => clearInterval(handle);
};

export async function run(deps: MainDeps): Promise<void> {
  deps.dirs.mkdir(durableDirPath(deps.homeDir));

  const web = deps.web ??
    createWebApi(createOllamaHttp(deps.fetchFn), {
      baseUrl: deps.config.ollamaBaseUrl,
      maxResults: deps.config.maxResults,
    });
  const harness = await deps.buildHarness(web, researchDbPath(deps.homeDir));
  const model = workerModelRef(deps.config);
  // No auto-resume of frozen jobs: a job interrupted by process death stays at
  // its checkpoint until pi's LLM calls research_resume. The queue driver only
  // ever arms the head of the FIFO.
  const pumpDeps = {
    harness,
    selfPid: deps.proc.pid,
    probe: { now: () => Date.now(), isAlive: deps.proc.isAlive },
    model,
  };
  const pump = async (): Promise<void> => {
    await pumpQueue(pumpDeps);
  };

  const server = deps.buildServer?.() ?? createResearchServer();
  registerResearchTools(server, {
    harness,
    homeDir: deps.homeDir,
    model,
    selfPid: deps.proc.pid,
    isAlive: deps.proc.isAlive,
  });

  // Stream phase/tool metrics to pi's MCP log channel (mcp.log) in real time.
  setResearchLogger((message: string) => {
    void server.sendLoggingMessage({ level: "info", logger: "research", data: message });
  });

  const transport = deps.transport ?? new StdioServerTransport();
  await server.connect(transport);

  // Open the slot for this session's queue work right away, then keep the FIFO
  // draining on a timer for as long as this process lives.
  await pump();
  const stop = (deps.schedule ?? defaultSchedule)(pump, deps.config.pumpMs);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    setResearchLogger(undefined);
    stop();
    await server.close();
    await harness.close(BACKGROUND_CONTEXT);
    process.exit(0);
  };

  process.stdin.on("close", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

// ---------------------------------------------------------------------------
// Real filesystem wiring, parameterized so tests cover it with fakes.

export interface MainFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, content: string): void;
  unlinkSync(path: string): void;
  mkdirSync(path: string, options: { recursive: boolean }): void;
}

export const defaultFs: MainFs = {
  existsSync: (path: string) => existsSync(path),
  readFileSync: (path: string, encoding: "utf8") => readFileSync(path, encoding),
  writeFileSync: (path: string, content: string) => writeFileSync(path, content),
  unlinkSync: (path: string) => unlinkSync(path),
  mkdirSync: (path: string, options: { recursive: boolean }) => mkdirSync(path, options),
};

/** Process liveness through signal 0: exists, and we may signal it. */
export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function productionDeps(
  homeDir: string,
  fs: MainFs,
  fetchFn: FetchLike,
  config: ResearcherConfig,
): MainDepsBase {
  return {
    homeDir,
    config,
    fetchFn,
    proc: { pid: process.pid, isAlive: pidIsAlive },
    dirs: {
      mkdir: (path: string) => fs.mkdirSync(path, { recursive: true }),
    },
  };
}

export { durableDirPath, pidFilePath, researchDbPath };
