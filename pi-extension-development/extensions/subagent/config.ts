/**
 * Subagent wiring, read from pi's `subagent` settings namespace.
 *
 * `pi.getSettings()` returns the effective settings with global and project
 * merged, so this module never touches the environment or the filesystem.
 * The namespace is the one pi's own codemode extension uses. Every key is
 * required and unknown keys are refused: there are no defaults to hide a
 * setting nobody chose, so an unconfigured or misspelled namespace stops the
 * extension loading with a ConfigError naming the key.
 */

export interface SubagentConfig {
  /** `provider/model` string passed to the subagent pi's --model flag. */
  model: string;
  /** Byte cap on the subagent summary returned to the orchestrator. */
  outputCap: number;
  /** Hard per-task deadline; the subagent process is killed past it. 0 disables. */
  timeoutMs: number;
  /** Model host probed for liveness before spawning. Empty disables it. */
  probeHost: string;
  /** Port the model host answers on. */
  probePort: number;
  /** Abort budget for the liveness probe in ms. */
  probeTimeoutMs: number;
}

/** Top-level key this extension reads in settings.json. */
export const SETTINGS_KEY = "subagent";

const KNOWN_KEYS: readonly string[] = [
  "model",
  "outputCap",
  "timeoutMs",
  "probeHost",
  "probePort",
  "probeTimeoutMs",
];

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

function readString(source: Record<string, unknown>, key: string, allowEmpty: boolean): string {
  const raw = source[key];
  if (raw === undefined) {
    throw new ConfigError(`settings.json is missing ${SETTINGS_KEY}.${key}`, key);
  }
  if (typeof raw !== "string") {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must be a string`, key);
  }
  const trimmed = raw.trim();
  if (!allowEmpty && trimmed === "") {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must not be empty`, key);
  }
  return trimmed;
}

function readInteger(
  source: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number {
  const raw = source[key];
  if (raw === undefined) {
    throw new ConfigError(`settings.json is missing ${SETTINGS_KEY}.${key}`, key);
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must be an integer`, key);
  }
  if (raw < min || raw > max) {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must be between ${min} and ${max}`, key);
  }
  return raw;
}

/** Read and validate the `subagent` namespace. Absent is an error, never a default. */
export function readConfig(settings: unknown): SubagentConfig {
  if (settings === null || typeof settings !== "object") {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  // SAFETY: `pi.getSettings()` returns the parsed settings object, and
  // settings.json allows top-level keys beyond the typed `Settings` schema
  // (which has no `subagent` member). The value read here is validated by
  // readNamespace before any field is used, so an unexpected shape throws
  // rather than reaching the runner.
  const namespace = (settings as Record<string, unknown>)[SETTINGS_KEY];
  return readNamespace(namespace);
}

function readNamespace(raw: unknown): SubagentConfig {
  if (raw === undefined) {
    throw new ConfigError(`settings.json is missing the ${SETTINGS_KEY} namespace`, SETTINGS_KEY);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConfigError(`settings.json "${SETTINGS_KEY}" must be an object`, SETTINGS_KEY);
  }
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!KNOWN_KEYS.includes(key)) {
      throw new ConfigError(`unknown ${SETTINGS_KEY} setting "${key}"`, key);
    }
  }
  return {
    model: readString(source, "model", false),
    outputCap: readInteger(source, "outputCap", 1, Number.MAX_SAFE_INTEGER),
    timeoutMs: readInteger(source, "timeoutMs", 0, Number.MAX_SAFE_INTEGER),
    probeHost: readString(source, "probeHost", true),
    probePort: readInteger(source, "probePort", 1, 65535),
    probeTimeoutMs: readInteger(source, "probeTimeoutMs", 1, Number.MAX_SAFE_INTEGER),
  };
}
