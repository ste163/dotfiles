/**
 * The smallest `.env` reader the e2e driver needs: `KEY=value` lines, `#` comments,
 * blank lines ignored, an optional `export ` prefix, and matching surrounding quotes
 * stripped.
 *
 * A missing file is an empty map, not an error: the caller decides whether the values
 * it needs arrived from the file or from the process environment. Nothing here reads
 * or writes anything else.
 */

import { readFileSync } from "node:fs";

/** Parse `.env` text into a plain map. Later keys win, as a shell would behave. */
export function parseDotEnv(text) {
  const values = new Map();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const equals = body.indexOf("=");
    if (equals <= 0) continue;
    const key = body.slice(0, equals).trim();
    let value = body.slice(equals + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length >= 2) value = value.slice(1, -1);
    if (key !== "") values.set(key, value);
  }
  return values;
}

/** Read and parse a `.env` file; a missing file yields an empty map. */
export function readDotEnv(path) {
  try {
    return parseDotEnv(readFileSync(path, "utf8"));
  } catch {
    return new Map();
  }
}

/**
 * Resolve one value: the process environment wins over the file, so a one-off
 * override on the command line still works without editing the file.
 */
export function resolveValue(processEnv, fileValues, name) {
  const fromProcess = processEnv[name];
  if (typeof fromProcess === "string" && fromProcess !== "") return fromProcess;
  const fromFile = fileValues.get(name);
  if (typeof fromFile === "string" && fromFile !== "") return fromFile;
  return undefined;
}
