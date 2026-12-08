/**
 * The api-hub's static handler: `GET /` and `GET /web/*` (pi-to-go.md §3 Static
 * serving, §5, §7).
 *
 * `/` serves `web/index.html` with `no-store`; `/web/*` serves files under
 * `WEB_ROOT` behind the path guard — `decodeURIComponent`, reject `%00`,
 * `path.resolve(WEB_ROOT, rel)`, and an assert that the result is `WEB_ROOT` or
 * starts with `WEB_ROOT + path.sep`. A request that resolves outside the root, a
 * missing path and a directory are all plain-text 404s: there is no directory
 * listing anywhere in this handler.
 *
 * `WEB_ROOT` is fixed next to the extension and is not configurable (§3): it is
 * derived from `config.ts`'s hub entry path plus `node:path` — `api-hub/index.ts`
 * sits in `api-hub/`, so its parent's `web/` is the served root. `node:url` is
 * not used here; the entry path is already a filesystem path.
 *
 * File reads and stats arrive as the injected `readFile`/`statFile` seams, so
 * the guard is testable with no filesystem (§11). No pi import, no `enum`, every
 * relative import carries `.ts` (§8 rules 1, 7, 8).
 */

import { dirname, extname, join, resolve, sep } from "node:path";
import { hubEntryPath } from "../config.ts";
import type { HubResponse, ReadFile, StatFile } from "./deps.ts";

/** The served root: `<extension>/web`, fixed and not configurable (§3). */
export const WEB_ROOT: string = join(dirname(hubEntryPath()), "..", "web");

/** Extension -> Content-Type. Unknown extensions are octet-stream (§3). */
export const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/** The one cache rule `/` carries: a page that must never be stale (§3). */
export const NO_STORE = "no-store";

/** Prefix every served file lives behind; `/webfoo/x.js` is not under it. */
export const WEB_PREFIX = "/web/";

/** The page `/` serves. */
export const INDEX_FILE = "index.html";

const OCTET_STREAM = "application/octet-stream";
const TEXT_PLAIN = "text/plain; charset=utf-8";
const NOT_FOUND_BODY = "not found\n";

/** Everything the handler reads. The root is injectable so a spec names a fake. */
export interface StaticHandlerOptions {
  webRoot: string;
  readFile: ReadFile;
  statFile: StatFile;
}

/** One static route. `path` is the raw, still-encoded request path. */
export interface StaticHandler {
  handle(res: HubResponse, path: string): Promise<void>;
}

function notFound(res: HubResponse): void {
  res.writeHead(404, { "Content-Type": TEXT_PLAIN });
  res.end(NOT_FOUND_BODY);
}

/** Reject a NUL byte before it reaches the filesystem: `%00` in any case. */
function hasPercent00(raw: string): boolean {
  return raw.toLowerCase().includes("%00");
}

/** Content-Type for a path: the MIME map, with octet-stream for the rest. */
function contentType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? OCTET_STREAM;
}

/**
 * `GET /` serves `index.html` with `no-store`; `GET /web/<f>` serves `web/<f>`
 * with the prefix guard applied. Anything else is 404 text, and a directory is
 * 404 text too — no listing, ever.
 */
export function createStaticHandler(options: StaticHandlerOptions): StaticHandler {
  const { webRoot, readFile, statFile } = options;

  const serve = async (res: HubResponse, target: string, cacheControl?: string): Promise<void> => {
    const stat = await statFile(target);
    if (stat === null || !stat.isFile) {
      // A missing path and a directory answer identically: 404, no listing.
      notFound(res);
      return;
    }
    const data = await readFile(target);
    const headers: Record<string, string> = {
      "Content-Type": contentType(target),
      "Content-Length": String(data.length),
    };
    if (cacheControl !== undefined) headers["Cache-Control"] = cacheControl;
    res.writeHead(200, headers);
    // Raw bytes out: a `.png` through a string round trip would not survive.
    res.end(data);
  };

  const handle = async (res: HubResponse, path: string): Promise<void> => {
    if (path === "/") {
      await serve(res, join(webRoot, INDEX_FILE), NO_STORE);
      return;
    }
    if (!path.startsWith(WEB_PREFIX)) {
      // Prefix guard: the only static routes are `/` and `/web/*`.
      notFound(res);
      return;
    }
    const raw = path.slice(WEB_PREFIX.length);
    if (raw === "" || hasPercent00(raw)) {
      // `/web/` names no file, and a `%00` never names one either.
      notFound(res);
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(raw);
    } catch {
      // An undecodable sequence names no file a browser could have asked for.
      notFound(res);
      return;
    }
    if (rel.includes("\u0000")) {
      notFound(res);
      return;
    }
    const target = resolve(webRoot, rel);
    if (target !== webRoot && !target.startsWith(webRoot + sep)) {
      // Traversal guard: the resolved path must stay inside WEB_ROOT (§3).
      notFound(res);
      return;
    }
    if (target === webRoot) {
      notFound(res);
      return;
    }
    await serve(res, target);
  };

  return { handle };
}
