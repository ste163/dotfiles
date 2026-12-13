/**
 * web.ts — Ollama web search/fetch backend.
 *
 * Calls the local Ollama server's experimental endpoints, which proxy to
 * ollama.com's web service with the server's own cloud signature. The
 * researcher process needs no credentials of its own.
 *
 * Endpoints verified against Ollama source (server/routes.go):
 *   POST /api/experimental/web_search  { query, max_results? }
 *   POST /api/experimental/web_fetch   { url }
 */

export interface SearchResult {
  title: string;
  url: string;
  content: string;
}

export interface FetchResult {
  title: string;
  content: string;
}

/** Structural stand-in for global fetch; keeps the module free of DOM types. */
export interface FetchLike {
  (
    input: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    json(): Promise<unknown>;
  }>;
}

/** Minimal HTTP seam so tests inject a fake without touching the network. */
export interface WebHttp {
  postJson<T>(url: string, body: unknown): Promise<T>;
}

export interface WebApi {
  search(query: string, maxResults?: number): Promise<readonly SearchResult[]>;
  fetchPage(url: string): Promise<FetchResult>;
}

/** Where the web endpoints live and how many results a query defaults to. */
export interface WebApiOptions {
  baseUrl: string;
  maxResults: number;
}

export function createOllamaHttp(fetchFn: FetchLike): WebHttp {
  return {
    async postJson<T>(url: string, body: unknown): Promise<T> {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new Error(`Ollama web request failed: ${response.status} ${response.statusText}`);
      }
      return (await response.json()) as T;
    },
  };
}

export function createWebApi(http: WebHttp, options: WebApiOptions): WebApi {
  const { baseUrl } = options;
  return {
    async search(
      query: string,
      maxResults: number = options.maxResults,
    ): Promise<readonly SearchResult[]> {
      const response = await http.postJson<{ results?: SearchResult[] }>(
        `${baseUrl}/api/experimental/web_search`,
        { query, max_results: maxResults },
      );
      return response.results ?? [];
    },
    async fetchPage(url: string): Promise<FetchResult> {
      return http.postJson<FetchResult>(`${baseUrl}/api/experimental/web_fetch`, { url });
    },
  };
}

/** Bounded snippet for survey results; the worker fetches for full text. */
export function contentSnippet(content: string, max: number = 300): string {
  const trimmed = content.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max).trimEnd()}...`;
}
