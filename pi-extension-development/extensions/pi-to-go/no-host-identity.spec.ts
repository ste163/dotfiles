/**
 * Identity guard: nothing that names one specific machine may live in the tracked
 * files of this extension.
 *
 * Two layers, because the repo must not name a machine in order to protect it.
 *
 * 1. Self-configuring, always on. The current host's name, the local-account name
 *    derived from it, and every non-loopback IPv4 address the machine reports are
 *    read at test time and banned from every tracked file here. The list is never
 *    stored: it is measured from the machine running the test, so the same spec
 *    protects any bench it is copied to.
 * 2. Environment-supplied, asserted when supplied. Addresses, provider labels, and
 *    model ids the operator names as private are banned too:
 *    `PI_TO_GO_GUARD_ADDRESSES`, `PI_TO_GO_GUARD_PROVIDER`, `PI_TO_GO_GUARD_MODEL`,
 *    comma-separated. They are the facts a test run cannot measure — a provider
 *    address that is not this machine's own, a provider label, a model id — so they
 *    arrive from the environment and the guard enforces them when present.
 *
 * A doc example is allowed to use an RFC 5737 documentation address, which is
 * reserved for examples and never routable, and a spec fixture is allowed any
 * invented address that is not this machine's. That is the line: invented is fine,
 * copied from the box is not.
 */

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as os from "node:os";
import { readDotEnv } from "./e2e/dotenv.mjs";

import { test } from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), ".");
const TRACKED_SUFFIXES = [".ts", ".mjs", ".html", ".md"];

/** Every tracked file under the extension, spec files included. */
const trackedFiles = (dir: string, acc: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (entry === ".pi-to-go-e2e" || entry === "node_modules") continue;
    if (statSync(path).isDirectory()) trackedFiles(path, acc);
    else if (TRACKED_SUFFIXES.some((suffix) => entry.endsWith(suffix))) acc.push(path);
  }
  return acc;
};

const files = trackedFiles(ROOT);
const contents = new Map(files.map((path) => [relative(ROOT, path), readFileSync(path, "utf8")]));

const hitIn = (token: string): string[] =>
  [...contents.entries()].filter(([, text]) => text.includes(token)).map(([path]) => path);

/** The machine facts a run can measure: its host name and the addresses it reports. */
const hostname: string = os.hostname();
const machineAddresses: string[] = Object.values(os.networkInterfaces())
  .flat()
  .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
  .filter((entry) => entry.family === "IPv4" && !entry.internal)
  .map((entry) => entry.address);

const localAccountToken: string = (hostname.split(".")[0] ?? hostname).split("-")[0] ?? hostname;

/** RFC 5737 blocks are the allowed spelling for an example address. */
const documented = (address: string): boolean =>
  address.startsWith("192.0.2.") ||
  address.startsWith("198.51.100.") ||
  address.startsWith("203.0.113.");

test("no tracked file names the machine running the test", () => {
  assert.ok(
    files.length > 20,
    `the scan found ${String(files.length)} files: too few to be the extension`,
  );

  const tokens = [hostname, localAccountToken, ...machineAddresses];

  for (const token of tokens) {
    if (token.length < 4) continue;
    assert.deepEqual(
      hitIn(token),
      [],
      `${JSON.stringify(token)} is this machine's own identity and appears in tracked files`,
    );
  }
});

/**
 * The machine's private values live in the extension's runtime directory, beside the
 * run log. That file is gitignored and untracked, and this spec only reads it.
 */
const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), "runtime", "env");
const declared = readDotEnv(ENV_FILE);

/** Names the operator declares private. Absent means the layer is not in force. */
const envTokens = (name: string): string[] =>
  (process.env[name] ?? declared.get(name) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

test("operator-declared private identity stays out of tracked files", () => {
  for (const variable of [
    "PI_TO_GO_GUARD_ADDRESSES",
    "PI_TO_GO_GUARD_PROVIDER",
    "PI_TO_GO_GUARD_MODEL",
  ]) {
    for (const token of envTokens(variable)) {
      assert.deepEqual(
        hitIn(token),
        [],
        `${JSON.stringify(token)} (declared by ${variable}) appears in tracked files`,
      );
    }
  }
});

test("examples and fixtures use documentation addresses, not the box's own", () => {
  const addressLiterals =
    /\b(?:192\.168|10\.(?:0|1))\.\d{1,3}\.\d{1,3}\b|\b(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}\b/g;
  const offenders: string[] = [];

  for (const [path, text] of contents) {
    if (!path.endsWith(".md")) continue;
    for (const address of text.match(addressLiterals) ?? []) {
      if (!documented(address)) offenders.push(`${path}: ${address}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `documentation files carry a routable address: ${offenders.join(", ")}`,
  );
});
