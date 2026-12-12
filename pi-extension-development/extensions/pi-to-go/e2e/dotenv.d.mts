/**
 * Types for `dotenv.mjs`, the driver's `.env` reader. The driver is plain ESM with no
 * type stripping, so the implementation stays `.mjs` and this declaration is what the
 * spec sees.
 */

/** Parse `.env` text into a map. Later keys win. */
export function parseDotEnv(text: string): Map<string, string>;

/** Read and parse a `.env` file; a missing file yields an empty map. */
export function readDotEnv(path: string): Map<string, string>;

/** Resolve one value: the process environment wins over the file. */
export function resolveValue(
  processEnv: Record<string, string | undefined>,
  fileValues: Map<string, string>,
  name: string,
): string | undefined;
