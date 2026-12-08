/**
 * api-hub entry (pi-to-go.md §9): the plan's one-line body calling the exported
 * `start(deps)`. No logic lives here, so nothing important is unreachable from a
 * spec — `start`, the registry, the router and the static handler are each driven
 * directly, and every filesystem- and socket-shaped step is a seam in
 * `api-hub/deps.ts`.
 *
 * pi's extension discovery goes one level deep, so this file is never
 * auto-loaded (§9): a bridge spawns it as `node api-hub/index.ts`, under plain
 * Node with type stripping, which is why every relative import here carries an
 * explicit `.ts` extension (§8 rule 8). The hub imports no pi module and no
 * bridge module — `wire.ts` and `config.ts` only (§8 rule 1, §9 shared-code rule).
 */

import { defaultHubDeps } from "./deps.ts";
import { start } from "./router.ts";

void start(defaultHubDeps());
