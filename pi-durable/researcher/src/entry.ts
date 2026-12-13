/**
 * entry.ts — production entrypoint spawned by pi via mcp.json.
 *
 * Not imported by tests (V8 coverage only measures loaded files), so the real
 * filesystem and network wiring lives here.
 *
 * The config file is loaded before anything else: a missing or incomplete
 * config stops the process here, with a message naming the key and the file,
 * instead of surfacing later as a model error. The shell environment is never
 * consulted — .env next to package.json is the only source.
 */

import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Harness } from "@earendil-works/pi-durable";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { configPath, loadConfig, type ResearcherConfig } from "./config.ts";
import { openHarness } from "./harness.ts";
import { buildProductionHarness, defaultFs, productionDeps, run, type MainDeps } from "./main.ts";

function loadOrExit(): ResearcherConfig {
  const projectRoot = fileURLToPath(new URL("..", import.meta.url));
  try {
    return loadConfig(configPath(projectRoot));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`researcher: ${reason}`);
    console.error("researcher: copy .env.example to .env and fill in every key.");
    process.exit(1);
  }
}

const config = loadOrExit();
const homeDir = homedir();
const base = productionDeps(homeDir, defaultFs, fetch, config);
const deps: MainDeps = {
  ...base,
  buildHarness: (web, dbPath) =>
    buildProductionHarness(web, dbPath, {
      config,
      openStorage: (path) => openNodeSqliteStorage(path),
      opener: (storage, options, context) => Harness.open(storage, options as never, context),
      openHarnessFn: (d) => openHarness(d),
    }),
};

run(deps).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
