# pi-to-go backlog

Built and accepted. The protocol is pinned at `"2"` in both directions, 712
specs pass, and the end-to-end driver passes 47 assertions. The running
contract is the code and `pi-extension-development/extensions/pi-to-go/README.md`;
this file lists only what is not built.

## Security — the real outstanding item

The hub exposes a control surface on the LAN with no authentication and no
encryption. Anyone who joins the network can read every conversation and drive
any harness. Fix before this is used outside a bench.

Design notes:

- Mint one token at first hub launch, `0600`, in the state directory, printed
  once to the desk. The hub compares it per socket.
- The page carries it in the URL hash on first open and keeps it in
  `sessionStorage`, so a bookmark survives a refresh.
- Accept it as a query parameter on the stream, and as a header on POST. The
  `Origin` guard stays exactly as it is; a token is not a substitute for it.
- Rate-limit POSTs per socket, and cap concurrent streams per token.
- Rotating the token invalidates every open stream, which is the revocation
  story today: killing the hub.
- TLS is a separate question. Self-signed certificates on a LAN are worse than
  none, so decide between plain HTTP plus a token and a real certificate, and
  write the choice down.

## Wire gaps

What the page cannot show because the wire does not carry it.

- Tool output text. Only tool names and state (`running | ok | error`) cross.
- Tool durations.
- Thinking text. Deltas are assistant text blocks only.
- Per-harness client count on HTTP. The hub pushes it to the bridge, and no
  endpoint reports it, so the page shows the hub-wide count.
- Messages injected by other extensions (`CustomMessageEntry`) are not
  conversation entries, so they appear in neither history nor frames.

## Page

- Theme endpoint: expose the harness's theme tokens so the page can match a
  remote harness's palette. Today the page hard-codes one theme.
- Markdown rendering for assistant text. Currently plain text with newlines.
- Scroll controls: a jump-to-latest affordance once the reader has scrolled up.
- Multi-tab semantics: what two tabs on one harness should look like, stated
  rather than discovered.

## Platform

- No service manager integration. The hub lives and dies with pi.
- One config file per working directory, and no environment variables. Values that
  a second machine would need (a provider address) live in a gitignored `.env`.
- No TLS. See Security.
- Single machine, single interface bind. A device on another subnet sees nothing.
- No durability: no replay of missed frames, no resume token, no stream cursor.

## Rulings future work must not silently reverse

- No remote approvals. Dialogs stay terminal-only, and the page shows that pi
  is waiting and nothing more.
- Steering is queued-only: pi delivers it at its own delivery point, and the
  desk keyboard always wins.
- `user` frames come from pi's `message_start` with role `user`, at pi's
  consume point. Client-side invented transcript state is not the design.
- No per-turn session-file reads. History is read on request.
- The page is one file, no framework, no build step, no external asset.
- Protocol is pinned in both directions, and a mismatched bridge is refused.
- Unit-test coverage gating stays off. The end-to-end driver is the gauge.

## Open questions

- Does a hub serving multiple machines need harness naming beyond a six-hex id?
- Should `/api/harness/<id>/history` cap by bytes, not by turn count, for a
  harness with long turns?
- Is there any consumer for the frame stream beyond the page — a terminal
  client, a recorder? If not, the frame contract serves one reader and can stay
  minimal.
- Grace exit is 30 seconds with zero bridges. Should a hub with a token and no
  bridges stay alive as a stable bookmark target?
