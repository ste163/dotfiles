# pi-to-go — build plan

Status: design final, implementation not started.
Scope: proof of concept. One laptop running pi harnesses, one client viewing one
harness at a time over the LAN. Backend plus a single debug page.

## 1. Goal

Give a client a stable URL that shows what a running pi harness is doing and lets
the owner type into the conversation and abort a runaway run. The desk terminal
stays authoritative. The remote client is a second view of the same live session.

The payload is the assistant's text. Tools are an activity light: name and state.
The client has no knowledge of pi's session files, session ids, entries, or event
schema.

Non-goals: remote approvals, authentication, encryption, WAN access, multi-client
coordination, session switching, a real UI, durable job monitoring, tool output,
tool arguments, historical tool durations.

## 2. Architecture

```text
client --HTTP+SSE--> api-hub (one Node process, port 4599, LAN bind, stable URL)
                      ^ unix socket + JSONL, one connection per harness
                      |
   pi harness A ------+   bridge = extension inside pi: probes the api-hub, spawns
   pi harness B ------+   it if absent, streams events, executes commands
   pi harness C ------+
```

Three rules define the system.

1. One pi process is one live session. The harness is the unit of addressing and
   the harness is the session. This API cannot create, list, switch, fork, or
   resume sessions.
2. The api-hub is a separate process, never part of a pi process. The stable URL must
   be owned by a process that outlives any single harness.
3. The bridge is an extension inside pi using only pi's public API. It never
   patches pi, never writes session files, never contacts a provider.

The owner runs one harness on screen at a time. The client holds one SSE stream
per tab and closes it before switching harness.

The wire contract (§3) carries one protocol tag, `PROTOCOL = "2"`. It is bumped from
`"1"` by C11 because the frame set changed — the `user` frame arrived and `turn_end`
gained `stopped` — and a bridge reporting any other tag is refused at registration
(§3, §5): a client and a hub only ever speak the frame set they both validate against.

### API-hub lifecycle

```text
open first pi   probe the unix socket, nothing answers, spawn a detached api-hub,
                api-hub binds 4599, bridge connects; connecting cancels any grace
open more pi    probe succeeds, connect; no second api-hub ever exists
close one pi    that bridge disconnects; api-hub stays while others are connected
close all pi    bridge count reaches zero, api-hub exits after a 30s grace window
api-hub dies        first bridge to notice respawns it on its next retry tick
pi killed -9    bridge socket dies; api-hub exits after the same grace window
session_shutdown closes that bridge connection; the extension never kills the api-hub
```

Lifecycle is "last bridge standing" plus grace, so restarting one harness in a row
does not tear the api-hub down and rebind the port.

Single instance is enforced by the bind itself: a second api-hub racing to start fails
with `EADDRINUSE` and exits loudly, and the losing bridge simply connects to the
winner. A socket probe decides whether to spawn at all.

### Spawning and failure reporting

The api-hub is spawned detached with `stdio: "ignore"`, so it outlives a pi exit. It
writes its own log to `logPath`. The bridge holds the child handle until the hub's
`register` arrives or the first backoff tick fires, whichever comes first — a hub
that binds slower than `spawnWaitMs` must not be reported dead — and then calls
`unref()`.

On success it notifies once per pi start:

```text
pi-to-go ready at http://<advertiseHost>:<port>
```

On failure, in this order:

1. Re-probe the socket. If a api-hub is now up — a sibling bridge won the bind race —
   connect silently and show no error. This is the common case when the api-hub dies
   with several harnesses open.
2. Otherwise read the post-spawn window of `logPath` for the reason — a persistent
   log must never quote a previous run's failure — and notify:
   `pi-to-go: api-hub failed — <reason>`. The toast fires once per distinct reason,
   not on every backoff tick, and resets on recovery.
3. Back off before the next attempt: `backoffStartMs`, doubling to
   `backoffMaxMs`, reset on a successful connect. Without this, a api-hub that
   crash-loops for a bad config is respawned by every bridged pi every
   `retryMs`, forever.

A taken port therefore shows up in the TUI at startup instead of producing a pi
that looks perfectly healthy with no bridge, and a routine api-hub restart shows
nothing at all.

### Addressing

The api-hub binds an address, not a name. `listen(port, "host.local")` resolves at
bind time and on macOS that is unpredictable, so the bind address prefers `en0`/`en1`
by interface name, then the first non-internal IPv4 from `os.networkInterfaces()`
— its key order is unsorted and vmnet/utun can precede the real NIC — with
`bindHost` as an override.
With no such address the api-hub exits with the reason `no lan address`.

The advertised name strips a trailing `.local` from `os.hostname()` before
appending — on macOS `os.hostname()` is already `Sams-MacBook-Pro.local`, and blind
concatenation yields `Sams-MacBook-Pro.local.local`, which mDNS never resolves.
(`scutil --get LocalHostName` is the darwin alternative; the strip rule needs no
subprocess.) `advertiseHost` wins when set. At startup the bridge resolves the
advertised name once, IPv4 family, and notifies only when it does not resolve at
all. macOS answers a host's own `.local` name with `127.0.0.1` — `ping -c1
Sams-MacBook-Pro.local` resolves to 127.0.0.1 — so loopback counts as resolution
success, and a check comparing only against the bind address fires a notification
on every start on the laptop itself. Name resolution is fast on this network,
and the IPv4-family lookup the bridge performs is cheap. The seconds belong to
the HTTP request by name: three `curl http://steamdeck.local:8080/v1/models`
runs took 5.07s, 5.17s and 5.22s, while the same request to
`http://192.168.4.32:8080/v1/models` answers immediately. The part that times
out is the IPv6 probe for a remote `.local` name. The bookmark
survives a DHCP lease change even though the bind address does not.

### Harness identity

A harness id is six hex characters generated by the bridge at startup, held on
`globalThis` so a `/reload` — which re-runs the factory with fresh module state —
does not reshuffle it, and stable for the life of the pi process, so a api-hub
restart does not change it. It is opaque to the client, shown in the footer, and
used to address everything under `/api/harness/<id>/`. Two harnesses in one
directory are simply two different ids.

## 3. Wire contract

Base URL: `http://<advertiseHost>:4599`

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/` | `web/index.html` |
| GET | `/web/*` | files under `web/` |
| GET | `/api/health` | liveness, uptime, bind address, advertised name, bridge count, client count, drops |
| GET | `/api/harnesses` | all connected harnesses |
| GET | `/api/harness/<id>/history` | last `historyTurns` settled turns |
| GET | `/api/harness/<id>/stream` | SSE frames |
| POST | `/api/harness/<id>/chat` | send text into the conversation |
| POST | `/api/harness/<id>/abort` | abort the active run |

An unknown harness id returns 404 with the standard error body. The registry prunes
on socket close, so a dead harness is simply absent; there is no 503 path.

### Objects

```text
harness = {
  id,                               // 6 hex chars, from the bridge, stable
                                    // for the pi process lifetime
  cwd,
  model: { provider, id } | null,   // ctx.model can be undefined
  thinking: string | null,          // ctx.thinkingLevel is optional
  idle, pending,
  blocked: boolean                  // pi is waiting on a terminal dialog
}

turn = {
  id,                               // assistant session entry id, unique per row
  at,                               // epoch ms; history rows convert from the
                                    // ISO session-entry timestamp
  userText,                         // empty on continuation rows; several steers
                                    // before one reply concatenate with newlines
  assistantText,                    // text blocks of the assistant message
                                    // concatenated in contentIndex order and
                                    // joined with newlines — one assistant
                                    // message is a block array of TextContent |
                                    // ThinkingContent | ToolCall, and thinking
                                    // and tool-call blocks are dropped — then
                                    // tailed to viewTailChars, ends with an
                                    // ellipsis when it was cut
  tools: [ { toolCallId, name, state: "running"|"ok"|"error" } ],
  stopped,                          // "stop" | "aborted" | "error" | null. pi's
                                    // StopReason has seven values; length, toolUse,
                                    // deferred and pending collapse to null, so
                                    // "a normal tool-use turn ended" is null, not a
                                    // pseudo-outcome. From AssistantMessage.stopReason
                                    // and errorMessage.
}

GET /api/harnesses  -> { protocol: "2", harnesses: [ harness ] }
GET /api/harness/<id>/history -> { protocol: "2", turns: [ turn ] }
GET /api/health      -> { protocol: "2", uptime, bindAddress, advertisedName,
                          bridges, clients, drops }

POST /api/harness/<id>/chat
  body: { type: "auto"|"steer"|"followUp", message }
  ok:   { ok: true }
POST /api/harness/<id>/abort
  ok:   { ok: true }
failure: { ok: false, code, error }
  codes: not_found | invalid_command | busy | bridge_error | timeout
  status: 404        | 400             | 502   | 502          | 504
```

`model`, `thinking`, and `blocked` follow what TypeScript says: `ctx.model` is
`Model | undefined` and `ctx.thinkingLevel` is optional, so those fields are
nullable and the client must tolerate null.

A turn carries why it ended. `stopped` is `AssistantMessage.stopReason`, and
`stopReason: "error"` carries the `errorMessage`; an aborted run and a provider
error must not render as a finished reply. `stopReason` supplies it on the stream
side and the same value is read from the assistant entry in history, so both
surfaces produce the same value.

`{ok:true}` is the handoff and nothing more: it never means the message was
delivered or a turn ran, and the delivery outcome is visible at the desk. `busy`
is never emitted by this project. `bridge_error` (502) is emitted by the api-hub
when a bridge answers a forwarded request with `ok: false`, which is an explicit
bridge-side refusal, and on a bridge answer whose payload cannot be used; `timeout`
(504) is reserved for a bridge that did not answer at all. Neither code reports
delivery: `pi.sendUserMessage` has no failure channel, so a chat handoff answers
`{ok:true}` and a delivery failure surfaces at the desk.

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
  turn_end   { at, id }
  reply      { reqId, ok, data } | { reqId, ok: false, error }

api-hub -> bridge
  welcome    { protocol, bindAddress, advertisedName }
  history    { reqId }
  chat       { reqId, kind, message }
  abort      { reqId }
  clients    { count }
```

The chat line names the delivery kind `kind`, because `type` is the line tag on
every message on this channel and one field cannot be both. The client-facing HTTP
body keeps its `type` field; the hub maps `type` to `kind` when it forwards.

The bridge reports its outbound-queue drop count in every `state` message, so a
wedged hub costs the bridge frames and not memory, and the count reaches
`/api/health`: `drops` is the hub's own SSE drop counter plus the sum of the counts
the connected bridges report.

Registration is refused when `protocol` does not match, and the api-hub logs it: the
hub protocol is `"2"`, so a bridge reporting `"1"` is refused, the refusal is logged,
the socket is closed and that harness never appears in `/api/harnesses`. A
bridge is not published to `/api/harnesses` until `register` has been processed,
and `register` carries the first harness object so a row is never empty.

`keepalive` is api-hub-generated only. The bridge never sends one; it reaches the
client from the api-hub's single ticker, never from the bridge.

`welcome` carries the addresses the hub actually bound, and the bridge renders
those — never its own config guess, which a `bindHost` override would make wrong.

`delta.text` is the cumulative assistant text of the in-flight message, not a
chunk: the bridge sends the whole text each batch and the client replaces, never
appends. `MessageUpdateEvent` also carries thinking and tool-call deltas; the
bridge drops those.

### Request handling

There is no runtime schema layer. Bodies are typed as TypeScript types and parsed
with `JSON.parse`. The handler checks what it must to avoid throwing into pi:
the request must arrive as `Content-Type: application/json` (the CSRF story in §7
depends on this), `message` must be a string, and `type` must be one of the three
accepted values. A chat body with no `type` field defaults to `auto`; a `type`
that is present and is not one of the three accepted values is `invalid_command`.
Absence defaults, presence validates. Anything else is `invalid_command` with a
400. Nothing more.

Requests that forward to a bridge are bounded by `requestTimeoutMs`. No reply in
that window means the bridge's event loop is blocked, which means pi is wedged, and
the client gets a 504 with code `timeout` instead of a spinner that never stops.

`pi.sendUserMessage` returns void and pi binds it fire-and-forget, routing its
rejections to a desk-side extension error (`agent-session.js:2910-2916`). No model
selected, no provider auth, and a missing `deliverAs` during a run all land as
extension errors at the desk. The bridge's call cannot throw.

This bounds the bridge only, never the model. `chat` answers when
`pi.sendUserMessage` returns — a handoff, not an enqueue and not a delivery; the
turn then runs for as long as it runs and arrives as deltas. A cloud provider
taking a minute to answer never reaches this timeout. `history` is a local session
read and `abort` calls `ctx.abort()`, both immediate.

### State and history are separate mechanisms

`state` is live only. `history` is past only. Nothing appears in both.

- `history` returns settled turns only, at most `historyTurns`, newest last.
- A turn in flight is never in `history`. It exists only as `turn_start`, `delta`,
  and `turn_end` frames.
- `stream` opens with a single `state` frame sent by the hub from the harness
  object cached at register — no bridge round-trip — then live frames. It carries
  no history.
- The bridge re-announces `state` for every harness on each `keepaliveMs` tick.
  `idle`, `pending` and `blocked` are read from `ctx` at that moment, so a value
  that changed with no pi event self-heals within one interval. Keepalive frames
  stay api-hub-generated only; the state frames are the bridge's.

Client sequence: fetch `/history`, then open `/stream`. History is read once per
page load; the stream keeps it current from that point on. A turn that settles in
the window between the history read and the stream open is missing until the page
is refreshed. This is accepted; see known limits.

`turn.id` is carried from the start so that the documented fix for that window is a
client-side merge rather than a protocol change.

A turn means the same thing on both surfaces: one assistant message and its tool
executions, which is pi's own turn. A prompt that drives three tool rounds produces
three turns. `userText` is filled on the first row after a user message and empty on
continuation rows.

### Frames

Every frame carries `at`, epoch ms.

```text
{ type: "state",     at, payload: harness }
{ type: "turn_start",at }
{ type: "delta",     at, text }
{ type: "turn_end",  at, id, stopped }
{ type: "tool",      at, toolCallId, name, state }
{ type: "user",      at, text, origin, reqId? }
{ type: "keepalive", at }
```

`turn_end.stopped` is the collapsed `stopReason` of the turn's assistant message —
`"stop" | "aborted" | "error" | null` — the same value history carries, so the live
stream says why a turn ended the way the settled row already says (`length`, `toolUse`,
`deferred` and `pending` collapse to null). The fallback close of an open turn carries
`stopped: null`.

A `user` frame is one user message pi consumed, emitted at pi's own delivery point
(§4). `origin` is `"bridge"` when the bridge injected that exact message and `"local"`
when it was typed at the desk; `reqId` rides only on a bridge injection that came from
an inbound chat the hub forwarded, so the tab that sent it can mark its own send. A
`user` frame is control-plane: never coalesced, never batched, forwarded exactly as it
arrived, and delivered ahead of any `delta` of the turn it belongs to.

There is no sequence number, no event id, no replay, and no gap detection. Recovery
is a page refresh.

Stream response headers:

```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

Headers are flushed immediately on open, before the first frame.

### pi event to frame mapping

| pi event | frame | notes |
| --- | --- | --- |
| `session_start` | `state` | rebuild the harness object, re-announce |
| `session_info_changed` | `state` | name only; the harness object has no name field, so this re-announces unchanged state |
| `model_select` | `state` | rebuild the model field |
| `thinking_level_select` | `state` | rebuild the thinking field |
| `agent_start` | `state` | `idle` false |
| `agent_settled` | `state` | `idle` true |
| `ui_prompt_start` | `state` | `blocked` true |
| `ui_prompt_end` | `state` | `blocked` false |
| `turn_start` | `turn_start` | no payload |
| `message_update` | `delta` | assistant text only, coalesced; accumulated from `assistantMessageEvent.partial` per `contentIndex`, text blocks joined with newlines; `text_delta` carries a chunk and a partial, never a cumulative field |
| `tool_execution_start` | `tool` | `state: "running"` |
| `tool_execution_end` | `tool` | `state: ok` or `error` |
| `turn_end` | `turn_end` | `id` = `messageEntryId`; `stopped` from the assistant message's `stopReason` through `view.ts`'s collapse rule; when pi cannot resolve the id it skips the event and reports an extension error — the bridge then closes the open turn itself on the next `turn_start` or `agent_settled`, and that fallback close carries `stopped: null` |
| `agent_end` | none | changes no field |
| `message_start` | role-conditional | role `user` → `user` frame (`origin` `"bridge"` for bridge-injected text, with the inbound chat's `reqId`, else `"local"`); role `assistant` and role `toolResult` → no frame. pi removes the message from its queue before emitting, so this is pi's delivery point; control-plane: never coalesced, delivered in order ahead of that turn's deltas |
| `message_end` | none | `turn_end` covers it |
| `tool_execution_update` | none | partial tool output is not exposed |
| `agent_before_settle` | not handled | |

A run is `agent_start` → (`turn_start` → deltas → tools → `turn_end`)* →
`agent_end` → `agent_settled`. Tools execute inside a turn, which is why
`TurnEndEvent` carries `toolResults`.

Three rules fall out of this.

1. `idle` flips at `agent_start` and `agent_settled`, never at `agent_end`.
   Retries, compaction, and queued continuations can still run after `agent_end`.
   `agent_settled` is emitted in the `finally` of the run
   (`agent-session.js:1552-1557`). A run that fails during preparation clears
   activity without emitting `agent_settled` while `agent_start` has not fired yet
   (`agent-session.js:1514-1520`, `:975-977`), so no stale busy state exists.
2. `turn.id` is the assistant message entry id. `TurnEndEvent.messageEntryId`
   supplies it on the stream, and history derives the same value from the assistant
   entry it reads, so both sides produce an identical key for free. `turn_start`
   carries no id because none exists at that moment.
3. A pending coalesced `delta` batch is flushed before any `turn_start`, `turn_end`,
   `tool`, or `state` frame. Otherwise text arrives after its turn closed or before
   its turn opened.

### Recovery

There is no server-side recovery mechanism, no replay, no cursors, and no
per-client server state. Reloading the client re-fetches `/api/harnesses` and
`/api/harness/<id>/history` and reopens the stream, which is a complete resync. Any
reconnect of the stream is likewise a complete resync. The owner refreshes the page
when in doubt.

A keepalive watchdog exists for one case: a half-open TCP connection, where the
laptop's Wi-Fi drops without a reset and `EventSource` fires no error. The client
closes and reopens the stream when `now - lastFrameAt` exceeds three keepalive
intervals. The interval is compared on `visibilitychange`, not trusted as a live
timer, because background tabs throttle timers. Both the multiplier and the
comparison live in the client; they are not server config.

### Static serving

```text
GET /          -> web/index.html (no-store)
GET /web/<f>   -> web/<f>, MIME by extension, prefix-guarded, no directory listing
GET /api/*     -> JSON and SSE
anything else  -> 404 text
```

Path guard: `decodeURIComponent`, `path.resolve(WEB_ROOT, rel)`, assert the result
is `WEB_ROOT` or starts with `WEB_ROOT + path.sep`, reject `%00`. MIME map covers
`.html .js .mjs .css .json .svg .png .ico .woff2 .map`; unknown extensions are
`application/octet-stream`. `WEB_ROOT` is fixed next to the extension, not
configurable.

`web/index.html` is a single hand-written page: no CSS, no framework, no build
step. It lists harnesses from `/api/harnesses` with their id and cwd, renders the
selected harness and its `/history` as JSON, appends incoming stream frames as text,
and offers a text input with Send and Abort buttons. Selection is a click on a row
that assigns the id to a variable and opens that stream; no navigation, no query
string. It exists to prove the backend from a remote device, not to be a product.

## 4. Delivery semantics

`type` selects delivery and defaults to `auto`.

| Type | Behaviour |
| --- | --- |
| `auto` | always delivered as `steer`; pi re-checks streaming internally, so no check-then-call race can lose the message |
| `steer` | queued, delivered after the current assistant turn finishes its tool calls |
| `followUp` | queued, delivered after all tools settle |

`deliverAs` is derived from `type` and never accepted from the client. It is
required while streaming; sending without it during a run is an extension error
reported at the desk. Any text is valid: "continue", "stop that is wrong", "use
the sqlite file". There are no keywords and no command surface beyond text.

While the harness is `blocked` on a terminal dialog, a chat is queued as `steer`
and delivered after the current turn finishes; it is never rejected, and the reply
is the same handoff.

A successful reply means the message was handed off, not that the agent finished.
`pi.sendUserMessage` never throws into the bridge and never reports delivery, so
every accepted chat answers `{ok:true}` and `busy` is not emitted. A turn's
completion signal is `agent_settled`, surfaced as the harness becoming `idle` in a
`state` frame.

`user` frames arrive at pi's own delivery point, not at the page's and not at the
bridge's handoff. pi removes a role-`user` `message_start` from its queue and emits it
before the turn that consumes it (`agent-session.js:801-803`), so an idle send puts the
`user` frame on the stream before that run's `turn_start`, and a mid-run `steer`
injection is delivered inside the turn that follows the in-flight turn's `turn_end`
(`pi-agent-core/dist/agent-loop.js:191,118,122`) — after a `delta`, before that turn's
`turn_end`. No client invents transcript state: the page renders frames and history
only, so the queue's delivery order is the page's order.

## 5. API-hub design

Node built-ins only: `node:http`, `node:net`, `node:fs`, `node:path`, `node:os`.

Responsibilities:

- unix socket server for bridges in a `0700` directory, chmod'd `0600` explicitly
  after `listen` — Node's default socket mode is laxer
- startup sequence: bind the TCP port first, then connect-probe the socket path —
  a stale file left by a killed hub makes `listen` fail with `EADDRINUSE`; unlink
  when the probe is refused, then bind the socket, then chmod
- in-memory bridge registry: id, pid, cwd, socket, last harness object, protocol
- HTTP and SSE for clients, bound to the resolved LAN address
- static handler for `web/`
- address-to-bridge routing, request/response correlation by id
- POST guards before any forwarding: `Content-Type: application/json`, `message` a
  string, `type` one of the three accepted values, and an `Origin` that is absent
  or equal to `advertiseHost:port` or `bindAddress:port`. A failure is
  `invalid_command` with a 400 and never reaches a bridge.
- per-client SSE writer with a bounded queue of `sseQueueFrames`, drop-oldest,
  silent, with a counter
- one global keepalive ticker writing to all live streams; the bridge never emits a
  keepalive, so there is exactly one source
- SSE fan-out, the keepalive ticker, and the backoff loop use `Promise.all` or
  recursion — `no-await-in-loop` is a lint error in this repo
- close a client's SSE stream the moment its bridge disconnects, so the client sees
  an error and retries instead of watching a stream that stays open and never moves
- grace exit at zero bridges, cancelled by any incoming bridge connection
- refuse to start when the port is taken, exit nonzero with the reason in the log
- refuse to start when no non-loopback IPv4 exists, logging `no lan address`
- handshake: the bridge announces the protocol tag; mismatch fails closed and logs
- push `{ type: "clients", count }` to a bridge on registration and whenever the
  number of streams subscribed to that harness changes
- logs to `~/.pi-to-go/logs/api-hub.log`

The api-hub imports no pi module. It is a router plus a file server.

A bridge is not published to `/api/harnesses` until its registration frame, which
carries the initial harness object, has been processed. A row never appears empty.

The bridge to api-hub socket never blocks the event loop, but a wedged hub makes
the bridge's writes queue unboundedly in pi's heap: `write()` returns false past the
high-water mark and Node buffers the rest. The bridge caps its outbound queue and
drops oldest frames with a counter, so a stalled hub costs frames, never memory.
The api-hub to client SSE path is the second drop point. Drops from both are
counted, and `/api/health` reports one `drops` number: the hub's SSE counter plus
the sum of the counts the bridges carry in their `state` messages. The hub's SSE
writer stops handing frames to the socket the moment `write()` returns false, and
resumes on the response's `drain` event, so a client that recovers keeps receiving
frames. The affected client eventually shows stale or partial content until it
refreshes.

## 6. Bridge design

Mode gate: active when `ctx.mode` is `"tui"` or `"rpc"`; inactive for `"json"` and
`"print"`. No env escape hatch; quitting pi is the kill switch. The factory
receives only `pi` — `ctx.mode` does not exist at load time — so the command
registers unconditionally, re-checks `ctx.mode` in its handler, and the bridge
itself starts at the first `session_start`.

Child pi processes never register. The subagent extension spawns `pi --mode json
-p --no-session`, which the gate excludes, so subagents stay invisible and never
spawn the api-hub. Nothing to accept, nothing to filter.

Responsibilities:

- probe, spawn, or reuse the api-hub, and report the outcome at startup
- connect, register with the initial harness object, and re-register after api-hub
  restart
- build the harness object from `ctx.model`, `ctx.thinkingLevel`, `ctx.isIdle()`,
  `ctx.hasPendingMessages()`, and the dialog state
- build settled `turn[]` from `ctx.sessionManager.getBranch()`
- translate pi events into wire frames per the mapping table
- execute inbound commands: `pi.sendUserMessage` via the factory-captured `pi`
  handle for delivery, `ctx` for `abort()`, `isIdle()`, and state reads
- re-announce on `session_start`; `model_select` and `thinking_level_select`
  rebuild the harness object's model and thinking fields
- re-announce `state` every `keepaliveMs` from live `ctx` reads, so `pending` and
  `blocked` do not wait for a pi event
- render the footer status from the live connection state
- `session_shutdown`: clear the footer status, close the bridge connection, never
  kill the api-hub
- `pi.registerCommand("pi-to-go", ...)`: this harness's id, the hub's bind address
  and advertised name from the welcome, bridge status, the api-hub failure reason
  when one is recorded, the client count from the `clients` push, and the bridge's
  own drops — no harness list, because the wire has no bridge-to-hub request for
  one; the full list is the browser's `GET /api/harnesses` view

The command prints both addresses, because the advertised `.local` name is the
primary one everywhere and the bind address is the fallback when mDNS does not
resolve on the client network:

```text
pi-to-go a3f91c
api-hub 192.168.4.49:4599  (mac.local:4599)
bridge connected, 1 client connected
```

Handled events: exactly those in the mapping table.

`session_before_switch` and `session_before_fork` are not handled: this API
performs no session switching, so the session-replacement lifecycle and its
documented footguns never enter the code path.

The extension writes nothing to the session file. The one piece of state that
must survive a `/reload` is the harness id, held on `globalThis`; everything else
simply reconnects and re-registers.

### Building history

`ctx.sessionManager.getBranch()` returns the active branch, so abandoned branches
can never leak into the output.

One assistant message is one turn, matching pi's own turn and matching the stream.

1. Skip every entry whose `type` is not `"message"`, and every `message` entry
   whose `message.role` is `"system"` — system entries carry the prompt loadout,
   never conversation. History reads only `type: "message"` entries.
   `CustomMessageEntry` participates in LLM context and is not a `message` entry,
   so messages injected by other extensions are invisible to history. That is in
   scope by choice.
2. `message.role: "user"` is remembered as the pending user text; several steers
   before one assistant reply concatenate with newlines.
3. `message.role: "assistant"` opens a new turn: `turn.id` is that entry's `id`,
   `assistantText` is its text tailed to `viewTailChars` and terminated with an
   ellipsis when it was cut, and `userText` takes the pending user text once, then
   the pending value is cleared so continuation rows carry an empty `userText`.
4. `message.role: "toolResult"` appends a tool row to the current turn with state
   `ok` or `error`.
5. Keep the last `historyTurns`, drop the rest.
6. An assistant message with no preceding user message still opens a turn, with an
   empty `userText`.

`assistantText` here is built by the same text-block join rule as the stream: the
text blocks of one assistant message concatenated in `contentIndex` order and
joined with newlines, so the stream and history produce identical text.

Tool durations are not reported. They exist on live results and on `toolResult`
entries, so excluding them is a scope choice, not a capability limit — a field
that is right half the time is worse than no field.

### Footer status

Same pattern as `durable-watch`, so the footer looks like one family:

- `STATUS_KEY` lives in `config.ts` as `"pi-to-go"`.
- `buildFooterParts(state, theme)` is pure and exported, so it is tested without a
  TUI. It returns `string[]`.
- Every segment is themed spans: `pi-to-go` in `accent`, the `id:` and `url:` labels
  in `dim`, their values in `accent`, and each `|` separator in `dim`. An uncolored
  separator reads as a rendering glitch.
- Segments are joined with ` | `, separator included.
- `ctx.ui.setStatus(STATUS_KEY, parts.length === 0 ? undefined : parts.join(""))`,
  guarded by `ctx.hasUI`. Nothing to say means the slot is cleared, never a
  placeholder.

The states, written out:

```text
ready, nobody watching   pi-to-go | id: a3f91c | url: mac.local:4599
one stream open          pi-to-go | id: a3f91c | url: mac.local:4599 | 1 client connected
several streams          pi-to-go | id: a3f91c | url: mac.local:4599 | 3 clients connected
spawn failed             pi-to-go | api-hub failed
json or print mode       nothing, the slot is never written
```

`api-hub failed` renders the message in `error` and drops the id and url segments; the
reason lives in `/pi-to-go`.

The client segment is omitted entirely at zero clients; the footer never says
`0 clients connected`.

The harness id is in the footer because several harnesses can be open at once and
the id is how a client is told apart in `/api/harnesses` and in `web/index.html`.
It is generated by the bridge, six hex characters, held on `globalThis` so a
`/reload` does not reshuffle it, and stays the same for the life of the pi process;
a api-hub restart does not change it.

The count is per harness, pushed by the api-hub, never a api-hub-wide total. It is cleared
on `session_shutdown` and rewritten on re-registration after a `/reload`, so a
stale footer never survives.

## 7. Security posture

- Bind one LAN interface address. Never `0.0.0.0`.
- No token, no peer allowlist, no CORS.
- CORS stays off because the client is served same-origin by the api-hub. There is no
  cross-origin path to support. Do not add `Access-Control-Allow-Origin`: with no
  authentication it would let any page in any browser on the LAN steer the harness.
- POST bodies must be `Content-Type: application/json`; anything else is 400. With
  CORS off, a cross-origin JSON POST triggers a preflight that fails.
- A POST body over 64 KiB is never accumulated: the read stops at the ceiling, the
  request is destroyed, and the answer is 413 `invalid_command`, which reaches no
  bridge. A body with no ceiling is an allocation the client aims at the hub's heap.
- Origin check on POST as defence in depth: a request whose `Origin` is absent is
  accepted, and any present `Origin` that is not one of the hub's own origins is
  rejected, the host compared case-insensitively because browsers lowercase the
  `Origin` host. `advertiseHost:port` and `bindAddress:port` are both its own
  origins, because §6 prints both addresses as usable URLs.
- DNS rebinding is accepted for the PoC: a page that can reach the bind address can
  rebind a hostname to it, become same-origin, and read history. Listed here so it
  is never discovered by surprise.
- Bridge socket is a unix socket, `0600` in a `0700` directory, same-uid trust, not
  network reachable.
- No `bash` endpoint, no filesystem endpoint, no tool output, no model, thinking,
  rename, compaction, queue, or session endpoints.
- Permission system unchanged. Approvals happen at the desk. The client can see
  that pi is blocked on a terminal dialog; it cannot answer it.

Trust boundary: the Wi-Fi plus pi's process lifetime. Anyone who joins the Wi-Fi is
inside; traffic is unencrypted; there is no revocation beyond killing pi; the api-hub is
a single point of failure for remote access; a dropped SSE frame is invisible until
refresh.

Authorization state stays simple by construction: one harness per client at a time,
one session per harness, one api-hub, so any future token is one shared secret over one
authorization domain with a single check at stream open, and a header token is out of
CSRF reach because credentials would never be cookies. Today there is no
authentication at all, so the CSRF question is already moot: the Content-Type and
Origin checks above are the boundary. Exposure is unchanged by this: one harness at a
time does not shrink who can reach the port.

## 8. The pi boundary

The wire belongs to this project. pi types stay internal to the bridge, so a pi
event rename cannot break a client.

Two modules hold the boundary:

- `wire.ts` — the protocol. Frame types, request and response types, error codes,
  the protocol tag. Imported by both the bridge and the api-hub. Contains no pi import
  of any kind.
- `pi.ts` — pi's public types. Imported by the bridge only. The api-hub never sees it.

Rules:

1. Import pi types only from the package root. The exports map exposes `.` and
   `./rpc-entry` only; deep imports into `dist/` are banned.
2. `pi.ts` is the single import surface for pi types. No mirrored declarations.
3. No runtime schema library. Command shapes are TypeScript types, and the handler
   checks only that `message` is a string and `type` is accepted. `peerDependencies`
   stays free of anything new.
4. Event translation is typed against pi's event unions: `MessageUpdateEvent`,
   `ToolExecutionStartEvent`, `ToolExecutionEndEvent`, `TurnStartEvent`,
   `TurnEndEvent`, `AgentStartEvent`, `AgentSettledEvent`, `UIPromptStartEvent`,
   `UIPromptEndEvent`, `SessionInfoChangedEvent`.
5. Session reads use `SessionEntry` and `SessionMessageEntry` internally only.
   Nothing pi-shaped crosses the wire.
6. The project devDependency bump 1.1.0 → 1.8.0 covers
   `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
   `@earendil-works/pi-agent-core` and `@earendil-works/pi-tui` together, so
   typecheck compiles against the runtime the bridge ships with.
   `pi-coding-agent@1.8.0` pins the other three at 1.8.0, so a single-package bump
   leaves two copies of `pi-ai` and two `Model`/`Message` type identities at the
   exact boundary this section protects. No `peerDependencies` entry: this package
   is a private root, npm never installs a root's own peers, and the entry would
   be inert.
7. No `enum` in `wire.ts`, `config.ts`, or anything the api-hub loads. Node's type
   stripping cannot transform enums; use string literal unions.
8. The api-hub runs under plain Node with type stripping, so every relative import
   carries an explicit `.ts` extension. jiti tolerates extensionless imports; Node
   does not, and the failure is a runtime module-not-found rather than a type error.

The accepted cost: a pi change breaks this build loudly at compile time, in one
place, instead of drifting silently at runtime. The gate is only as loud as the
devDependency: at 1.1.0 the bridge typechecks against types the 1.8.0 runtime no
longer matches, so the bump is part of M0, not a nicety.

## 9. Module layout

```text
pi-extension-development/extensions/pi-to-go/
  index.ts             extension entry: one-line body calling start(deps)
  wire.ts              frames, request and response types, error codes, protocol
  pi.ts                pi public types, bridge only
  config.ts            defaults, api-hub argv, api-hub path resolver, address
                       resolution, advertise-name rule, mode gate
  deps.ts              injectable deps, spawn, probe, clock, log (bridge only)
  events.ts            pi event to frame translation, delta coalescing
  state.ts             harness object builder
  view.ts              settled turn[] builder
  bridge.ts            unix socket JSONL client, connect, retry, register
  spawn.ts             probe, detached spawn, failure report, backoff, respawn
  api-hub/index.ts     api-hub entry: one-line body calling start(deps)
  api-hub/registry.ts  bridge registry, harness fan-out, prune
  api-hub/router.ts    address routing, correlation, SSE queues, grace exit
  api-hub/static.ts    static handler, MIME, path guard
  api-hub/registry.spec.ts bridge table, publish-after-register, prune, clients push
  api-hub/router.spec.ts   correlation, 404, 504, SSE drop, stream close, grace, keepalive
  api-hub/static.spec.ts   MIME, traversal guard, %00, no-store
  index.spec.ts        mode gate, delivery paths, blocked, shutdown
  config.spec.ts       defaults, argv, interpreter selection, address resolution,
                       advertise-name rule, env overrides
  deps.spec.ts         injectable seams, spawn, probe, clock, log
  wire.spec.ts         frame and body shapes
  events.spec.ts       translation, coalescing, flush ordering
  state.spec.ts        harness object, null fields, live reads
  view.spec.ts         turn grouping, truncation, cap
  spawn.spec.ts        probe, spawn-once, reuse, backoff, failure reason
  test-fixtures/ask-dialog.ts    fixture opening ctx.ui.select for blocked tests
  web/index.html       one static page: harness JSON, history, input, send, abort
  e2e/run.mjs          real api-hub plus real pi processes, scripted assertions
  README.md            wire contract, curl examples, limits, e2e notes
```

Both entry files are a one-line body calling an exported `start(deps)`. No logic
lives in them, so nothing important is unreachable from a spec.

pi's extension discovery goes one level deep, so `api-hub/index.ts` is not
auto-loaded. `tsconfig.json`'s `include: ["extensions/**/*.ts"]` covers nested
files, and the test glob picks up colocated specs. `test-fixtures/` has no
`index.ts`, so e2e passes `-e test-fixtures/ask-dialog.ts` explicitly.

The api-hub entry path is resolved by one function in `config.ts` using
`fileURLToPath(import.meta.url)` — `__dirname` does not exist in type-stripped ESM
and fails typecheck under NodeNext — because the extension is loaded through a
symlink and may be wrapped differently by jiti.

Shared-code rule: the bridge and the api-hub may both import `wire.ts` and
`config.ts`. Only the bridge may import `pi.ts` and `deps.ts`. The bridge never
imports `api-hub/*`; the api-hub never imports `index.ts`, `bridge.ts`, `deps.ts`,
`state.ts`, `view.ts`, `events.ts`, `spawn.ts`, `pi.ts`.

## 10. Config

```text
bindHost         en0/en1 by name, else first non-internal IPv4 from
                 os.networkInterfaces() (unsorted key order), override available
advertiseHost    os.hostname() with trailing .local stripped + ".local";
                 override available
port             4599; api-hub refuses to start when taken
batchMs          200    (0 = verbatim deltas)
keepaliveMs      15000
spawnWaitMs      3000
retryMs          2000
backoffStartMs   5000
backoffMaxMs     60000
graceMs          30000
requestTimeoutMs 5000   (bounds the bridge, never the model)
sseQueueFrames   1000
historyTurns     40
viewTailChars    800
socketPath       ~/.pi-to-go/api-hub.sock
logPath          ~/.pi-to-go/logs/api-hub.log
protocol         "2"
```

API-hub argv is built in `config.ts`. The spawn interpreter is `process.execPath`
when it is node; when pi itself runs as a compiled binary (Bun), spawn `node` from
PATH instead and assert its major version before spawn. The type-stripping flag is
added only where the running Node needs it.

Everything is injectable through `deps.ts` and per-instance config, and
`PI_TO_GO_PORT`, `PI_TO_GO_SOCKET`, `PI_TO_GO_LOG`, `PI_TO_GO_BIND_HOST`, and
`PI_TO_GO_ADVERTISE_HOST` override the paths and addresses, so e2e points both rpc
children and the hub at repo-local scratch and never touches a live api-hub.

## 11. Testing

E2E is the gauge for the proof of concept. Unit specs exist because they are
useful, not to satisfy a percentage. Coverage gating is off for the proof of
concept: the `test` script runs specs with no coverage flags and no thresholds, so
no run spends time on a percentage. `pi-extension-development/node.config.json`
keeps `extensions/pi-to-go/**` in `test-coverage-exclude`, and restoring the bar
after the proof of concept means putting the coverage flags back. Typecheck, lint
and format stay gated as normal.

Specs cover the pure modules and the failure paths that are painful to reach from
e2e:

- config resolution, mode gate, api-hub argv, interpreter selection, address
  resolution, advertise-name strip rule, env overrides
- frame and body shapes
- request handling: rejected `type`, non-string `message`, wrong Content-Type,
  bridge timeout to 504
- delivery: always-steer `auto`, explicit `steer` and `followUp`, abort,
  queue-behind while blocked
- `blocked` set and cleared from `ui_prompt_start` and `ui_prompt_end`
- health and `/pi-to-go` carry both the bind address and the advertised name
- footer: `buildFooterParts` for the ready, one-client, several-client and failed
  states, and that an empty state clears the slot
- history: settled turns only, cap, in-flight turn absent, `turn.id` passthrough,
  ellipsis only when text was actually cut
- `turn.stopped` from `stopReason`, `errorMessage` on `stopReason: "error"`, and
  the stream path and the history path producing the same value, and the
  collapse of `length`, `toolUse`, `deferred` and `pending` to `null`
- assistant text assembly: text blocks in `contentIndex` order joined with
  newlines, thinking and tool-call blocks dropped, identical on both surfaces
- state: null `model` and `thinking`, live `idle`, `pending` and `blocked` reads,
  and the `keepaliveMs` state re-announce
- delta coalescing at `batchMs`, verbatim at `0`, flush before control frames
- spawn: probe-first, spawn-once, reuse, stale-socket unlink, failure reason from
  the post-spawn log window, toast once per reason, backoff progression and reset,
  no kill on `session_shutdown`
- api-hub: registry publish-after-registration, routing correlation, protocol mismatch
  refusal, SSE drop policy, bridge-socket backpressure drop, `clients` push on
  subscribe and unsubscribe, keepalive ticker, stream closed when its bridge dies,
  grace exit and its cancellation, bind refusal, socket chmod, static MIME and
  traversal guard

### E2E

`npm run e2e:pi-to-go`, a script, not a spec. It always runs the full show against
the live steambox provider at `http://192.168.4.32:8080/v1` — the LAN address of
the same host `steamdeck.local` names — and **fails loudly** when the provider is
unreachable. No gating, no skipping. This is the real gate. mDNS resolution costs
seconds on this network, so the e2e config uses the address, not the name.

- api-hub on a scratch port, socket, log, bind address, advertise name, under the
  gitignored `.pi-to-go-e2e/` directory
- the driver answers dialog `extension_ui_request` lines with the matching
  `extension_ui_response` — `select`/`input` block until answered — and ignores
  only fire-and-forget methods like the ready toast
- two real `pi --mode rpc` instances with the bridge and an isolated session dir
- discovery lists both with live state
- stream opens with a `state` frame, then keepalive cadence
- `history` returns settled turns only and never the in-flight turn
- chat an idle prompt, watch `turn_start`, `delta`, `turn_end`, `agent_settled`
- steer mid-run and observe the delta stream continue into the next turn
- abort a long run, assert `idle` and that the harness accepts a new prompt
- fixture opens `ctx.ui.select`, assert `blocked` then cleared
- kill one harness, assert discovery drops it and the other keeps streaming
- kill one harness, assert discovery drops it and that harness's open stream closes
- open a stream, assert the bridge receives `clients` 1, close it, assert `clients` 0
- kill the api-hub, assert a bridge respawns it and re-registers, and that no error
  toast is reported by the losing bridge
- stop all bridges, assert grace exit
- occupy the port, assert the failure reason is reported from the log
- `kill -STOP` a pi process to suspend its event loop, assert the forwarded request
  returns 504 `timeout`, then `kill -CONT`

Manual residue: three real TUI harnesses across three repos, real
`pi-permission-system` prompts producing `blocked`, a remote client loading the
bookmark and using `web/index.html` over Wi-Fi, the footer count changing as a
stream opens and closes, and page refresh behaving as the only recovery path.

## 12. Milestones

No time estimates. The agent implementing this completes each in a single pass; the
useful ranking is order and failure mode.

| # | Deliverable | Proves | What blows up |
| --- | --- | --- | --- |
| M0 | `wire.ts`, `pi.ts`, `config.ts`, `deps.ts` + specs | protocol, pi boundary, address resolution, api-hub path | pi type names differ between the 1.1.0 devDependencies and the 1.8.0 runtime — bump `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-agent-core` and `pi-tui` together, and the bump is part of M0 |
| M1 | `api-hub/index.ts`, `registry.ts`, `router.ts`, `static.ts` + specs | stable URL, routing, grace, bind refusal, static, SSE queues | lifecycle races, grace cancellation, per-client queue accounting |
| M2 | `bridge.ts`, `spawn.ts`, `state.ts`, `view.ts`, `events.ts` + specs | spawn-or-reuse, failure reporting, backoff, live state, translation | jiti wrapping, Node flags, delta flush ordering |
| M3 | `index.ts` wiring + specs | mode gate, fan-out, commands, shutdown hygiene | event ordering around `agent_settled` |
| M4 | `web/index.html`, `e2e/run.mjs`, `test-fixtures/` | real api-hub, real pi, real model, two harnesses, abort, blocked, one page | RPC-mode timing, steambox availability at the LAN address `192.168.4.32:8080` per §11 |
| M5 | three harnesses, remote client, bookmark | the PoC verdict | nothing new; acceptance run |

M2 starts by proving the api-hub path resolver under jiti —
`fileURLToPath(import.meta.url)`, precedent `subagent/deps.ts` — because nothing
else in M2 runs if that fails.

## 13. Known limits

1. No remote approvals. TUI dialogs are terminal-only; the client sees that pi is
   waiting, never the answer path.
2. `abort` stops the active run and the bash of that turn. Queued steering and
   follow-up messages can keep the harness running; pi's RPC has `clear_queue` and
   the extension API documents no equivalent.
3. `blocked` is proven in RPC-mode e2e with a fixture dialog. The ui_prompt
   wrapper is the same one the real permission system uses, so TUI parity is
   documented behavior; a manual acceptance check keeps it honest.
4. Historical turns report no tool durations. Both live results and `toolResult`
   entries carry them; excluding them is a scope choice.
5. Single-interface bind: a device on another subnet sees nothing. The bind address
   follows DHCP; only the advertised `.local` name is stable.
6. No durability. pi quit, api-hub gone within grace, port closed.
7. One session per harness. This API cannot create, list, switch, fork, or resume
   sessions.
8. No fan-out coordination. Steering is additive text into one conversation and the
   desk keyboard always wins.
9. No recovery protocol. A client that misses frames shows stale or partial content
   until the page is refreshed. A wedged api-hub costs the bridge its outbound
   queue instead — drops are counted and surface in `/api/health`.
10. A turn that settles between the `/history` read and the stream open is absent
    from both, so it stays missing until the page is refreshed. The window is
    milliseconds and unverified as a practical problem. Candidate fix if it ever
    bites: merge history and stream by `turn.id`, with the client opening the stream
    before reading history so duplicates heal and settled-turn gaps cannot occur.
    Residual hole: a turn already in flight at stream open loses its pre-open
    deltas and `turn_start` carries no id, so that case stays refresh-only.
11. Unencrypted LAN HTTP with no authentication. PoC only.
12. A api-hub restart resets every open stream; `EventSource` treats a connection
    reset as retryable and recovers on its own. A 404 — the harness pruned, its id
    gone — is permanent and stops retrying, so that is the refresh case. The
    refresh-only recovery story is unchanged.
13. An HTTP request to a `.local` name costs about five seconds on this
    network: 5.07s, 5.17s and 5.22s for
    `curl http://steamdeck.local:8080/v1/models`, against the same host
    answering immediately at `192.168.4.32:8080`. Resolving the name by itself
    is fast: `ping -c1 steamdeck.local` resolves in well under a tenth of a
    second. The bookmark is the name; the address is the fallback; e2e uses
    the address.
14. Messages injected into context by other extensions (`CustomMessageEntry`) are
    not conversation entries and never appear in history.
15. Startup bind race. The api-hub binds the TCP port first and only then
    connect-probes the socket path, unlinks and binds the unix socket, so a bridge
    that probes inside that window sees a refused socket and spawns a rival hub.
    The rival loses the TCP bind and exits nonzero with `api-hub failed — listen
    EADDRINUSE: address already in use <bind>:<port>` in its log, and stays silent
    at the desk because the launcher re-probes before it reports a reason. The
    surviving hub is unaffected and the bridge connects to it. It bites when two
    harnesses start together. Evidence: `pi-to-go-briefs/NOTES.md` C5 and C5.4,
    and the e2e leg `14-port-occupation-reports-its-reason-from-the-log`.
16. A live launcher keeps the hub outliving its grace window. The grace exit is
    armed when the bridge count reaches zero, and §5 cancels it on any incoming
    bridge connection. The launcher's connect-probe is such a connection: it is
    accepted on the unix socket, cancels the pending exit, and closes without ever
    sending `register`, so it never re-arms the window. The hub therefore exits on
    its grace window only when nothing is probing it, and outlives the window for as
    long as a launcher is alive to probe — which means for as long as a bridge
    harness is running, the case where an exit is not wanted anyway. Accepted
    behaviour, recorded so it is never mistaken for a leak. Evidence: `attach` in
    `api-hub/registry.ts` calls `onConnection` for every accepted socket, and the
    e2e leg `13-grace-exit-at-zero-bridges` arms and lands the exit with every
    bridge stopped and no launcher probing.

## 14. MVP backlog

The only work that returns after the PoC:

- authentication: one shared secret, validated once at stream open
- security: TLS or a reverse proxy, peer allowlist, Host and Origin checks,
  addressing over tailscale instead of the LAN
- a real UI to replace `web/index.html`

Nothing else is deferred, queued, or planned. If the PoC proves out and one of the
three above becomes interesting, it starts from this document rather than from a
wish list.

## 15. Repo integration

- `install.sh` already loops every directory under
  `pi-extension-development/extensions/`, so the new directory needs no edit to
  the script. The rerun belongs to the acceptance milestone, next bullet.
- `install.sh` is not rerun until the acceptance milestone. The bridge stays
  unlinked from `.pi/extensions/` while the project is under development, so no
  development session attaches to the live api-hub. The sessions at risk are the
  interactive ones, the harnesses this project is developed from: a linked bridge
  is active in `tui` and `rpc` mode. A delegated subagent is not one of them —
  subagents spawn `pi --mode json -p --no-session`, and `json` is excluded by the
  mode gate, so a linked bridge never attaches to a subagent. The rerun is part of
  the acceptance run.
- No `.pi/settings.json` change: the bridge is active by default for qualifying
  runs.
- `pi-extension-development/package.json` gains the `e2e:pi-to-go` script, the
  devDependency bump 1.1.0 → 1.8.0 across `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core` and
  `@earendil-works/pi-tui`, and the `typebox` devDependency. The 1.8.0 runtime
  moved schema builders out of `pi-ai`, so `pi-extension-development` depends on
  `typebox` directly: pi 1.8.0 declares `ToolDefinition` parameters as a `TSchema`
  from `typebox`, and `typebox` was only a transitive dependency before. The `test`
  script loses `--experimental-test-coverage` and the three 99 thresholds for the
  duration of the proof of concept; no coverage number is gated during it.
- Two shipped extensions import `Type` from `typebox` instead of
  `@earendil-works/pi-ai` — `plan-mode` and `subagent` — because 1.8.0 removed
  that export. The schemas and behaviour are unchanged.
- `extensions/hooks/index.spec.ts` fixtures carry `truncated`, which 1.8.0 added
  to `ExecResult`.
- `pi-extension-development/node.config.json` gains `extensions/pi-to-go/**` in
  `test-coverage-exclude`.
- `pi-extension-development/.gitignore` gains the repo-local e2e scratch path
  `.pi-to-go-e2e/`.
- `~/.pi-to-go/` is runtime state created lazily by the api-hub: `0700` directory,
  `0600` socket and log. Not tracked, not symlinked.

## 16. Open verification items

1. Does the api-hub path resolver find a real path under jiti? Answered first thing in
   M2.
2. Answered: yes. `ui_prompt_start`/`ui_prompt_end` come from the generic wrapper
   around `select`/`confirm`/`input`/`editor`/`custom`, and `pi-permission-system`
   uses that surface, so real permission prompts fire them in TUI. Known limit 3
   carries the caveat.
3. Documented in §4: chat while `blocked` queues as `steer`, reply is a handoff.
   E2E confirms against a fixture dialog.
4. Answered by measurement: yes, the detached api-hub survives `kill -9` of pi on
   macOS without leaving an orphan that outlives the grace window. After `kill -9`
   of the only bridged harness, `bridges` reached 0 in `/api/health` and the harness
   left `/api/harnesses` at the first 1 s tick; the detached api-hub exited by
   itself with exit code 0 at 30015 ms, 15 ms over `graceMs` 30000, which is Node
   timer slack; the port was bindable again at 30.0 s; nothing was left running —
   2 processes started, 0 alive, sweep found 0 api-hub processes. The probe's first
   run printed a false `no` on the same numbers because its condition carried no
   timer slack. Evidence: `pi-to-go-briefs/probes/kill9.log`,
   `pi-to-go-briefs/NOTES.md` C6.
5. Answered: yes. `TurnEndEvent.messageEntryId` is the persisted assistant entry's
   `id`, the same value history derives. Caveat: when pi cannot resolve the id it
   skips `turn_end` and reports an extension error; the bridge closes the open turn
   itself (§3).
6. Answered: yes. The advertised-name resolution check accepts loopback: macOS
   answers a host's own `.local` name with `127.0.0.1`. The check is a one-shot
   IPv4 lookup, cheap because it asks for one family, and notifies only when
   the name does not resolve at all (§2).
7. Answered by measurement: `ping -c1 Sams-MacBook-Pro.local` resolves to
   127.0.0.1; the provider answers 200 at `192.168.4.32:8080`, and the same
   request by name costs about five seconds.
8. Answered: `ExtensionMode` is not in pi 1.8.0's package-root type surface, and
   deep imports into `dist/` stay banned. `pi.ts` derives it as
   `ExtensionContext["mode"]`; `config.ts` keeps a project-owned `RunMode` literal
   union, because `config.ts` must stay importable by the api-hub and therefore
   cannot import `pi.ts`.
9. Answered: the chat line carries the delivery kind in `kind` with `type: "chat"`
   as the line tag, because `type` is the tag field on every message of this
   channel. The bridge reports its outbound drop count in `state`, so
   `/api/health` expresses both drop sources. A chat body with no `type` defaults
   to `auto`.
10. Answered: `bridge_error` (502) maps to an explicit bridge-side `ok: false`
    answer or an unusable bridge answer, and `timeout` (504) only to a bridge that
    never answered. `busy` has no detection path and is never emitted.

## 17. Architecture reference

One machine, one Wi-Fi LAN, no authentication, no TLS. Drawn once, in full, so no
one has to hold it in their head.

### Topology

```text
  +---------------+          HTTP + SSE            +====================+
  | client        |  --------------------------->  | API-HUB PROCESS    |
  | browser       |                                | detached from pi   |
  | loads         |  <---------------------------  | port 4599          |
  | web/index.html|      JSON / event-stream      | node api-hub/      |
  |               |                                |      index.ts      |
  +---------------+                                +====================+
                                                          |
                                            unix socket, JSONL lines
                                            mode 0600, owner-only
                                            ~/.pi-to-go/api-hub.sock
                                                          |
                        +-------------------------+-------+---------+
                        |                         |                 |
                        v                         v                 v
                 +=============+           +=============+   +=============+
                 | PI PROCESS  |           | PI PROCESS  |   | PI PROCESS  |
                 |  A          |           |  B          |   |  C          |
                 | bridge ext  |           | bridge ext  |   | bridge ext  |
                 | TUI or RPC  |           | TUI or RPC  |   | TUI or RPC  |
                 +=============+           +=============+   +=============+
```

The api-hub owns the URL. Any one pi exiting does not move it. Quitting pi is the kill
switch: last bridge gone, api-hub exits.

### Inside a pi process

```text
  +--------------------------- PI PROCESS -----------------------------+
  |                                                                   |
  |   pi runtime (TUI or RPC)                                         |
  |        |                                                          |
  |        | events out                                               |
  |        v                                                          |
  |   session_start      agent_start     turn_start                   |
  |   message_update     tool_execution_start / _end                 |
  |   turn_end           agent_settled   ui_prompt_start / _end       |
  |   session_info_changed                                            |
  |        |                                                          |
  |        v                                                          |
  |   +----------------------+        +----------------------------+   |
  |   | index.ts (bridge)    |        | ctx  ExtensionContext      |   |
  |   |                      |        |                            |   |
  |   | events.ts  ----------+------->| isIdle()                   |   |
  |   |   pi evt -> frame    |        | hasPendingMessages()       |   |
  |   | state.ts   harness   |        | model, thinkingLevel       |   |
  |   | view.ts    turns     |        | sessionManager.getBranch() |   |
  |   | spawn.ts   api-hub   |        | abort()                    |   |
  |   | bridge.ts  socket    |<-------+ pi  ExtensionAPI           |   |
  |   |                      |        | sendUserMessage(text, opts)|   |
  |   +----------+-----------+        +----------------------------+   |
  |              |                                                     |
  +--------------|-----------------------------------------------------+
                 |
                 | JSONL frames, both directions
                 v
        ~/.pi-to-go/api-hub.sock
```

### Request paths

```text
  client -> api-hub -> bridge

  GET  /                          static.ts     200 html, no-store
  GET  /web/<file>                static.ts     200 / 404 traversal guard
  GET  /api/health                api-hub       counts, drops, uptime
  GET  /api/harnesses             registry      live rows
  GET  /api/harness/<id>/history  -> bridge     settled turns, last 40
  GET  /api/harness/<id>/stream   -> bridge     subscribe, then live frames
  POST /api/harness/<id>/chat     -> bridge     pi.sendUserMessage
  POST /api/harness/<id>/abort    -> bridge     ctx.abort
```

### Stream path

```text
    bridge                   api-hub                 client
    |                        |                       |
    |-- register ----------> |                       |
    |   {id, cwd, harness}   |                       |
    |<-- clients 0 --------- |                       |
    |                        |                       |
    |                        |<-- GET /history ------|
    |<-- history ----------- |                       |
    |-- turns -------------> |----- turns ---------->|
    |                        |                       |
    |                        |<-- GET /stream -------|
    |                        |--- headers flush ---->|
    |<-- clients 1 --------- |                       |
    |   hub sends cached state from register          |
    |                        |--- event: state ----->|
    |                        |                       |
    |-- turn_start ---------> |--- event: turn_start->|
    |-- delta (200ms batch)-> |--- event: delta ----->|
    |-- tool ---------------> |--- event: tool ------>|
    |-- turn_end -----------> |--- event: turn_end -->|
    |                        |                       |
    |   nothing happening    |                       |
    |                        |--- event: keepalive->|   api-hub ticker,
    |                        |                       |   bridge silent
    |                        |                       |
    |   client stops reading |                       |
    |                        |  X  drop oldest,      |
    |                        |     count it          |
    |                        |                       |
    |                        |<-- stream closed -----|
    |<-- clients 0 --------- |                       |
    |                        |                       |
    |   bridge exits         |                       |
    |   (socket closes)      |--- stream closed ---->|
    |                        |     to the client     |
```

### Lifecycle

```text
  t0  pi A opens.  probe api-hub.sock -> refused
                   spawn detached api-hub, hold handle <= 3000ms
  t1               api-hub binds 4599 + api-hub.sock
                   A connects, registers
                   footer: pi-to-go | id: a3f91c | url: mac.local:4599
                   toast: pi-to-go ready at http://mac.local:4599
  t2  pi B opens.  probe ok, connect. no spawn, no toast.
  t3  client.      http://mac.local:4599 -> index.html
                   -> /api/harnesses -> two rows
                   -> GET /stream on A
                   A's footer: pi-to-go | id: a3f91c | url: mac.local:4599 | 1 client connected
  t4  pi A closes  A's socket closes. api-hub stays, B connected.
                   A's footer slot cleared before the socket dies
  t5  pi B closes  0 bridges -> grace timer 30000ms
  t6  pi C opens   within grace -> connect -> grace cancelled
  t7  api-hub killed   A and C both hit retry tick
                   both probe -> refused -> both spawn
                   one binds, one gets EADDRINUSE, exits
                   loser re-probes, finds the winner, connects
                   silence. no error toast.
  t8  all pi close grace expires -> api-hub exits -> 4599 closed

  api-hub fails to start (port taken, no LAN address):
    re-probe first. still nothing -> read the post-spawn log window
    -> toast with the reason, once -> back off 5s, 10, 20, 40, 60
    -> reset on connect

  api-hub killed -9 (stale socket file remains):
    next spawn: bind port -> connect-probe the socket -> refused ->
    unlink the stale file -> bind socket -> chmod 0600
```

### Code ownership

```text
  SHARED BY API-HUB + BRIDGE   BRIDGE ONLY        API-HUB ONLY
  --------------------------   -----------        ---------------------
  wire.ts    protocol          pi.ts     pi types api-hub/index.ts    entry
  config.ts  defaults, paths,  deps.ts   inject- api-hub/registry.ts table
             argv, api-hub     index.ts  start() api-hub/router.ts   routes,
             path resolver     bridge.ts socket                      SSE queue,
                               spawn.ts  probe,                      grace, start()
                                         spawn,     api-hub/static.ts   files
                                         backoff
                               state.ts  harness   web/index.html      page
                               view.ts   turns
                               events.ts translate
```

### Where a piece of information belongs

```text
  changes faster than a turn?  -> state    (live, small, per change)
  accumulated conversation?    -> history  (past, settled, read once)
  in flight right now?         -> frames   (turn_start, delta, turn_end, tool)

  no sequence numbers, no replay, no resync.
  out of sync? refresh the page. that is the whole recovery story.
```
