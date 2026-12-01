/**
 * entry.ts — production entrypoint spawned by pi via mcp.json.
 *
 * Not imported by tests (V8 coverage only measures loaded files), so the real
 * filesystem and network wiring lives here.
 */

import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Harness } from "@earendil-works/pi-durable";
import { homedir } from "node:os";
import { openHarness } from "./harness.ts";
import { buildProductionHarness, defaultFs, productionDeps, run, type MainDeps } from "./main.ts";

const homeDir = homedir();
const base = productionDeps(homeDir, defaultFs, fetch);
const deps: MainDeps = {
  ...base,
  buildHarness: (web, dbPath) =>
    buildProductionHarness(web, dbPath, {
      openStorage: (path) => openNodeSqliteStorage(path),
      opener: (storage, options, context) => Harness.open(storage, options as never, context),
      openHarnessFn: (d) => openHarness(d),
    }),
};

run(deps).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
