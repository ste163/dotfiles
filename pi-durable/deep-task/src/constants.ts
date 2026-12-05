/**
 * constants.ts — runtime wiring for the deep-task runner, kept generic so any
 * OpenAI-compatible endpoint works. The model runs on the Steam box and the
 * Mac reaches it over LAN, so the defaults point at the box's LAN endpoint
 * (never a loopback one). Tests and smoke runs override via environment
 * variables; an invalid numeric value falls back to its default.
 */

export const DEFAULT_BASE_URL = "http://steamdeck.local:8080/v1";
export const DEFAULT_PROVIDER_ID = "steambox";
export const DEFAULT_MODEL_ID = "swift-1.5-iq3_xxs";
export const DEFAULT_MODEL_CONTEXT_WINDOW = 262144;
export const DEFAULT_MODEL_MAX_TOKENS = 16384;
export const DEFAULT_PROBE_HOST = "steamdeck.local";
export const DEFAULT_PROBE_PORT = 8080;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_TASK_IMAGE = "deep-task-base:latest";
export const DEFAULT_WORKSPACE = "/work/repo";
export const DEFAULT_CONTAINER_PREFIX = "deep-task-";

/**
 * The hardening philosophy of this runner: flowing work is never bounded.
 *
 * A step that is making progress — a model answer streaming partials, a tool
 * call running — runs as long as it takes, with no ceiling on its length: a
 * deep task is exactly the work whose steps legitimately run for tens of
 * minutes, and a fixed bound would kill the jobs the runner exists to run.
 * What a step must never do is go silent. Silence is the wedge signal, and the
 * stall watchdog is the bound: `STALL_TIMEOUT_MS` of no activity on any
 * liveness channel means the step is stuck, and the watchdog ends it. The
 * setup-phase bound (`SETUP_PHASE_TIMEOUT_MS`, below) stays: a setup phase
 * publishes no liveness signal at all, so its bound is the only signal it can
 * ever give.
 */

/**
 * Wall-clock window of the stall watchdog: this much silence, on every liveness
 * channel at once, is a wedge. Channels are `pi.live`'s generation partials (a
 * streaming model answer is activity), `pi.live`'s tool slots (a running tool
 * call is activity, kept fresh by the worker tools' `TOOL_HEARTBEAT_MS`
 * heartbeat), and the durable submission settlement. A step that flows is never
 * touched, however long it runs. At the bound the watchdog logs the stall,
 * aborts the worker conversation — which settles the step's generation
 * unanswered — and the step takes its normal failure path.
 */
export const STALL_TIMEOUT_MS = 1800000;

/**
 * Cadence of the stall watchdog's liveness check: the watchdog looks at the
 * last observed activity this often and compares the silence against
 * `STALL_TIMEOUT_MS`. Small enough to make the stall boundary sharp (a wedge is
 * detected within seconds of crossing it), large enough to cost nothing.
 */
export const PROGRESS_POLL_MS = 5000;

/**
 * Ceiling on one model request, wired into `HarnessSettings.stream.timeoutMs`
 * (pi-ai `ProviderRequestOptions.timeoutMs`, the HTTP request timeout the
 * provider/SDK applies). It is NOT a bound on the work: it is deliberately far
 * past any real request, and it exists only to defeat the hidden connect and
 * response-headers default the OpenAI SDK installs when the option is omitted —
 * `OpenAI.DEFAULT_TIMEOUT`, 600000 ms, so an omitted value is a 10-minute
 * first-byte bound that fails a healthy slow model.
 *
 * 2147483647 (the max signed 32-bit int, about 24.9 days) is the honest disable
 * value. The SDK arms the bound with `setTimeout`, so `Infinity` and `0` are
 * traps: Node clamps an over-large delay to 1 (firing immediately, aborting the
 * request at once), and `0` fires immediately too. At this ceiling a request is
 * bounded by nothing the runner controls — the stall watchdog is — while a
 * provider that accepts the connection and never answers still fails the
 * request at the ceiling and takes the normal failure path.
 */
export const STREAM_REQUEST_CEILING_MS = 2147483647;

/**
 * Interval of the liveness heartbeat a running worker tool publishes through
 * `api.details()`: while `run_command`, `read_file` or `write_file` executes, it
 * refreshes its `pi.live` tool slot with `"running: <ms> elapsed"` this often.
 * Without it a long container exec leaves no activity signal at all — the slot
 * is written once when the call starts — and the stall watchdog would call a
 * working step wedged. The heartbeat is unref'd, cleared when the call settles,
 * and its failures are swallowed: liveness must never break the call it reports.
 */
export const TOOL_HEARTBEAT_MS = 5000;

/**
 * Bound on the awaits inside `task_abort`. `abortTask()` joins the task's
 * active run invocation and `Conversation.abort()` resolves only once every
 * task it reached is terminal, so both block behind a wedged run. The tool
 * waits this long for them, then settles the job itself, and always answers
 * well inside the MCP client's own request timeout.
 */
export const DEFAULT_ABORT_GRACE_MS = 2000;

/**
 * Hard wall-clock bound on one container setup phase of a run invocation — the
 * spawn, the copy-in of the working tree, and the install. Every one of them
 * awaits a child-process promise that resolves only on process exit: the copy
 * is host `tar` piped into `podman exec -i tar -xf -`, so a target whose stdin
 * never closes never exits, and a podman that stops answering leaves the
 * invocation awaiting forever. A wedged setup call would otherwise park the job
 * at step 0 with no log line after `phase=spawn`, and no public pi-durable API
 * settles it. At this bound the phase logs `ok=false reason=timeout`, tears the
 * container down best-effort, and commits the job terminal `failed`, so the
 * whole task settles and a fresh submit starts from a clean slate.
 */
export const SETUP_PHASE_TIMEOUT_MS = 300000;

/**
 * Host paths excluded from the copy-in of a working tree into the container.
 * `node_modules` is rebuilt by the install step from the repo's pins; `.git`
 * is deliberately NOT excluded, so the container sees the real repo.
 */
export const DEFAULT_COPY_EXCLUDES: string[] = ["node_modules"];

/** Resolved deep-task wiring: model endpoint, worker model, liveness probe, container layout. */
export interface DeepTaskConstants {
  baseUrl: string;
  providerId: string;
  modelId: string;
  modelContextWindow: number;
  modelMaxTokens: number;
  probeHost: string;
  probePort: number;
  probeTimeoutMs: number;
  taskImage: string;
  workspace: string;
  containerPrefix: string;
}

/** A blank/absent value keeps the default; anything else wins. */
function readString(
  env: Record<string, string | undefined>,
  key: string,
  fallback: string,
): string {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  return trimmed === "" ? fallback : trimmed;
}

/** A non-numeric, non-finite, or non-positive value keeps the default. */
function readNumber(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

export function readConstants(
  env: Record<string, string | undefined> = process.env,
): DeepTaskConstants {
  return {
    baseUrl: readString(env, "BASE_URL", DEFAULT_BASE_URL),
    providerId: readString(env, "PROVIDER_ID", DEFAULT_PROVIDER_ID),
    modelId: readString(env, "MODEL_ID", DEFAULT_MODEL_ID),
    modelContextWindow: readNumber(env, "MODEL_CONTEXT_WINDOW", DEFAULT_MODEL_CONTEXT_WINDOW),
    modelMaxTokens: readNumber(env, "MODEL_MAX_TOKENS", DEFAULT_MODEL_MAX_TOKENS),
    probeHost: readString(env, "PROBE_HOST", DEFAULT_PROBE_HOST),
    probePort: readNumber(env, "PROBE_PORT", DEFAULT_PROBE_PORT),
    probeTimeoutMs: readNumber(env, "PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS),
    taskImage: readString(env, "TASK_IMAGE", DEFAULT_TASK_IMAGE),
    workspace: readString(env, "WORKSPACE", DEFAULT_WORKSPACE),
    containerPrefix: readString(env, "CONTAINER_PREFIX", DEFAULT_CONTAINER_PREFIX),
  };
}
