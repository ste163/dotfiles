import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  contentSnippet,
  createOllamaHttp,
  createWebApi,
  DEFAULT_MAX_RESULTS,
  OLLAMA_BASE_URL,
  type FetchLike,
  type WebHttp,
} from "./web.ts";

interface RecordedCall {
  url: string;
  method: string | undefined;
  headers: Record<string, string> | undefined;
  body: string | undefined;
}

const fakeFetch =
  (calls: RecordedCall[], responses: Record<string, unknown>): FetchLike =>
  async (input, init) => {
    const key = String(init?.body ?? "");
    calls.push({
      url: input,
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
    });
    const response = responses[key];
    if (response === undefined) {
      return { ok: false, status: 500, statusText: "missing", json: async () => ({}) };
    }
    return { ok: true, status: 200, statusText: "OK", json: async () => response };
  };

const genericPostJson = (handler: (url: string, body: unknown) => Promise<unknown>): WebHttp => ({
  postJson: async <T>(url: string, body: unknown): Promise<T> => (await handler(url, body)) as T,
});

test("OLLAMA_BASE_URL defaults to the Mac's local Ollama", () => {
  // Regression: the web backend must not drift off localhost — the box runs
  // strata only, so search/fetch always comes from this machine's Ollama.
  assert.equal(OLLAMA_BASE_URL, "http://127.0.0.1:11434");
});

test("createOllamaHttp posts JSON and parses the response", async () => {
  const calls: RecordedCall[] = [];
  const http = createOllamaHttp(
    fakeFetch(calls, { '{"query":"q"}': { results: [{ title: "T", url: "u", content: "c" }] } }),
  );
  const result = await http.postJson<{ results: unknown[] }>("http://x", { query: "q" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://x");
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.headers?.["Content-Type"], "application/json");
  assert.equal(result.results.length, 1);
});

test("createOllamaHttp throws on non-ok responses", async () => {
  const http = createOllamaHttp(async () => ({
    ok: false,
    status: 404,
    statusText: "Not Found",
    json: async () => ({}),
  }));
  await assert.rejects(() => http.postJson("http://x", {}), /404 Not Found/);
});

test("createWebApi search uses the default max results and normalizes missing results", async () => {
  const calls: RecordedCall[] = [];
  const http = genericPostJson(async (url, body) => {
    calls.push({ url, method: undefined, headers: undefined, body: undefined });
    const parsed = body as { max_results: number };
    if (parsed.max_results === DEFAULT_MAX_RESULTS) {
      return { results: [{ title: "T", url: "u", content: "c" }] };
    }
    return {};
  });
  const api = createWebApi(http);
  const results = await api.search("q");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "T");
  const empty = await api.search("other", 3);
  assert.equal(empty.length, 0);
});

test("createWebApi fetchPage passes the url through", async () => {
  let body: unknown;
  const http = genericPostJson(async (url, sent) => {
    assert.equal(url, `${OLLAMA_BASE_URL}/api/experimental/web_fetch`);
    body = sent;
    return { title: "Page", content: "Body" };
  });
  const api = createWebApi(http);
  const page = await api.fetchPage("https://example.com");
  assert.deepEqual(body, { url: "https://example.com" });
  assert.equal(page.title, "Page");
  assert.equal(page.content, "Body");
});

test("contentSnippet keeps short content whole and truncates long content", () => {
  assert.equal(contentSnippet("short"), "short");
  assert.equal(contentSnippet("  padded  "), "padded");
  const long = "a".repeat(400);
  assert.equal(contentSnippet(long), `${"a".repeat(300)}...`);
  assert.equal(contentSnippet(long, 10), `${"a".repeat(10)}...`);
});
