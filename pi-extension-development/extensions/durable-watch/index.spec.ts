import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { AGENTS } from "./config.ts";
import type { DurableWatchDeps } from "./deps.ts";
import { type FooterTheme, buildFooterParts, durableWatchExtension } from "./index.ts";

type Factory = ReturnType<typeof durableWatchExtension>;
type Pi = Parameters<Factory>[0];

/** Identity theme: fg hands back its text, so footer output stays plain. */
const identityTheme: FooterTheme = {
  fg: (_color: ThemeColor, text: string) => text,
};

interface FakePi {
  registered: string[];
  sent: { customType: string; content: string; display: boolean }[];
  statusCalls: { key: string; text: string | undefined }[];
  on(event: string): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
  ui: { setStatus(key: string, text: string | undefined): void; theme: FooterTheme };
}

const createFakePi = (): FakePi => {
  const registered: string[] = [];
  const sent: { customType: string; content: string; display: boolean }[] = [];
  const statusCalls: { key: string; text: string | undefined }[] = [];
  return {
    registered,
    sent,
    statusCalls,
    on(event) {
      registered.push(event);
    },
    sendMessage(message) {
      sent.push(message);
    },
    ui: {
      setStatus(key, text) {
        statusCalls.push({ key, text });
      },
      theme: identityTheme,
    },
  };
};

const createFakeDeps = (): DurableWatchDeps => ({
  queryJobs: async () => [],
  makeInterval: () => () => {},
});

test("returns an extension factory", () => {
  const factory: Factory = durableWatchExtension(createFakeDeps());
  assert.equal(typeof factory, "function");
});

test("registers the three lifecycle handlers", () => {
  const pi = createFakePi();
  durableWatchExtension(createFakeDeps())(pi as unknown as Pi);
  assert.deepEqual(pi.registered.toSorted(), ["session_shutdown", "session_start", "tool_result"]);
});

test("fake pi exposes a void sendMessage", () => {
  const pi = createFakePi();
  durableWatchExtension(createFakeDeps())(pi as unknown as Pi);
  assert.equal(typeof pi.sendMessage, "function");
});

test("footer part counts running jobs with the newest step", () => {
  const parts = buildFooterParts(AGENTS, { running: 2, newestStep: 7, done: 0 }, identityTheme);
  assert.deepEqual(parts, [" durable-task  2 running (step 7)"]);
});

test("footer part counts finished jobs", () => {
  const parts = buildFooterParts(AGENTS, { running: 0, newestStep: 0, done: 1 }, identityTheme);
  assert.deepEqual(parts, [" durable-task  1 done"]);
});

test("footer is empty with no running and no finished jobs", () => {
  const parts = buildFooterParts(AGENTS, { running: 0, newestStep: 0, done: 0 }, identityTheme);
  assert.deepEqual(parts, []);
});
