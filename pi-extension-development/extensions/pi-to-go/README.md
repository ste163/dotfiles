# pi-to-go

Drive a running pi session from a browser on your LAN.

Two pieces. The **bridge** (`index.ts`) loads as a pi extension in `tui` and
`rpc` mode and keeps a JSONL connection to the hub over a unix socket. The
**api-hub** (`api-hub/index.ts`) is a plain node process pi starts when it needs
one; it owns the HTTP surface, the page and the SSE streams. A session the hub
is serving is called a **harness**, and one running pi session is one harness.

**Start it:** run `pi` in any repo. The extension starts the hub if none is
listening, then registers the harness.

**Use it:** open `http://<your-LAN-address>:4599`. The rail lists harnesses, the
chat shows the conversation as pi delivers it, the composer sends and steers,
and `[Abort]` on a rail row stops that harness. The footer prints the harness id,
the URL and how many clients are streaming.

**Defaults:** port `4599`, socket `~/.pi-to-go/api-hub.sock`, log
`~/.pi-to-go/logs/api-hub.log`. The bind address is the machine's LAN IPv4
(`en0`/`en1` by name, otherwise the first non-internal IPv4), never `0.0.0.0`.

## What you can do from the page

Send, steer mid-run, queue a follow-up, abort, watch deltas as they arrive, see
when pi is blocked on a terminal dialog. You cannot answer a prompt remotely:
dialogs are terminal-only, and the page shows that pi is waiting and nothing more.

## HTTP surface

Base URL `http://<advertiseHost>:4599`.

| Method | Path                        | Purpose                                                       |
| ------ | --------------------------- | ------------------------------------------------------------- |
| GET    | `/`                         | the page                                                      |
| GET    | `/api/health`               | liveness, uptime, bind address, counts, drops                 |
| GET    | `/api/harnesses`            | every connected harness with live state                       |
| GET    | `/api/harness/<id>/history` | settled turns only                                            |
| GET    | `/api/harness/<id>/stream`  | SSE frames                                                    |
| POST   | `/api/harness/<id>/chat`    | send text: `{"type":"auto\|steer\|followUp","message":"..."}` |
| POST   | `/api/harness/<id>/abort`   | abort the active run                                          |

`{ok:true}` is a handoff, not a completed turn: the turn arrives on the stream.
An unknown harness id is `404`; a wedged harness is `504`; a bad body, a
foreign `Origin` or a body past 64 KiB is `400`/`413`.

The contract in detail is the code, not this file: the frame and message types
are in `wire.ts`, the guards and status codes in `api-hub/router.ts`, the
delivery rules in `events.ts`, and the page's handling of frames in
`web/index.html`.

## curl examples

Replace `192.168.4.49:45199` with your hub's address. Real exchanges against a
scratch hub.

```sh
curl -s http://192.168.4.49:45199/api/health
{"protocol":"2","uptime":1966,"bindAddress":"192.168.4.49","advertisedName":"192.168.4.49","bridges":0,"clients":0,"drops":0}

curl -s -X POST \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://192.168.4.49:45199' \
  -d '{"type":"auto","message":"Say hello in three words."}' \
  http://192.168.4.49:45199/api/harness/f7bbfe/chat
{"ok":true}

curl -N http://192.168.4.49:45199/api/harness/f7bbfe/stream
data: {"type":"state","at":1781208000000,"payload":{"id":"f7bbfe", ... }}
data: {"type":"user","at":1781208003000,"text":"Say hello in three words.","origin":"bridge","reqId":"r1"}
data: {"type":"turn_start","at":1781208003100}
data: {"type":"delta","at":1781208004800,"text":"Hello there, friend."}
data: {"type":"turn_end","at":1781208005200,"id":"b6784f72","stopped":"stop"}
data: {"type":"keepalive","at":1781208015001}
```

The `user` frame is pi's own: it appears when pi consumes the message, so it
carries `origin: "bridge"` with the hub's `reqId` for a chat this client
posted, `origin: "local"` for a prompt typed at the desk, and it arrives before
that run's `delta` frames.

`Content-Type: application/json` is required. `Origin` must be the hub's own
origin (compared case-insensitively, because browsers lowercase the host) or
absent. A GET is read-only, so a curl with no `Origin` passes.

Run the hub on scratch paths instead of `~/.pi-to-go/`:

```sh
PI_TO_GO_PORT=45199 \
PI_TO_GO_SOCKET="$PWD/.pi-to-go-e2e/run/api-hub.sock" \
PI_TO_GO_LOG="$PWD/.pi-to-go-e2e/run/logs/api-hub.log" \
PI_TO_GO_BIND_HOST=192.168.4.49 \
PI_TO_GO_ADVERTISE_HOST=192.168.4.49 \
node extensions/pi-to-go/api-hub/index.ts
```

## Limits

- No authentication and no encryption. Anyone on the LAN can drive any harness.
- No remote approvals. Only the terminal answers a prompt.
- `abort` stops the active run; queued steering can keep the harness running,
  because pi's RPC exposes `clear_queue` and the extension API does not.
- No durability. Quit pi and the hub exits 5 seconds after its last bridge
  disconnects, freeing the port for the next session to spawn one.
- One session per harness: no create, list, switch, fork or resume.
- No recovery protocol. A client that misses frames stays stale until refresh;
  hub restarts reset every stream, and `EventSource` retries on its own.
- Tool output, tool durations and thinking text are not on the wire, so the
  page shows tool rows with state only.
- Messages injected by other extensions are not conversation entries and never
  appear in history.
- Single-interface bind: a device on another subnet sees nothing.
- A `.local` HTTP request costs about five seconds on this network; the address
  answers immediately. The bookmark is the name, the address is the fallback,
  and E2E uses the address.

## End-to-end run

`npm run e2e:pi-to-go` runs `extensions/pi-to-go/e2e/run.mjs`: plain node, no
dependency, about 135 seconds. It is the real gate for this extension. It
starts the provider check first, binds scratch ports with the `PI_TO_GO_*`
overrides inside the gitignored `.pi-to-go-e2e/`, runs real
`pi --mode rpc` harnesses, and asserts every leg from page serving through
steer, abort, blocked dialogs, harness death, hub respawn, grace exit, port
occupation and `SIGSTOP` timeout. Nothing is gated, skipped or softened; a
failed assertion exits immediately and keeps `.pi-to-go-e2e/` plus
`.e2e-latest.log` for inspection.

```text
ok   47  17-protocol-1-register-is-refused-and-protocol-2-registers  @130.9s (...)
cleanup: 9 processes started, 0 still alive
cleanup: scratch tree emptied (.../.pi-to-go-e2e present: false)
PASS 47 assertions in 135.0 seconds
```
