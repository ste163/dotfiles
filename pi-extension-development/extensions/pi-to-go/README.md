# pi-to-go

pi-to-go exposes a running pi session to a browser on the same LAN. Two pieces
do the work: the bridge (`index.ts`, loaded as a pi extension in `tui` and
`rpc` mode) and the api-hub (`api-hub/index.ts`, a plain node process pi
spawns when it needs one). The bridge keeps a JSONL connection to the hub over
a unix socket and forwards live state, deltas and replies; the hub owns the
HTTP surface, the static page and the SSE streams, and republishes everything
at one URL.

Nothing here is a product surface. It is a proof of concept: the wire is
stable, the page is one hand-written file, and the whole thing is reachable
from another device on the network. There is no authentication, no encryption
and no durability, by design (see [Known limits](#known-limits-pi-to-gomd-13)).

Default addresses are port `4599`, socket `~/.pi-to-go/api-hub.sock` and log
`~/.pi-to-go/logs/api-hub.log`. The bind address is the machine's LAN IPv4
(`en0`/`en1` by name, otherwise the first non-internal IPv4), never
`0.0.0.0`.

## Wire contract

Base URL: `http://<advertiseHost>:4599`.

| Method | Path                        | Purpose                                                                            |
| ------ | --------------------------- | ---------------------------------------------------------------------------------- |
| GET    | `/`                         | `web/index.html`                                                                   |
| GET    | `/web/*`                    | files under `web/`, MIME by extension, prefix-guarded, no directory listing        |
| GET    | `/api/health`               | liveness, uptime, bind address, advertised name, bridge count, client count, drops |
| GET    | `/api/harnesses`            | all connected harnesses                                                            |
| GET    | `/api/harness/<id>/history` | last `historyTurns` settled turns                                                  |
| GET    | `/api/harness/<id>/stream`  | SSE frames                                                                         |
| POST   | `/api/harness/<id>/chat`    | send text into the conversation                                                    |
| POST   | `/api/harness/<id>/abort`   | abort the active run                                                               |

An unknown harness id is `404` with the standard error body. The registry
prunes on socket close, so a dead harness is simply absent; there is no 503.
Anything that is not a route is `404` as text.

### Objects

```text
harness = {
  id,                              // 6 hex chars, stable for the pi process lifetime
  cwd,
  model: { provider, id } | null,  // ctx.model can be undefined
  thinking: string | null,         // ctx.thinkingLevel is optional
  idle, pending,
  blocked: boolean                 // pi is waiting on a terminal dialog
}

turn = {
  id,                              // assistant session entry id, unique per row
  at,                              // epoch ms
  userText,                        // empty on continuation rows
  assistantText,                   // text blocks joined with newlines, tailed to
                                   // viewTailChars, ends with an ellipsis when cut
  tools: [ { toolCallId, name, state: "running" | "ok" | "error" } ],
  stopped                          // "stop" | "aborted" | "error" | null
}
```

`model`, `thinking` and `blocked` are nullable because pi's own types say so:
`ctx.model` is `Model | undefined` and `ctx.thinkingLevel` is optional. Clients
must tolerate null.

`stopped` collapses pi's seven stop reasons to four outcomes: `length`,
`toolUse`, `deferred` and `pending` all become `null`, so "a normal tool-use
turn ended" is `null` and not a pseudo-outcome. `stopReason: "error"` carries
`errorMessage`. Both surfaces produce the same value for the same turn, because
`turn.id` is the assistant message entry id on the stream and in history.

### Responses

```text
GET /api/harnesses                 -> { protocol: "2", harnesses: [ harness ] }
GET /api/harness/<id>/history      -> { protocol: "2", turns: [ turn ] }
GET /api/health                    -> { protocol: "2", uptime, bindAddress,
                                        advertisedName, bridges, clients, drops }
POST /api/harness/<id>/chat        body { type: "auto" | "steer" | "followUp", message }
POST /api/harness/<id>/abort       body {}
success                            { ok: true }
failure                            { ok: false, code, error }
```

| code              | status | meaning                                                                                         |
| ----------------- | ------ | ----------------------------------------------------------------------------------------------- |
| `not_found`       | 404    | no such harness                                                                                 |
| `invalid_command` | 400    | body or guard failure: bad `type`, non-string `message`, wrong `Content-Type`, foreign `Origin` |
| `bridge_error`    | 502    | a bridge answered `ok: false`, or answered with a payload that cannot be used                   |
| `timeout`         | 504    | a bridge that did not answer within `requestTimeoutMs`                                          |

`busy` is never emitted by this project. `invalid_command` answers 400, except
the size guard: a body past the 64 KiB ceiling answers 413 with the same code.

`{ ok: true }` on `chat` is a handoff and nothing more. It means the text was
handed to pi, not that it was delivered and not that a turn ran: delivery has
no failure channel in pi, so a chat that pi refuses lands as an extension
error at the desk. A turn finishing is visible as the harness becoming `idle`
in a `state` frame.

`timeout` bounds the bridge, never the model. `chat` answers when
`pi.sendUserMessage` returns, so a provider that takes a minute to answer never
touches this timeout. `history` is a local session read and `abort` calls
`ctx.abort()`; both answer immediately.

### Request handling and guards

There is no schema layer: bodies are parsed with `JSON.parse` and the handler
checks only what it must.

- `Content-Type` must be `application/json` (parameters allowed). Anything else
  is `invalid_command`.
- `message` must be a string.
- `type` is one of `auto`, `steer`, `followUp`. Absence defaults to `auto`;
  presence validates, so a `type` that is present and unknown is
  `invalid_command`. Absence defaults, presence validates.
- `Origin`: a request with no `Origin` is accepted, and any `Origin` that is not
  one of the hub's own origins (`advertiseHost:port` and `bindAddress:port`) is
  rejected. The hostname comparison is case-insensitive, because a browser
  lowercases the `Origin` host: a page loaded from
  `http://Sams-MacBook-Pro.local:45199` sends `http://sams-macbook-pro.local:45199`
  and that is the hub's own origin. There are no CORS headers at all, on purpose.
- Size: a body over 64 KiB is never accumulated. The read stops at the ceiling, the
  request is destroyed, and the answer is 413 `invalid_command`. Nothing is
  forwarded, and an unbounded body never becomes an allocation in the hub's heap.

The harness lookup runs before these guards, so an unknown id answers `404`
before a body is ever examined. The guards are CSRF defence in depth (§7), not
authentication: there is none.

### Delivery semantics

| `type`     | Behaviour                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------- |
| `auto`     | always delivered as `steer`; pi re-checks streaming internally, so no check-then-call race can lose the message |
| `steer`    | queued, delivered after the current assistant turn finishes its tool calls                                      |
| `followUp` | queued, delivered after all tools settle                                                                        |

`deliverAs` is derived from `type` and is never accepted from the client. Any
text is valid; there are no keywords. While a harness is `blocked` on a
terminal dialog, a chat is queued as `steer` and delivered after the current
turn finishes, with the same handoff reply.

### Frames

Every frame carries `at`, epoch ms.

```text
{ type: "state",      at, payload: harness }
{ type: "turn_start", at }
{ type: "delta",      at, text }
{ type: "turn_end",   at, id, stopped }
{ type: "tool",       at, toolCallId, name, state }
{ type: "user",       at, text, origin, reqId? }
{ type: "keepalive",  at }
```

`turn_end.stopped` is `"stop" | "aborted" | "error" | null`: the assistant message's
`stopReason` through the same collapse rule history uses, so the live stream says why a
turn ended exactly as the settled row says it, and a normal tool-use turn ending prints
nothing.

A `user` frame is one user message pi consumed, emitted at pi's own delivery point —
pi removes a role-`user` `message_start` from its queue before emitting it. `origin` is
`"bridge"` when the bridge injected that exact message and `"local"` when it was typed
at the desk; `reqId` rides only on a bridge injection that came from an inbound chat the
hub forwarded. A `user` frame is control-plane: never coalesced, never batched, forwarded
unchanged, and delivered ahead of any `delta` of the turn it belongs to — an idle send
puts it before that run's `turn_start`, and a mid-run `steer` delivers it inside the
open turn, after a delta and before that turn's `turn_end`.

`delta.text` is the cumulative assistant text of the in-flight message, not a
chunk: the bridge sends the whole text each batch and the client replaces,
never appends. A pending coalesced delta batch is flushed before any
`turn_start`, `turn_end`, `tool` or `state` frame.

A stream opens with one `state` frame the hub sends from the harness object
cached at registration, with no bridge round-trip, then live frames. It carries
no history. `keepalive` is generated by the hub's single ticker every
`keepaliveMs` (15000 ms); a bridge never sends one. The bridge re-announces
`state` on each keepalive tick, so `idle`, `pending` and `blocked` self-heal
within one interval even when no pi event fires.

Stream response headers, flushed before the first frame:

```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

There is no sequence number, no event id, no replay and no gap detection.
Recovery is a page refresh. The keepalive watchdog (three intervals without a
frame, compared on `visibilitychange`) is client-side only.

State and history are separate mechanisms. `state` is live only; `history` is
past only, at most `historyTurns` rows, newest last. A turn in flight appears
only as `turn_start`, `delta` and `turn_end` frames, never in `history`.

### The bridge channel

HTTP is the client wire. This is the other one: JSONL over the unix socket, one
message per line, every message carrying `type`. Requests carry `reqId` and the
reply echoes it.

```text
bridge -> api-hub
  register   { id, pid, cwd, protocol, harness, reqId }
  state      { harness, drops }
  turn_start { at }
  delta      { at, text }
  tool       { at, toolCallId, name, state }
  turn_end   { at, id, stopped }
  user       { at, text, origin } | { at, text, origin, reqId }
  reply      { reqId, ok, data } | { reqId, ok: false, error }

api-hub -> bridge
  welcome    { protocol, bindAddress, advertisedName }
  history    { reqId }
  chat       { reqId, kind, message }
  abort      { reqId }
  clients    { count }
```

The chat line names the delivery kind `kind`, because `type` is the line tag on
every message on this channel. The HTTP body keeps its `type` field and the hub
maps it to `kind` when it forwards.

Registration is refused when `protocol` does not match, and the hub logs it: the hub
protocol is `"2"`, so a bridge registering with `"1"` is refused, the reason is logged
(`protocol mismatch: bridge <id> reported 1, hub protocol is 2 — registration refused`),
its socket is closed and that harness never appears in `/api/harnesses`. A
bridge is not published to `/api/harnesses` until `register` has been
processed, and `register` carries the first harness object so a published row
is never empty. `welcome` carries the addresses the hub actually bound, and the
bridge renders those rather than its own config guess.

`drops`, in every `state` message and in `/api/health`, is the hub's own SSE
drop counter plus the sum of what the connected bridges report: a wedged hub
costs a bridge frames, not memory.

The socket is `0600` inside a `0700` directory, same-uid trust, not network
reachable.

### Configuration

| Setting                                       | Default                                                          |
| --------------------------------------------- | ---------------------------------------------------------------- |
| `port`                                        | 4599 (the hub refuses to start when it is taken)                 |
| `bindHost`                                    | `en0`/`en1` by name, else first non-internal IPv4                |
| `advertiseHost`                               | `os.hostname()` with a trailing `.local` stripped, plus `.local` |
| `batchMs`                                     | 200 (`0` sends deltas verbatim)                                  |
| `keepaliveMs`                                 | 15000                                                            |
| `spawnWaitMs`                                 | 3000                                                             |
| `retryMs` / `backoffStartMs` / `backoffMaxMs` | 2000 / 5000 / 60000                                              |
| `graceMs`                                     | 30000 (the hub exits when no bridge is left)                     |
| `requestTimeoutMs`                            | 5000 (bounds the bridge, never the model)                        |
| `sseQueueFrames`                              | 1000                                                             |
| `historyTurns`                                | 40                                                               |
| `viewTailChars`                               | 800                                                              |
| `socketPath` / `logPath`                      | `~/.pi-to-go/api-hub.sock` / `~/.pi-to-go/logs/api-hub.log`      |
| `protocol`                                    | `"2"`                                                            |

Five environment variables override the paths and addresses, per instance:
`PI_TO_GO_PORT`, `PI_TO_GO_SOCKET`, `PI_TO_GO_LOG`, `PI_TO_GO_BIND_HOST` and
`PI_TO_GO_ADVERTISE_HOST`. They are read by the hub and by the bridge, so a
test run can point both at repo-local scratch and never touch a live hub. The
end-to-end driver uses exactly these.

`/pi-to-go` (a pi command) reports the harness id, both hub addresses, bridge
status, the api-hub failure reason when one is recorded, the per-harness client
count and the bridge's drops. The footer shows the harness id, the hub URL and
the client count, and is written only when pi has a UI.

### The page

`web/index.html` is served at `/` and at `/web/index.html`, same-origin,
`no-store`. It is one hand-written file: no CSS, no framework, no build step,
no external asset. It lists harnesses with id and cwd, opens the stream of the
row you click by assigning the id to a variable (no navigation, no query
string), renders the selected harness and its history as JSON, appends incoming
stream frames as text, and has one text input with Send and Abort. It exists to
prove the backend from a remote device.

## curl examples

Replace `192.168.4.49` with the hub's bind address. These are real exchanges
against a scratch hub; the empty harness list is what a hub with no bridge
attached reports.

Liveness, and the counters that show the bridge and stream counts:

```sh
curl -s http://192.168.4.49:45199/api/health
{"protocol":"2","uptime":1966,"bindAddress":"192.168.4.49","advertisedName":"192.168.4.49","bridges":0,"clients":0,"drops":0}
```

Discovery, live state for every connected harness:

```sh
curl -s http://192.168.4.49:45199/api/harnesses
{"protocol":"2","harnesses":[]}
```

Chat with a known harness id. `Content-Type: application/json` is required and
`Origin` must be the hub's own origin (or absent):

```sh
curl -s -X POST \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://192.168.4.49:45199' \
  -d '{"type":"auto","message":"Say hello in three words."}' \
  http://192.168.4.49:45199/api/harness/f7bbfe/chat
{"ok":true}
```

`{ok:true}` is the handoff. The turn arrives on the stream.

Steer mid-run, queue a follow-up, abort, and read settled turns:

```sh
curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: http://192.168.4.49:45199' \
  -d '{"type":"steer","message":"Make it about mountains instead."}' \
  http://192.168.4.49:45199/api/harness/f7bbfe/chat
curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: http://192.168.4.49:45199' \
  -d '{"type":"followUp","message":"And then one line of summary."}' \
  http://192.168.4.49:45199/api/harness/f7bbfe/chat
curl -s -X POST -H 'Content-Type: application/json' -H 'Origin: http://192.168.4.49:45199' \
  -d '{}' \
  http://192.168.4.49:45199/api/harness/f7bbfe/abort
curl -s http://192.168.4.49:45199/api/harness/f7bbfe/history
```

The stream is an SSE read; `-N` keeps curl unbuffered:

```sh
curl -N http://192.168.4.49:45199/api/harness/f7bbfe/stream
data: {"type":"state","at":1781208000000,"payload":{"id":"f7bbfe", ... }}

data: {"type":"user","at":1781208003000,"text":"Say hello in three words.","origin":"bridge","reqId":"r1"}

data: {"type":"turn_start","at":1781208003100}

data: {"type":"delta","at":1781208004800,"text":"Hello there, friend."}

data: {"type":"turn_end","at":1781208005200,"id":"b6784f72","stopped":"stop"}

data: {"type":"keepalive","at":1781208015001}
```

The `user` frame above is pi's own frame for the chat this curl run posted: it carries
`origin: "bridge"` and the hub's `reqId`, and it arrives before that run's `turn_start`
and before its first `delta`.

Failures. An unknown harness id is `404` and it wins over every body check, so
the guards below only bite on a known id:

```sh
curl -s -w '\n%{http_code}\n' -X POST \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://192.168.4.49:45199' \
  -d '{"type":"auto","message":"hi"}' \
  http://192.168.4.49:45199/api/harness/abcdef/chat
{"ok":false,"code":"not_found","error":"no such harness"}
404
```

```sh
curl -s http://192.168.4.49:45199/nope
not found
404
```

A page on some other origin is rejected with `invalid_command` at 400 by the
`Origin` guard, and a body that is not `application/json` is rejected the same
way. A harness whose event loop is wedged (for example a pi process stopped
with `SIGSTOP`) answers forwarded requests with `504` after `requestTimeoutMs`:

```sh
curl -s -w '\n%{http_code}\n' http://192.168.4.49:45199/api/harness/f7bbfe/history
{"ok":false,"code":"timeout","error":"the harness did not answer"}
504
```

Past the 64 KiB body ceiling the hub stops reading, destroys the request and
answers the size guard's `invalid_command` at 413, with nothing forwarded (the
harness lookup runs first, so `<id>` must be a known harness for the guard to be
reached):

```sh
curl -s -w '\n%{http_code}\n' -X POST \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://192.168.4.49:45199' \
  --data-binary @over-64k.json \
  http://192.168.4.49:45199/api/harness/f7bbfe/chat
{"ok":false,"code":"invalid_command","error":"body is over 65536 bytes"}
413
```

To run the hub against scratch paths instead of `~/.pi-to-go/`:

```sh
PI_TO_GO_PORT=45199 \
PI_TO_GO_SOCKET="$PWD/.pi-to-go-e2e/run/api-hub.sock" \
PI_TO_GO_LOG="$PWD/.pi-to-go-e2e/run/logs/api-hub.log" \
PI_TO_GO_BIND_HOST=192.168.4.49 \
PI_TO_GO_ADVERTISE_HOST=192.168.4.49 \
node extensions/pi-to-go/api-hub/index.ts
```

## Known limits (`pi-to-go.md` §13)

1. No remote approvals. TUI dialogs are terminal-only. The client sees that pi
   is waiting, never the answer path: only the terminal can answer.
2. `abort` stops the active run and the bash of that turn. Queued steering and
   follow-up messages can keep the harness running; pi's RPC has `clear_queue`
   and the extension API documents no equivalent.
3. `blocked` is proven in RPC-mode e2e with a fixture dialog. The `ui_prompt`
   wrapper is the same one the real permission system uses, so TUI parity is
   documented behaviour, kept honest by a manual acceptance check.
4. Historical turns report no tool durations. Excluding them is a scope choice.
5. Single-interface bind: a device on another subnet sees nothing. The bind
   address follows DHCP; only the advertised `.local` name is stable.
6. No durability. pi quits, the api-hub exits within its grace window, the port
   closes.
7. One session per harness. This API cannot create, list, switch, fork or
   resume sessions.
8. No fan-out coordination. Steering is additive text into one conversation and
   the desk keyboard always wins.
9. No recovery protocol. A client that misses frames shows stale or partial
   content until the page is refreshed. A wedged hub costs a bridge its
   outbound queue instead, and the drops are counted in `/api/health`.
10. A turn that settles between the `/history` read and the stream open is
    absent from both, so it stays missing until a refresh. The window is
    milliseconds. A turn already in flight at stream open loses its pre-open
    deltas and `turn_start` carries no id, so that case stays refresh-only.
11. Unencrypted LAN HTTP with no authentication. PoC only: anyone who joins the
    Wi-Fi is inside, traffic is unencrypted, and there is no revocation beyond
    killing pi.
12. An api-hub restart resets every open stream. `EventSource` treats a
    connection reset as retryable and recovers on its own; a `404` (the harness
    pruned, its id gone) is permanent and stops retrying, which is the refresh
    case.
13. An HTTP request to a `.local` name costs about five seconds on this network
    (5.07s, 5.17s, 5.22s for `curl http://steamdeck.local:8080/v1/models`)
    while the same host answers immediately at `192.168.4.32:8080`. The
    bookmark is the name; the address is the fallback; e2e uses the address.
14. Messages injected into context by other extensions (`CustomMessageEntry`)
    are not conversation entries and never appear in history.

The api-hub is a single point of failure for remote access, and a dropped SSE
frame is invisible until a refresh.

## End-to-end run

`npm run e2e:pi-to-go` (from `pi-extension-development`) runs
`extensions/pi-to-go/e2e/run.mjs`: plain node, no dependency, a script and not
a spec. It is the real gate for this PoC and it takes about two and a quarter
minutes.

```sh
cd pi-extension-development
npm run e2e:pi-to-go          # exit 0, ending with a PASS line
timeout 700 node extensions/pi-to-go/e2e/run.mjs   # same thing, with a wall-clock backstop
```

The run needs the local model provider. It proves the provider is reachable
first, with `GET http://192.168.4.32:8080/v1/models`, and fails immediately and
loudly when it is not: nothing is gated, skipped or softened.

What it sets up, all of it inside the gitignored
`pi-extension-development/.pi-to-go-e2e/`:

- a scratch port (`45199`, asserted free before anything binds it, deliberately
  not the `4599` default), and the five `PI_TO_GO_*` overrides on the api-hub
  and on every pi child, so nothing touches `~/.pi-to-go/` and nothing touches
  a live hub;
- a scratch `--agent-dir` with a `models.json` declaring the steambox provider
  at `http://192.168.4.32:8080/v1` (the address, never the `.local` name) with
  the `"apiKey": "local"` dummy from the real file, and a scratch `--session-dir`
  per child;
- real `pi --mode rpc` harnesses, started with `--no-extensions` plus
  `-e extensions/pi-to-go`, plus `test-fixtures/ask-dialog.ts` where the blocked
  leg needs it;
- the driver speaks the RPC line protocol over each child's stdio and answers
  blocking `extension_ui_request` lines (`select`, `input`) with the matching
  `extension_ui_response`; fire-and-forget lines are recorded and read only
  where an assertion reads them.

What it proves, in order: the page is served at `/` and `/web/index.html`, the
harness endpoint answers, two bridged rpc harnesses appear in discovery with
live state and footers, a stream opens with a `state` frame and then keepalive
cadence at the 15 s interval, `history` returns settled turns only and never the
in-flight turn, a chat produces `turn_start`, `delta`, `turn_end` and
`agent_settled` with the harness going idle, a mid-run steer continues the delta
stream into a new turn, an abort leaves the harness idle and accepting the next
prompt, the fixture's `ctx.ui.select` reports `blocked` and then cleared, killing
a harness drops it from discovery while the survivor keeps streaming, killing a
harness closes that harness's open stream, the per-harness client count reaches
the bridge as `1` and returns to `0`, killing the api-hub makes a bridge respawn
it and re-register with no error toast, the hub exits on its grace window at
zero bridges, occupying the port reports its reason (`EADDRINUSE`) in the hub log,
and a `SIGSTOP`ped harness answers a forwarded request with `504 timeout` and
recovers on `SIGCONT`.

The driver prints every assertion as it passes with a wall-clock stamp, and
prints a final line with the assertion count and the total seconds:

```text
ok   34  15-sigcont-brings-the-harness-back  @129.6s (SIGCONT on pid 38153; GET history -> 200)
cleanup: 0 untracked api-hub candidates, 0 killed ()
cleanup: 7 processes started, 0 still alive
cleanup: scratch tree emptied (.../.pi-to-go-e2e present: false)
PASS 34 assertions in 133.7 seconds
```

Reading a run: the whole output is appended synchronously to
`pi-extension-development/.e2e-latest.log` (gitignored by the `*.log` rule in
`pi-extension-development/.gitignore`), outside the scratch tree the driver
empties when it starts, so a failed run always leaves a readable log. A failed
run also keeps the scratch tree for inspection, prints the frames, footers,
toasts, stderr tails and hub log tails of everything it watched, and exits 1 by
itself within seconds of the first failed assertion. Every wait has a timeout,
and every process the run started — plus the detached api-hub processes its
bridges spawned — is killed on every exit path, including a thrown assertion, a
signal, and a run that runs out of wall clock.
