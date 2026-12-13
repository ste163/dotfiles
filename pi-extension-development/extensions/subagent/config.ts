/**
 * Subagent wiring, read from pi's `subagent` settings namespace.
 *
 * `pi.getSettings()` returns the effective settings with global and project
 * merged, so this module never touches the environment or the filesystem.
 * Defaults live here, in code, mirroring how pi's own codemode extension reads
 * `settings.codemode`. An absent namespace means the defaults; a present but
 * wrong one throws a ConfigError naming the key, so a typo stops the extension
 * loading instead of silently running on a value nobody chose.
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

/** Values used for every field the settings namespace omits. */
export const SETTINGS_DEFAULTS: SubagentConfig = {
  model: "steambox/swift-1.5-iq3_xxs",
  outputCap: 50 * 1024,
  /** 1 hour: a delegated task may run long, the probe makes fast failure the norm. */
  timeoutMs: 3600000,
  probeHost: "steamdeck.local",
  probePort: 8080,
  probeTimeoutMs: 5000,
};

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

  constructor(message: string, key?: string) {
    super(message);
    this.name = "ConfigError";
    this.key = key;
  }
}

function readString(
  source: Record<string, unknown>,
  key: string,
  fallback: string,
  allowEmpty: boolean,
): string {
  const raw = source[key];
  if (raw === undefined) return fallback;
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
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = source[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must be an integer`, key);
  }
  if (raw < min || raw > max) {
    throw new ConfigError(`${SETTINGS_KEY}.${key} must be between ${min} and ${max}`, key);
  }
  return raw;
}

/** Validate one settings namespace value. Absent means defaults, never a guess. */
export function readConfig(settings: unknown): SubagentConfig {
  if (settings === null || typeof settings !== "object") return { ...SETTINGS_DEFAULTS };
  // SAFETY: `pi.getSettings()` returns the parsed settings object, and
  // settings.json allows top-level keys beyond the typed `Settings` schema
  // (which has no `subagent` member). The value read here is validated by
  // readNamespace before any field is used, so an unexpected shape throws
  // rather than reaching the runner.
  const namespace = (settings as Record<string, unknown>)[SETTINGS_KEY];
  return readNamespace(namespace);
}

function readNamespace(raw: unknown): SubagentConfig {
  if (raw === undefined) return { ...SETTINGS_DEFAULTS };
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
    model: readString(source, "model", SETTINGS_DEFAULTS.model, false),
    outputCap: readInteger(
      source,
      "outputCap",
      SETTINGS_DEFAULTS.outputCap,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    timeoutMs: readInteger(
      source,
      "timeoutMs",
      SETTINGS_DEFAULTS.timeoutMs,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    probeHost: readString(source, "probeHost", SETTINGS_DEFAULTS.probeHost, true),
    probePort: readInteger(source, "probePort", SETTINGS_DEFAULTS.probePort, 1, 65535),
    probeTimeoutMs: readInteger(
      source,
      "probeTimeoutMs",
      SETTINGS_DEFAULTS.probeTimeoutMs,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
  };
}
