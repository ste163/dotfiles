/**
 * harness.ts — assembles the pi-durable Harness for the deep-task runner.
 *
 * Model backend is the Steam box over LAN (same endpoint pi's models.json
 * uses); durable state lives in `deep-task.sqlite` under the pi agent durable
 * dir. `makeProbe` keeps the LAN dependency explicit: an unreachable box
 * answers in about `timeoutMs` instead of leaving a submit hanging.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import type { Model, Provider } from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type CompactionSettings,
  type Conversation,
  type HarnessSettings,
  type Registry,
  type Storage,
} from "@earendil-works/pi-durable";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  STREAM_REQUEST_CEILING_MS,
} from "./constants.ts";
import { PodmanDriver } from "./container.ts";
import { deepTaskExtension, makeProcessRun } from "./task.ts";

export {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
} from "./constants.ts";

export const RESERVE_TOKENS = 52429;
export const KEEP_RECENT_TOKENS = 20000;
export const BACKGROUND_TOKENS = 65536;

export function modelDefinition(baseUrl: string = DEFAULT_BASE_URL): Model<"openai-completions"> {
  return {
    id: DEFAULT_MODEL_ID,
    name: "Worker model",
    api: "openai-completions",
    provider: DEFAULT_PROVIDER_ID,
    baseUrl,
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MODEL_MAX_TOKENS,
  };
}

export function modelProvider(baseUrl: string = DEFAULT_BASE_URL): Provider<"openai-completions"> {
  return createProvider({
    id: DEFAULT_PROVIDER_ID,
    name: "Model box",
    baseUrl,
    auth: {
      apiKey: {
        name: "No key (local server)",
        resolve: async () => ({ auth: { apiKey: "ollama" }, source: DEFAULT_PROVIDER_ID }),
      },
    },
    models: [modelDefinition(baseUrl)],
    api: openAICompletionsApi(),
  });
}

/** Compaction mirror of pi's settings, keyed to the worker model. */
export function compactionSettings(): CompactionSettings {
  const key = `${DEFAULT_PROVIDER_ID}/${DEFAULT_MODEL_ID}`;
  return {
    enabled: true,
    reserveTokens: RESERVE_TOKENS,
    keepRecentTokens: KEEP_RECENT_TOKENS,
    backgroundTokens: BACKGROUND_TOKENS,
    modelOverrides: {
      [key]: { reserveTokens: RESERVE_TOKENS, backgroundTokens: BACKGROUND_TOKENS },
    },
  };
}

export function harnessSettings(): HarnessSettings {
  return {
    compaction: compactionSettings(),
    // Not a bound on the work: a request that streams partials, or whose tool
    // round runs, is never cut off — the stall watchdog in task.ts is what
    // bounds a step, on silence rather than on length. This ceiling exists only
    // to defeat the OpenAI SDK's hidden connect/response-headers default
    // (`OpenAI.DEFAULT_TIMEOUT`, 600000 ms, applied when the option is
    // omitted), which would fail a healthy slow model at 10 minutes of first
    // byte. At the ceiling a provider that accepts the connection and never
    // answers still fails the request, so the submission settles and the step
    // takes its normal failure path.
    stream: { timeoutMs: STREAM_REQUEST_CEILING_MS },
  };
}

/**
 * The production podman driver: the podman CLI over real child processes.
 * `buildRegistry` wires it into the task, and the boot sweep in entry.ts uses
 * the same seam, so the server has exactly one podman driver construction.
 */
export function buildPodmanDriver(): PodmanDriver {
  return new PodmanDriver(makeProcessRun());
}

export function buildRegistry(): Registry {
  const registry = createRegistry();
  registry.install(deepTaskExtension({ driver: buildPodmanDriver() }));
  return registry;
}

/** Injected opener seam; production passes Harness.open (see entry.ts). */
export type HarnessOpener = (
  storage: Storage,
  options: { models: unknown; registry: unknown; settings: unknown },
  context: Context,
) => Promise<Harness>;

export interface OpenHarnessDeps {
  storage: Storage;
  opener: HarnessOpener;
}

/** Opens the harness with defaults; storage and opener are injected for tests. */
export async function openHarness(deps: OpenHarnessDeps): Promise<Harness> {
  const models = createModels();
  models.setProvider(modelProvider());
  const registry = buildRegistry();
  const settings = harnessSettings();
  return deps.opener(deps.storage, { models, registry, settings }, BACKGROUND_CONTEXT);
}

/** Return the reserved root conversation, creating it on first use. Deep tasks are owned by it. */
export async function ensureRootConversation(
  harness: Harness,
  context: Context = BACKGROUND_CONTEXT,
): Promise<Conversation> {
  return harness.root(context);
}

/**
 * Enable task scheduling on an opened harness. Resume is explicit: a job
 * interrupted by process death stays frozen at its checkpoint until the runner
 * calls this, so nothing touches the model on boot.
 */
export function resumeHarness(harness: Harness): void {
  harness.resume();
}

/** Durable state root under the pi agent directory. */
export function durableDirPath(homeDir: string): string {
  return join(homeDir, ".pi", "agent", "durable");
}

export function deepTaskDbPath(homeDir: string): string {
  return join(durableDirPath(homeDir), "deep-task.sqlite");
}

/** Outcome of a model-endpoint liveness probe. */
export interface ProbeResult {
  ok: boolean;
  /** Failure text, present when the connection itself failed. */
  error?: string;
}

/**
 * Attempts one IPv4 TCP connection and reports the outcome exactly once via
 * `onOutcome`. The returned handle tears the attempt down (used when the
 * surrounding probe is settled from the outside).
 */
export type TcpConnect = (
  host: string,
  port: number,
  timeoutMs: number,
  onOutcome: (outcome: { ok: true } | { ok: false; error: string }) => void,
) => { destroy(): void };

/** Probes a model host by TCP connect, resolving (never rejecting) with the outcome. */
export type ProbeFn = (host: string, port: number, timeoutMs: number) => Promise<ProbeResult>;

export function defaultTcpConnect(): TcpConnect {
  return (host, port, timeoutMs, onOutcome) => {
    const socket = createConnection({ host, port, family: 4 });
    let settled = false;
    const settle = (outcome: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      onOutcome(outcome);
    };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => settle({ ok: true }));
    socket.on("error", (error: Error) => settle({ ok: false, error: error.message }));
    socket.on("timeout", () => settle({ ok: false, error: "probe timeout" }));
    return {
      destroy() {
        settle({ ok: false, error: "probe aborted" });
      },
    };
  };
}

/**
 * Build a probe over an injectable TCP connector. A refusal or timeout
 * answers in about `timeoutMs`, so an unreachable box fails fast instead of
 * leaving a submit hanging.
 */
export function makeProbe(connect: TcpConnect = defaultTcpConnect()): ProbeFn {
  return async (host, port, timeoutMs) =>
    new Promise<ProbeResult>((resolve) => {
      connect(host, port, timeoutMs, (outcome) => {
        resolve(outcome.ok ? { ok: true } : { ok: false, error: outcome.error });
      });
    });
}
