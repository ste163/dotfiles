/**
 * main.ts — the researcher process: MCP stdio server + pi-durable harness.
 *
 * Pi spawns this process per session via mcp.json (entry: entry.ts). On start
 * it opens the SQLite harness and resumes any unfinished work; pi closing
 * sends SIGTERM / closes stdin, which closes the harness gracefully. Research
 * pauses with the process and resumes from checkpoints next session.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Storage } from "@earendil-works/pi-durable";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  durableDirPath,
  pidFilePath,
  researchDbPath,
  type HarnessOpener,
  type OpenHarnessDeps,
} from "./harness.ts";
import { registerResearchTools } from "./mcp-tools.ts";
import { setResearchLogger } from "./research.ts";
import { createOllamaHttp, createWebApi, type FetchLike, type WebApi } from "./web.ts";

export interface LockDeps {
  read(): string | null;
  write(pid: string): void;
  remove(): void;
  isAlive(pid: number): boolean;
}

export interface MkdirDeps {
  mkdir(path: string): void;
}

export interface ProductionHarnessDeps {
  openStorage(dbPath: string): Promise<Storage>;
  /** Passed through to openHarness; production wires Harness.open (see entry.ts). */
  opener: HarnessOpener;
  openHarnessFn(deps: OpenHarnessDeps): Promise<Harness>;
}

export type MainDepsBase = {
  lock: LockDeps;
  dirs: MkdirDeps;
  homeDir: string;
  fetchFn: FetchLike;
  web?: WebApi;
  buildServer?: () => McpServer;
  transport?: StdioServerTransport;
};

export type MainDeps = MainDepsBase & {
  buildHarness: (web: WebApi, dbPath: string) => Promise<Harness>;
};

export function acquireLock(deps: LockDeps, pid: number): "acquired" | "held" {
  const existing = deps.read();
  if (existing !== null && deps.isAlive(Number(existing))) {
    return "held";
  }
  deps.write(String(pid));
  return "acquired";
}

/**
 * The production MCP server. Declares the logging capability so
 * sendLoggingMessage notifications reach pi and land in mcp.log even when
 * the client does not negotiate logging itself.
 */
export function createResearchServer(): McpServer {
  return new McpServer({ name: "researcher", version: "0.1.0" }, { capabilities: { logging: {} } });
}

export function releaseLock(deps: LockDeps): void {
  deps.remove();
}

/** Opens the production harness: SQLite storage + steambox models + registry. */
export async function buildProductionHarness(
  web: WebApi,
  dbPath: string,
  deps: ProductionHarnessDeps,
): Promise<Harness> {
  const storage = await deps.openStorage(dbPath);
  return deps.openHarnessFn({ storage, web, opener: deps.opener });
}

export async function run(deps: MainDeps): Promise<void> {
  deps.dirs.mkdir(durableDirPath(deps.homeDir));

  const lock = acquireLock(deps.lock, process.pid);
  if (lock === "held") {
    throw new Error(
      "Another researcher process holds the lock; refusing to open the same storage twice.",
    );
  }

  const web = deps.web ?? createWebApi(createOllamaHttp(deps.fetchFn));
  const harness = await deps.buildHarness(web, researchDbPath(deps.homeDir));
  // No auto-resume: a job interrupted by process death stays frozen at its
  // checkpoint until pi's LLM explicitly calls research_resume. Nothing
  // touches the model on boot.

  const server = deps.buildServer?.() ?? createResearchServer();
  registerResearchTools(server, { harness, homeDir: deps.homeDir });

  // Stream phase/tool metrics to pi's MCP log channel (mcp.log) in real time.
  setResearchLogger((message: string) => {
    void server.sendLoggingMessage({ level: "info", logger: "research", data: message });
  });

  const transport = deps.transport ?? new StdioServerTransport();
  await server.connect(transport);

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    setResearchLogger(undefined);
    await server.close();
    await harness.close(BACKGROUND_CONTEXT);
    releaseLock(deps.lock);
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

export function productionDeps(homeDir: string, fs: MainFs, fetchFn: FetchLike): MainDepsBase {
  return {
    homeDir,
    fetchFn,
    lock: {
      read: () => {
        const path = pidFilePath(homeDir);
        return fs.existsSync(path) ? fs.readFileSync(path, "utf8").trim() : null;
      },
      write: (pid: string) => fs.writeFileSync(pidFilePath(homeDir), pid),
      remove: () => {
        const path = pidFilePath(homeDir);
        if (fs.existsSync(path)) fs.unlinkSync(path);
      },
      isAlive: (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      },
    },
    dirs: {
      mkdir: (path: string) => fs.mkdirSync(path, { recursive: true }),
    },
  };
}

export { durableDirPath, pidFilePath, researchDbPath };
