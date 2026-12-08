/**
 * The static handler: the MIME map, the prefix guard, the traversal guard, the
 * `%00` refusal, and the `no-store` on `/` (pi-to-go.md §3 Static serving, §5).
 *
 * File reads and stats are injected seams over an in-memory map: no filesystem
 * exists, so no listing can be produced and no path can escape (§11).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { basename, dirname, join, sep } from "node:path";
import {
  INDEX_FILE,
  MIME_TYPES,
  NO_STORE,
  WEB_PREFIX,
  WEB_ROOT,
  createStaticHandler,
} from "./static.ts";
import type { HubResponse, ReadFile, StatFile } from "./deps.ts";

const WEB_ROOT_FAKE = "/fake/web";

interface Entry {
  text?: string;
  directory?: boolean;
}

const FILES: Record<string, Entry> = {
  [join(WEB_ROOT_FAKE, "index.html")]: { text: "<html><body>pi-to-go</body></html>" },
  [join(WEB_ROOT_FAKE, "app.js")]: { text: "console.log(1);\n" },
  [join(WEB_ROOT_FAKE, "module.mjs")]: { text: "export const a = 1;\n" },
  [join(WEB_ROOT_FAKE, "page.css")]: { text: "body{margin:0}\n" },
  [join(WEB_ROOT_FAKE, "data.json")]: { text: "{}\n" },
  [join(WEB_ROOT_FAKE, "icon.svg")]: { text: "<svg/>" },
  [join(WEB_ROOT_FAKE, "logo.png")]: { text: "png-bytes" },
  [join(WEB_ROOT_FAKE, "favicon.ico")]: { text: "ico-bytes" },
  [join(WEB_ROOT_FAKE, "font.woff2")]: { text: "woff2-bytes" },
  [join(WEB_ROOT_FAKE, "app.js.map")]: { text: '{"version":3}' },
  [join(WEB_ROOT_FAKE, "notes.dat")]: { text: "opaque" },
  [join(WEB_ROOT_FAKE, "sub")]: { directory: true },
  [join(WEB_ROOT_FAKE, "sub", "page.js")]: { text: "const page = 1;\n" },
};

interface FileSystemCalls {
  read: string[];
  stat: string[];
}

function fileSystem(calls: FileSystemCalls): { readFile: ReadFile; statFile: StatFile } {
  const encoder = new TextEncoder();
  const statFile: StatFile = async (path) => {
    calls.stat.push(path);
    const entry = FILES[path];
    if (entry === undefined) return null;
    if (entry.directory === true) return { size: 0, isFile: false };
    return { size: (entry.text ?? "").length, isFile: true };
  };
  const readFile: ReadFile = async (path) => {
    calls.read.push(path);
    const entry = FILES[path];
    if (entry === undefined) throw new Error(`ENOENT: ${path}`);
    if (entry.directory === true) throw new Error(`EISDIR: ${path}`);
    return encoder.encode(entry.text ?? "");
  };
  return { readFile, statFile };
}

interface TestResponse extends HubResponse {
  status: number | null;
  headers: Record<string, string> | null;
  body: string | null;
  events: string[];
}

function testResponse(): TestResponse {
  const res: TestResponse = {
    status: null,
    headers: null,
    body: null,
    events: [],
    writeHead: (status, headers) => {
      res.status = status;
      res.headers = headers;
      res.events.push("writeHead");
    },
    flushHeaders: () => {
      res.events.push("flushHeaders");
    },
    write: (chunk) => {
      res.events.push("write");
      res.body = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      return true;
    },
    end: (chunk) => {
      res.events.push("end");
      if (chunk !== undefined) {
        res.body = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      }
    },
    onEnd: () => {},
    // The seam-shape binding the SSE writer uses (§5); the static handler never streams.
    onDrain: () => {},
  };
  return res;
}

function handler(calls: FileSystemCalls): ReturnType<typeof createStaticHandler> {
  const { readFile, statFile } = fileSystem(calls);
  return createStaticHandler({ webRoot: WEB_ROOT_FAKE, readFile, statFile });
}

async function serve(path: string): Promise<{ res: TestResponse; calls: FileSystemCalls }> {
  const calls: FileSystemCalls = { read: [], stat: [] };
  const res = testResponse();
  await handler(calls).handle(res, path);
  return { res, calls };
}

test("GET / serves index.html with no-store and its exact bytes", async () => {
  const { res, calls } = await serve("/");
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(FILES[join(WEB_ROOT_FAKE, INDEX_FILE)]?.text?.length ?? 0),
    "Cache-Control": NO_STORE,
  });
  assert.equal(res.body, FILES[join(WEB_ROOT_FAKE, INDEX_FILE)]?.text);
  assert.deepEqual(calls.read, [join(WEB_ROOT_FAKE, INDEX_FILE)]);
});

test("GET / with no index.html is a 404, not an empty page", async () => {
  const calls: FileSystemCalls = { read: [], stat: [] };
  const res = testResponse();
  const { readFile, statFile } = fileSystem(calls);
  const missing = createStaticHandler({ webRoot: join(WEB_ROOT_FAKE, ".."), readFile, statFile });
  await missing.handle(res, "/");
  assert.equal(res.status, 404);
  assert.equal(res.body, "not found\n");
  assert.deepEqual(res.headers, { "Content-Type": "text/plain; charset=utf-8" });
  assert.deepEqual(calls.read, []);
});

test("the MIME map covers the §3 extensions and nothing else", () => {
  assert.deepEqual(Object.keys(MIME_TYPES).toSorted(), [
    ".css",
    ".html",
    ".ico",
    ".js",
    ".json",
    ".map",
    ".mjs",
    ".png",
    ".svg",
    ".woff2",
  ]);
  assert.deepEqual(
    [".js", ".mjs"].map((ext) => MIME_TYPES[ext]),
    ["text/javascript; charset=utf-8", "text/javascript; charset=utf-8"],
  );
});

test("every mapped extension is served with its mapped Content-Type", async () => {
  const names = [
    "app.js",
    "module.mjs",
    "page.css",
    "data.json",
    "icon.svg",
    "logo.png",
    "favicon.ico",
    "font.woff2",
    "app.js.map",
    "index.html",
  ];
  const served = await Promise.all(names.map((name) => serve(`${WEB_PREFIX}${name}`)));
  const types = served.map((one) => one.res.headers?.["Content-Type"]);
  assert.deepEqual(types, [
    "text/javascript; charset=utf-8",
    "text/javascript; charset=utf-8",
    "text/css; charset=utf-8",
    "application/json; charset=utf-8",
    "image/svg+xml",
    "image/png",
    "image/x-icon",
    "font/woff2",
    "application/json; charset=utf-8",
    "text/html; charset=utf-8",
  ]);
  for (const one of served) {
    assert.equal(one.res.status, 200);
    // Only `/` carries the cache rule; a `/web/*` asset carries none.
    assert.equal(one.res.headers?.["Cache-Control"], undefined);
  }
});

test("an unmapped extension is application/octet-stream", async () => {
  const { res } = await serve(`${WEB_PREFIX}notes.dat`);
  assert.equal(res.status, 200);
  assert.equal(res.headers?.["Content-Type"], "application/octet-stream");
  assert.equal(res.body, "opaque");
});

test("traversal is refused: a resolved path outside WEB_ROOT never reaches the reader", async () => {
  const paths = [
    `${WEB_PREFIX}../index.html`,
    `${WEB_PREFIX}../../etc/passwd`,
    `${WEB_PREFIX}sub/../../secret`,
    `${WEB_PREFIX}%2e%2e/${INDEX_FILE}`,
    `${WEB_PREFIX}%2e%2e%2f%2e%2e%2fetc/passwd`,
    `${WEB_PREFIX}../${WEB_ROOT_FAKE}/index.html`,
  ];
  const served = await Promise.all(paths.map((path) => serve(path)));
  for (const one of served) {
    assert.equal(one.res.status, 404);
    assert.deepEqual(one.calls.read, []);
  }
});

test("a %00 in the path is refused before anything is read", async () => {
  const paths = [
    `${WEB_PREFIX}%00index.html`,
    `${WEB_PREFIX}index.html%00.png`,
    `${WEB_PREFIX}%00`,
  ];
  const served = await Promise.all(paths.map((path) => serve(path)));
  for (const one of served) {
    assert.equal(one.res.status, 404);
    assert.deepEqual(one.calls.read, []);
    assert.deepEqual(one.calls.stat, []);
  }
});

test("an undecodable percent sequence is a 404, not a crash", async () => {
  const { res } = await serve(`${WEB_PREFIX}%zz%`);
  assert.equal(res.status, 404);
  assert.equal(res.body, "not found\n");
});

test("the prefix guard serves only / and /web/*", async () => {
  const paths = ["/web", "/webx/app.js", "/WEB/app.js", "/app.js", "/api/health", "/web/"];
  const served = await Promise.all(paths.map((path) => serve(path)));
  for (const one of served) {
    assert.equal(one.res.status, 404);
    assert.deepEqual(one.calls.read, []);
  }
  assert.equal(WEB_PREFIX, "/web/");
});

test("a directory is 404 text: no listing is ever produced", async () => {
  const { res, calls } = await serve(`${WEB_PREFIX}sub`);
  assert.equal(res.status, 404);
  assert.deepEqual(res.headers, { "Content-Type": "text/plain; charset=utf-8" });
  assert.equal(res.body, "not found\n");
  assert.deepEqual(calls.read, []);
});

test("WEB_ROOT itself is 404, and a missing file is 404 text", async () => {
  const root = await serve(WEB_ROOT_FAKE);
  assert.equal(root.res.status, 404);
  assert.deepEqual(root.calls.read, []);
  const missing = await serve(`${WEB_PREFIX}gone.js`);
  assert.equal(missing.res.status, 404);
  assert.equal(missing.res.body, "not found\n");
  assert.deepEqual(missing.calls.read, []);
});

test("the served path is percent-decoded, so a nested file resolves inside the root", async () => {
  const { res, calls } = await serve("/web/sub%2Fpage.js");
  assert.equal(res.status, 200);
  assert.equal(res.headers?.["Content-Type"], "text/javascript; charset=utf-8");
  assert.equal(res.body, FILES[join(WEB_ROOT_FAKE, "sub", "page.js")]?.text);
  assert.deepEqual(calls.read, [join(WEB_ROOT_FAKE, "sub", "page.js")]);
});

test("WEB_ROOT is the web directory next to the extension, derived without node:url", () => {
  assert.equal(basename(WEB_ROOT), "web");
  assert.equal(basename(dirname(WEB_ROOT)), "pi-to-go");
  assert.equal(WEB_ROOT, join(dirname(dirname(WEB_ROOT)), "pi-to-go", "web"));
  assert.equal(WEB_ROOT.startsWith(sep), true);
  assert.equal(WEB_ROOT.includes(join("api-hub", "web")), false);
});
