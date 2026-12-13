/**
 * Config for the ollama-models extension.
 *
 * The `ollama-models` settings namespace is pure intent: which models the
 * daemon serves, and where the daemon lives. All model data (context window,
 * vision, thinking) comes from the live daemon. Every key is required and
 * unknown keys are refused, so a typo stops the extension loading with a
 * ConfigError naming the key — never a silently dropped model.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Top-level key this extension reads in settings.json. */
export const SETTINGS_KEY = "ollama-models";

export interface OllamaConfig {
  readonly baseUrl: string;
  readonly models: readonly string[];
}

/** A bad setting, named so the reader knows which key to fix. */
export class ConfigError extends Error {
  readonly key: string | undefined;
  readonly path: string | undefined;

  constructor(message: string, key?: string, path?: string) {
    super(message);
    this.name = "ConfigError";
    this.key = key;
    this.path = path;
  }
}

/**
 * Strict validation: throws a message naming the offending field, and
 * rejects unknown fields so a typo cannot silently disable a model.
 */
export const validateConfig = (raw: unknown): OllamaConfig => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`settings.json "${SETTINGS_KEY}" must be an object`, SETTINGS_KEY);
  }
  const record = raw as Record<string, unknown>;
  const unknownField = Object.keys(record).find((key) => key !== "baseUrl" && key !== "models");
  if (unknownField) {
    throw new ConfigError(
      `${SETTINGS_KEY}: unknown field "${unknownField}" (allowed: baseUrl, models)`,
      unknownField,
    );
  }
  const baseUrl = record["baseUrl"];
  if (typeof baseUrl !== "string") {
    throw new ConfigError(`${SETTINGS_KEY}.baseUrl must be a string`, "baseUrl");
  }
  const url = URL.parse(baseUrl);
  if (!url) {
    throw new ConfigError(`${SETTINGS_KEY}.baseUrl "${baseUrl}" is not a valid URL`, "baseUrl");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(
      `${SETTINGS_KEY}.baseUrl "${baseUrl}" must be an http or https URL`,
      "baseUrl",
    );
  }
  // URL normalizes a bare root to pathname "/", so any other value is a path
  // the code never asked for ("/v1" here would become "/v1/v1").
  if (url.pathname !== "/") {
    throw new ConfigError(
      `${SETTINGS_KEY}.baseUrl "${baseUrl}" must be the daemon root without a path — the code derives /v1 and /api/show`,
      "baseUrl",
    );
  }
  const models = record["models"];
  if (!Array.isArray(models)) {
    throw new ConfigError(`${SETTINGS_KEY}.models must be an array of model ids`, "models");
  }
  if (models.length === 0) {
    throw new ConfigError(`${SETTINGS_KEY}.models must not be empty`, "models");
  }
  const ids = models.map((model, index) => {
    if (typeof model !== "string" || model.length === 0) {
      throw new ConfigError(
        `${SETTINGS_KEY}.models[${index}] must be a non-empty string`,
        "models",
      );
    }
    return model;
  });
  const duplicate = ids.find((model, index) => ids.slice(0, index).includes(model));
  if (duplicate) {
    throw new ConfigError(`${SETTINGS_KEY}: duplicate model id "${duplicate}"`, "models");
  }
  return { baseUrl, models: ids };
};

/** Read and validate the `ollama-models` namespace. Absent is an error, never a default. */
export function readConfig(settings: unknown): OllamaConfig {
  if (settings === null || typeof settings !== "object") {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  // SAFETY: `pi.getSettings()` returns the parsed settings object, and
  // settings.json allows top-level keys beyond the typed `Settings` schema
  // (which has no `ollama-models` member). The value read here is validated by
  // validateConfig before any field is used.
  const namespace = (settings as Record<string, unknown>)[SETTINGS_KEY];
  if (namespace === undefined) {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  return validateConfig(namespace);
}

/**
 * Where pi keeps its settings file. `PI_CODING_AGENT_DIR` overrides the config
 * directory (docs/environment-variables.md); the default is `~/.pi/agent`.
 */
export function settingsFilePath(env: Record<string, string | undefined> = process.env): string {
  const dir = env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
  return join(dir, "settings.json");
}

/** Reads the settings file; injected so specs never touch disk. */
export interface ConfigFs {
  readFileSync(path: string, encoding: "utf8"): string;
}

export const defaultConfigFs: ConfigFs = {
  readFileSync: (path: string, encoding: "utf8") => readFileSync(path, encoding),
};

/**
 * Load and validate the namespace from pi's settings file.
 *
 * This extension must register its provider during load, and pi rejects every
 * action method — `getSettings()` included — until loading finishes
 * (`loader.js`: "Extension runtime not initialized"). So it reads the settings
 * file itself. The cost, documented here on purpose: only the user-level file
 * is read, so project-level overrides do not apply to this namespace.
 */
export function loadConfig(
  path: string = settingsFilePath(),
  fs: ConfigFs = defaultConfigFs,
): OllamaConfig {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`ollama-models: cannot read ${path} (${reason})`, SETTINGS_KEY, path);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(
      `ollama-models: ${path} is not valid JSON (${reason})`,
      SETTINGS_KEY,
      path,
    );
  }
  return readConfig(parsed);
}
