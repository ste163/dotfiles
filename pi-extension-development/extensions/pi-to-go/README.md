# pi-to-go

Drive a running pi session from a browser on your LAN.

The **bridge** loads as a pi extension in `tui` and `rpc` mode and holds a socket
to the **api-hub**, a plain node process pi starts on demand. The hub serves the
page and an HTTP API on the LAN; each attached pi session is a **harness**.

## Setup

Write `.pi/extensions/pi-to-go/config.json` under the working directory of the pi
session. All five keys are required:

```json
{
  "port": 4599,
  "socket": "/absolute/path/to/runtime/hub.sock",
  "log": "/absolute/path/to/runtime/hub.log",
  "bind": "192.0.2.10",
  "advertise": "192.0.2.10"
}
```

`bind` is an interface address, never `0.0.0.0`, and `advertise` is the address
clients dial — both are addresses, so nothing has to resolve for a phone to reach the hub. There are no defaults and no environment variables: a missing or
invalid file leaves the bridge inactive and exits the hub with the reason.

Then run `pi`. The extension starts the hub if none is listening and registers
the harness.

## Using it

Open `http://<advertise>:<port>`. The rail lists harnesses and aborts one with
`[Abort]`; the chat shows the conversation as pi delivers it; the composer sends,
steers mid-run or queues a follow-up. When pi waits on a terminal dialog the page
shows `blocked` — the answer is terminal-only, by design.

## Endpoints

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
POSTs require `Content-Type: application/json` and, when `Origin` is present, the
hub's own origin. Types are in `wire.ts`, guards in `api-hub/router.ts`.

## Limits

- No authentication and no encryption: anyone on the LAN can drive any harness.
- No remote approvals. Only the terminal answers a prompt.
- No durability: quit pi and the hub exits five seconds after its last bridge.
- Tool output, tool durations and thinking text are not on the wire, so the page
  shows tool rows with state only.
- Single-interface bind: a device on another subnet sees nothing.

## Development

`npm run e2e:pi-to-go` runs the end-to-end gate against real `pi --mode rpc`
harnesses. It needs the provider address and model id in `runtime/env`, and it
keeps its scratch tree and run log under `runtime/`.
