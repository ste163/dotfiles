/**
 * config.ts — the researcher's only source of tunables.
 *
 * Values come from one file next to package.json (copy .env.example to .env).
 * The shell environment is never consulted, so what the file says is what runs.
 * Every key is required: a missing, blank, duplicated, unknown, or unparseable
 * entry throws a ConfigError naming the key and the file, at startup, before
 * the MCP server binds. There are no defaults to drift from reality.
 *
 * The parser is deliberately dumb: `KEY=VALUE` per line, `#` starts a comment,
 * blank lines are skipped. No quoting, no escapes, no interpolation.
 */

import type { ModelRef } from "@earendil-works/pi-durable";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Every knob the researcher reads, and nothing else. */
export interface ResearcherConfig {
  baseUrl: string;
  providerId: string;
  modelId: string;
  modelContextWindow: number;
  modelMaxTokens: number;
  ollamaBaseUrl: string;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
  maxResults: number;
  pumpMs: number;
}

/** The exact key set the config file must define. */
export const CONFIG_KEYS: readonly string[] = [
  "BASE_URL",
  "PROVIDER_ID",
  "MODEL_ID",
  "MODEL_CONTEXT_WINDOW",
  "MODEL_MAX_TOKENS",
  "OLLAMA_BASE_URL",
  "RESERVE_TOKENS",
  "KEEP_RECENT_TOKENS",
  "BACKGROUND_TOKENS",
  "MAX_RESULTS",
  "PUMP_MS",
];

/** Config file name, resolved next to package.json. */
export const CONFIG_FILENAME = ".env";

/** A config problem that names the offending key and file. */
export class ConfigError extends Error {
  readonly key: string | undefined;
  readonly path: string | undefined;

  constructor(message: string, details: { key?: string; path?: string } = {}) {
    super(message);
    this.name = "ConfigError";
    this.key = details.key;
    this.path = details.path;
  }
}

/** Reads the file; injected so tests never touch disk. */
export interface ConfigFs {
  readFileSync(path: string, encoding: "utf8"): string;
}

export const defaultConfigFs: ConfigFs = {
  readFileSync: (path: string, encoding: "utf8") => readFileSync(path, encoding),
};

/** Config file location for a project root. */
export function configPath(projectRoot: string): string {
  return join(projectRoot, CONFIG_FILENAME);
}

/** Parse `KEY=VALUE` lines into a record. Malformed or duplicated lines throw. */
export function parseConfigFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) {
      throw new ConfigError(`config line ${index + 1} is not KEY=VALUE: ${line}`, { key: line });
    }
    const key = line.slice(0, separator).trim();
    if (Object.hasOwn(values, key)) {
      throw new ConfigError(`config key ${key} is set more than once`, { key });
    }
    values[key] = line.slice(separator + 1).trim();
  }
  return values;
}

function readString(values: Record<string, string>, key: string, path: string): string {
  const raw = values[key]?.trim();
  if (raw === undefined || raw === "") {
    throw new ConfigError(`${path}: missing ${key}`, { key, path });
  }
  return raw;
}

function readNumber(values: Record<string, string>, key: string, path: string): number {
  const raw = values[key]?.trim();
  if (raw === undefined || raw === "") {
    throw new ConfigError(`${path}: missing ${key}`, { key, path });
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${path}: ${key} must be a positive integer, got ${raw}`, { key, path });
  }
  return value;
}

/** Turn parsed values into a config; any gap or bad value throws. */
export function readConfig(values: Record<string, string>, path: string): ResearcherConfig {
  for (const key of Object.keys(values)) {
    if (!CONFIG_KEYS.includes(key)) {
      throw new ConfigError(`${path}: unknown config key ${key}`, { key, path });
    }
  }
  return {
    baseUrl: readString(values, "BASE_URL", path),
    providerId: readString(values, "PROVIDER_ID", path),
    modelId: readString(values, "MODEL_ID", path),
    modelContextWindow: readNumber(values, "MODEL_CONTEXT_WINDOW", path),
    modelMaxTokens: readNumber(values, "MODEL_MAX_TOKENS", path),
    ollamaBaseUrl: readString(values, "OLLAMA_BASE_URL", path),
    reserveTokens: readNumber(values, "RESERVE_TOKENS", path),
    keepRecentTokens: readNumber(values, "KEEP_RECENT_TOKENS", path),
    backgroundTokens: readNumber(values, "BACKGROUND_TOKENS", path),
    maxResults: readNumber(values, "MAX_RESULTS", path),
    pumpMs: readNumber(values, "PUMP_MS", path),
  };
}

/** Read and validate the config file. Fails loudly, never falls back. */
export function loadConfig(path: string, fs: ConfigFs = defaultConfigFs): ResearcherConfig {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`${path}: cannot read config (${reason})`, { path });
  }
  return readConfig(parseConfigFile(text), path);
}

/** The worker model a config names. */
export function workerModelRef(config: ResearcherConfig): ModelRef {
  return { provider: config.providerId, modelId: config.modelId };
}
