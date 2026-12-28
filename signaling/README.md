# TailRemote signaling (reference, self-hostable)

Relays small signed messages between a Mac running TailRemote and the phones
paired with it, so they can set up a direct WebRTC (TailRTC) connection
without Tailscale. It carries no video, audio or input, and it can't read or
forge pairing, offers or answers: those are signed end to end by the devices.

- `core.mjs`: protocol and routing, transport-independent (WebCrypto only), so
  the same logic can run in a Cloudflare Durable Object or elsewhere.
- `ws.mjs`: minimal WebSocket server (no dependencies).
- `server.mjs`: Node HTTP server: `/v1/ws`, `/healthz`, and the remote
  bootstrap page from `../web-remote`.
- `turn.mjs`: optional access to Cloudflare's TURN relay, for networks without
  a direct path (`TURN_KEY_ID`, `TURN_KEY_API_TOKEN`, `TR_RELAY_MACS`).
- `cloudflare/`: the same relay on Cloudflare Workers + a Durable Object,
  reachable from any network; deploy it with your own account (its README).

Run locally: `node signaling/server.mjs` (http://127.0.0.1:8787). Tests:
`cd signaling && npm test` (Node 22+).

Phones need HTTPS for the bootstrap page. Put the server behind any TLS
reverse proxy you control. Nothing here is deployed anywhere by default.

Protocol, limits, security model and hosting costs:
`docs/NATIVE_P2P_IMPLEMENTATION.md`.
