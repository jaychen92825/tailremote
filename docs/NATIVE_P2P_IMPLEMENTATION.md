# Native P2P connectivity (no Tailscale required)

Living document for the work on `feature/native-p2p-connectivity`. Any agent
picking this up should read it first and keep it current: decisions, progress,
test records and open items. Targets, measured results and guesses are labelled
as such.

Branches:
- `feature/touch-screen-fit`: current product branch (base of this work, f38ea76).
- `poc/p2p-stun`: throw-away proof of concept (ea001c0, c1dca5b). Only verified
  pieces are brought over, by hand, never by merging the branch.
- `feature/native-p2p-connectivity`: this work.

## 1. Baseline: real-network result (measured, 2026-12-24, PoC c1dca5b)

One successful run, by the user, with the one-tap PoC (signaling over
Tailscale, Tailscale candidates removed on both sides, then Tailscale switched
off on the phone):

| Item | Measured |
|---|---|
| Phone / network | Xiaomi 15 Ultra, Singtel prepaid 4G (cellular) |
| Mac | home LAN behind NAT, not on the same network as the phone |
| ICE state | connected |
| Time to open DataChannel after answer | 0.44 s |
| ICE RTT / data round trip (median) | 68.0 ms / 71.8 ms |
| Selected pair | srflx -> srflx, no relay, not Tailscale, not LAN |
| Messages before Tailscale off | phone sent 33, Mac got 32, echoes 32, Mac sent 33 |
| After Tailscale off | phone sent 24, Mac got 23, echoes 23, Mac sent 23 |

What this shows: TailRTC as ICE-controlled peer, plus one STUN srflx candidate,
can hole-punch to a carrier-NATed phone and keep the path after Tailscale goes
away. What it doesn't show: success rates across networks, video over this
path, long sessions, network changes. Earlier manual copy-paste attempts failed
because the exchange took too long (mappings/consent expire) and a trimmed SDP
was involved; every later test must use full SDP and automatic signaling.

Mac-side log for this run: not collected yet (open item).

## 2. Architecture review (feature/touch-screen-fit at f38ea76)

### What already exists and is reused as is

- **TailRTC** (`tailrtc/`, pure C, included into `macos/Sources/CTailRTC` via
  one-line shims): ICE-lite-style controlled side that also sends its own STUN
  checks to every offered candidate and accepts peer-reflexive peers; DTLS
  (mbedTLS) with fingerprint check; SCTP DataChannels; RTP/RTCP, H.264/H.265,
  Opus, TWCC/BWE. `tailscale_only` already gates peers (Tailscale-only for the
  Tailscale path, off for Direct Network).
- **Media session per offer**: `POST /api/offer` -> `HostController.handleOffer`
  -> `MediaEngine.answer` -> `TailRTCBackend` (one TailRTC instance per viewer
  session, input and mouse DataChannels inside it).
- **HTTP host** (`Server.swift`, `TailHTTP.swift`): one `response(to:)` path for
  static files and `/api/*`, with three auth contexts today: local (loopback +
  secret), Tailscale Serve (identity from tailscaled), Direct Network (LAN/VPN,
  token cookie, rate limited).
- **Viewer** (`web/`): every API call goes through `api()` in `web/api.js`
  (including `/api/offer`); a few direct `fetch` calls (file upload/download,
  i18n JSON, overlay) and `<img src="/api/apps/icon...">`.
- **Device approval UX**: passkey-unlock allow list (new device waits until
  someone at the Mac presses Allow; Deny default; Remove in menu) - the same
  pattern is reused for remote pairing.
- **Bonjour** (`_tailremote._tcp`) for LAN discovery of Direct Network.

### What was missing

| Need | State |
|---|---|
| Public (srflx) candidate in TailRTC answers | **Added** (`tailrtc_gather_srflx`, from the PoC) |
| Diagnostic: which path ICE picked | **Added** (`tailrtc_get_selected_peer`) |
| Signaling reachable without Tailscale | Missing -> new signaling service (section 5) |
| Device identity for remote, bound to DTLS | Missing -> section 4 |
| A way to reach `/api/*` without an HTTP path to the Mac | Missing -> API tunnel over DataChannel (D2) |
| A way to load the viewer without an HTTP path to the Mac | Missing -> bootstrap page + service worker (D3) |
| ICE restart / network change recovery | Missing (TailRTC accepts re-offers via `tailrtc_renegotiate_offer`; restart flow to be built) |
| TURN / relay fallback | Optional, last in line (2.5.13) |

## 3. Design decisions

**D1 - Two ICE sessions: control + media.** Remote mode first opens a small
data-only TailRTC session (the "control session", the same shape as the PoC)
through the signaling service. Everything the viewer does then runs through it,
including the existing `POST /api/offer`, which creates the usual media session.
The media session's answer also carries a srflx candidate, so it hole-punches
on its own. Why: zero change to the media pipeline and the viewer's session
code; the control session is also what keeps the connection independent of the
signaling server once it is up. Cost: one more ICE/DTLS handshake (~0.5 s in the
baseline) per viewer session.

**D2 - HTTP over the control DataChannel.** The Mac side feeds tunneled requests
into the existing `HostHTTPServer.response(to:)` / `HostController.handle`, with
a new auth context "remote peer" (paired device id). Upper layers (video, audio,
touch, keyboard, windows, apps, mic, clipboard, files) don't know which path
they're on. Frames are binary with a request id, so concurrent requests and
large bodies (uploads, downloads, icons) are chunked under the 256 KB SCTP
message limit.

**D3 - Viewer delivery: bootstrap page + service worker, app code from the Mac.**
Without Tailscale the phone can't load the viewer from the Mac over HTTP. The
signaling host serves only a small bootstrap (connect page, pairing, service
worker) over HTTPS. The bootstrap opens the control session and loads the real
viewer in a same-origin iframe; the service worker answers every request from
that iframe (`/`, `*.js`, `/api/*`, icons) by forwarding it through the page to
the tunnel. Result: the viewer code and data come from the Mac itself, over a
DTLS session whose fingerprint was signed by the paired Mac key; the hosting
server can't swap the viewer. Remaining trust in the host: the bootstrap code
itself (it holds the phone key). Mitigations: tiny, auditable bootstrap;
self-hostable; Subresource Integrity on its own scripts; a native client later
removes this entirely. The HTTPS origin also gives the viewer a secure context
(microphone, clipboard, passkeys) without Tailscale certificates.

**D4 - Identity and pairing (security P0).**
- Mac: P-256 signing key (CryptoKit, private key in the login Keychain).
  `macId` = base64url(SHA-256(public key))[0..22].
- Phone: P-256 key from WebCrypto, generated non-extractable, kept in IndexedDB
  of the bootstrap origin.
- Pairing: the Mac shows a QR / link with `signalURL`, `macId`, Mac public key
  and a one-time pairing secret (128-bit, 5 minutes, single use). The phone
  proves knowledge of the secret (HMAC over its public key and a server-relayed
  nonce) and sends its public key; the Mac asks "Allow <device>?" (Deny is the
  default, like the unlock allow list) and stores the phone key. Brute force:
  the secret is never sent, attempts are rate limited per macId on the server
  and by the Mac (5 failures -> pairing closed).
- Every connect: the phone's offer envelope is signed (phone key) over
  {macId, phoneId, sessionNonce, timestamp, SHA-256(offer SDP)}; the Mac checks
  the signature, the paired list, a 60 s timestamp window and nonce replay. The
  Mac's answer envelope is signed (Mac key) over the same nonce and
  SHA-256(answer SDP), which contains the DTLS fingerprint; the phone checks it
  against the pinned Mac key before `setRemoteDescription`. So the signaling
  server can't man-in-the-middle the DTLS session.
- Revocation: remove the phone on the Mac (menu), effective immediately for new
  sessions and kills its live sessions.
- No HTTP endpoint of the Mac is ever exposed to the internet; the Mac only
  makes an outbound WebSocket to the signaling server.

**D5 - Signaling service: dumb, replaceable relay.** It routes small JSON
messages between a Mac (connected by outbound WebSocket, registered by proving
its key) and phones asking for that `macId`. It never sees secrets it could
use: offers/answers are signed end to end, pairing secrets are never sent. State
is per-connection only (who is online); no database. Reference implementation:
`signaling/` (Node, no dependencies) for local runs and self-hosting; a
Cloudflare Workers + Durable Objects adapter can be added over the same core
module. Public STUN servers are configurable and not treated as an SLA.

**D6 - Feature flag.** `nativeP2PEnabled` (Mac setting, default off) and a
signaling URL setting. Existing Tailscale, Direct Network and local paths are
untouched.

## 4. Signaling protocol (v1)

JSON text frames over WebSocket at `/v1/ws`. All ids are base64url.

Mac:
- `-> {t:"hello", role:"mac", v:1}`; `<- {t:"challenge", nonce}`;
  `-> {t:"auth", pub, sig}` (sig over `"tr-sig-v1|mac-auth|" + nonce`);
  `<- {t:"ready", macId}`, with `turn:true` where the server has a relay for
  this Mac. Only then may the Mac send `{t:"turn", id}` (an older server drops
  the connection on it); `<- {t:"turn", id, servers}`, servers null for none.
Phone:
- `-> {t:"hello", role:"phone", v:1}`; `<- {t:"challenge", nonce}`;
  `-> {t:"connect", macId, pub, sig}` (sig over `"tr-sig-v1|phone-auth|" + nonce + "|" + macId`);
  `<- {t:"ready", peer}` if that Mac is online, else `{t:"error", code:"offline"}`.
Both:
- `{t:"msg", to, body}` relays `body` to the other side as `{t:"msg", from, body}`.
  A phone can only address its Mac; a Mac only phones connected to it.
- `{t:"ping"}` / `{t:"pong"}`; server closes idle sockets after 90 s.

End-to-end bodies (inside `msg`, the server doesn't parse them): `pair-req`,
`pair-ok`, `pair-denied`, `offer`, `answer`, `error`, each signed as in D4.
`relay-req` asks the Mac for access to the relay (sig over
`"tr-relay-v1|" + macId|phoneId|nonce|ts`); the Mac answers `relay` with the
servers, or `error` `no-relay`. An offer made over the relay has `relay:true`.

Limits (server): 16 KB per frame, 30 frames / 10 s per socket, 20 phone
connects / minute per macId, 1 Mac socket per macId (newest wins).

## 5. Signaling hosting: options and cost (estimates, not measured)

Assumptions per active user (one Mac + one phone): the Mac keeps one WebSocket
open 24/7 with one application ping per minute (WebSocket protocol pings would
be cheaper); 10 connects a day, ~10 relayed messages each; Mac reconnects ~5
times a day. => about 1,600 incoming messages + ~15 connections per day.
Cloudflare bills incoming WebSocket messages 20:1 and creating a connection as
one request.

Prices used (Cloudflare docs, read 2026-12-24): Workers Free 100,000 requests a
day; Workers Paid $5/month incl. 10M requests then $0.30/M. Durable Objects
Free 100,000 requests and 13,000 GB-s a day (SQLite backend only); Paid 1M
requests/month then $0.15/M, 400,000 GB-s/month then $12.50/M GB-s; hibernated
WebSockets accrue no duration. Duration per user is the most uncertain number:
assumed 128 MB x 50 ms per event x 1,600 events/day = ~10 GB-s/day.

| Users | Cloudflare Workers + DO (est. / month) | Small VPS self-host (est.) |
|---|---|---|
| 100 | $0 (inside free daily limits) | ~$5 (1 small VM) |
| 1,000 | ~$5 (free requests limit is close, Paid plan) | ~$5 |
| 10,000 | ~$45 | ~$10-20 (one 2-4 GB VM; ~10k idle sockets) |
| 100,000 | ~$430 (duration dominates; less with protocol pings) | ~$40-80 (2-3 VMs + LB) plus ops time |

Bootstrap static files are free on Workers static assets or any static host.

Relay (TURN) is a different order of magnitude and why P2P comes first:
Cloudflare Realtime TURN 1,000 GB/month free then $0.05/GB. A remote desktop
stream at ~5 Mbps is ~2.25 GB/hour; e.g. 10,000 users x 10% needing relay x 20
h/month = 45,000 GB = ~$2,200/month. Decide only after measuring real P2P
success rates (Phase 5). Since 2.5.13 each owner can add it for their own Macs.

## 6. Phases and progress

- [x] Phase 0: architecture review, this document.
- [x] TailRTC: optional srflx candidate (`tailrtc_gather_srflx`) + unit test
      `test_srflx` (fake STUN server, answer line).
- [x] TailRTC: `tailrtc_get_selected_peer` for path diagnostics.
- [x] Phase 2: signaling service (`signaling/`), local + self-host, 6 tests.
- [x] Phase 3, Mac (`macos/Sources/TailRemote/Remote/`, **not compiled yet**):
  - `RemoteSettings` (flag `nativeP2PEnabled`, `nativeP2PSignalURL`, STUN
    list `nativeP2PStunServers`), `RemoteSTUN` (off-main STUN lookup).
  - `RemoteCrypto` / `RemoteIdentity` (P-256 key file, 0600).
  - `RemoteDevices` (paired phones in `remote-devices.json`, one-time pairing
    secret, 5 wrong proofs close it).
  - `RemoteSignalingClient` (outbound WebSocket, key challenge, backoff,
    app-level ping every 30 s).
  - `RemoteControlSession` (data-only TailRTC session + HTTP tunnel framing,
    30 s connect timeout, send-queue backpressure).
  - `RemoteConnect` (pair-req / offer handling, signatures, nonce + clock
    checks, max 6 sessions, revocation closes live sessions; Tailscale is
    kept for last, see 2.5.11).
  - `HostHTTPServer.tunnelResponse` (auth context: `direct: true`,
    `remotePeer: <phone id>`, client id `p2p:<phone id>`); `/api/files/*`
    in pieces since 2.5.17.
  - `handleOffer`: remote viewers get LAN host IPs + STUN public candidate on
    the media session (`MediaTransportOfferOptions.publicCandidate`);
    TailRTCSession defers destroying the engine if closed mid-lookup.
  - Main window, P2P card (a submenu of the menu bar icon before 2.5.9):
    switch, Server, the pairing code, paired phones with their path (LAN /
    Direct P2P / Tailscale) and Remove; Allow/Deny prompt (Deny default) when
    a phone proves the pairing code.
- [x] Phase 3, web:
  - `web-remote/` bootstrap (served by the signaling host): `_tr/app.js` UI,
    `_tr/remote.js` (pairing, signed offer, answer check against the pinned
    Mac key, control DataChannel, path info), `_tr/tunnel.js`,
    `_tr/crypto.js`, `_tr/protocol.js` (signed strings), `_tr/store.js`
    (IndexedDB, non-extractable phone key), `sw.js` (viewer frame requests
    -> tunnel).
  - `web/session.js`: inside the bootstrap frame only, the media session uses
    the bootstrap's STUN servers and waits up to 3 s for ICE gathering.
    Elsewhere unchanged (`iceServers: []`).
- [ ] Phase 1: repeated-connection test (>= 10 runs), stats (success, setup
      time, RTT, loss, reconnect), long runs (5/15/30 min), Wi-Fi <-> 4G
      switch, video over the P2P path. Needs the user's phone.
- [x] File upload/download over the tunnel (in pieces, 2.5.17).
- [x] Automatic reconnect after a drop or network change (full reconnect
      through signaling, not ICE restart).
- [ ] Public signaling deployment (needs the user's account; see section 5).
- [x] Cloudflare Workers + Durable Objects adapter over `signaling/core.mjs`
      (`signaling/cloudflare/`; deploy is the user's step).
- [ ] Phase 4: connection status / diagnostics view in the viewer.
- [ ] Phase 5: test matrix (NAT types, enterprise / hotel Wi-Fi, IPv6, other
      carriers, CN <-> overseas). Relay: 2.5.13.

### Trying it before any public deployment

Signaling can run on the Mac itself and be reached over Tailscale HTTPS just
for the exchange; the data path uses Tailscale only when nothing direct works
(2.5.11):
1. `node signaling/server.mjs` (Node 20+), and expose it with
   `tailscale serve --bg --https=8443 http://127.0.0.1:8787`.
2. TailRemote window, P2P Access: turn it on and enter
   `wss://<mac>.<tailnet>.ts.net:8443` as the server.
3. Scan the QR on the phone (Tailscale on, Wi-Fi off), Allow on the Mac, tap
   Connect. The badge shows the path (should read Direct P2P). Then turn
   Tailscale off on the phone: the session should keep running. Reconnecting
   needs signaling again until a public host exists.

## 7. Test records

| Date | What | Result |
|---|---|---|
| 2026-12-24 | `test_srflx`, `test_sdp`, `test_stun`, `test_sctp` (Linux, OpenSSL backend) | pass |
| 2026-12-24 | PoC CLI + aiortc client, local network: DataChannel both ways, selected peer reported | pass |
| 2026-12-24 | Real 4G, PoC c1dca5b (user) | pass, see section 1 |
| 2026-12-24 | `signaling` tests (6): auth, relay, isolation, takeover refused, replace, limits | pass |
| 2026-12-24 | `tests/remote-p2p.test.mjs` (5): tunnel framing, pairing secret, signed offer/answer, tampered answer refused | pass |
| 2026-12-24 | `node --test tests/*.test.mjs` (all 95) | pass |
| 2026-12-24 | Real phone pairing, 2.4.23 (user) | **fail**: phone never got `ready`; see section 8 |
| 2026-12-24 | `signaling` tests (14): + upgrade head frame, split/coalesced/fragmented frames, close codes, polling fallback, relay ack, restart, log redaction | pass |
| 2026-12-24 | Old server with a frame in the upgrade's head | hello lost (reproduces "did not answer") |
| 2026-12-24 | `tests/sign-identity.test.mjs` (6) | pass |
| 2026-12-24 | `node --test tests/*.test.mjs` (101) | pass |
| 2026-12-24 | Real phone, 2.4.24 (user) | fail at `sign`: private key not a CryptoKey (root cause above) |
| 2026-12-24 | Old store.js over fake IndexedDB | returns the IDBRequest; signing throws the same TypeError |
| 2026-12-24 | `tests/remote-keys.test.mjs` (8), signaling (15) | pass |
| 2026-12-24 | Real phone, 2.4.25 (user) | pairing ok, `Direct P2P 62 ms`; viewer frame refused (X-Frame-Options, above) |
| 2026-12-24 | `tests/remote-sw.test.mjs` (4) | pass |
| 2026-12-24 | Real phone, Tailscale off (user) | remote control works; latency feels higher, not measured yet |
| 2026-12-24 | `tests/perf-stats.test.mjs` (4) | pass |
| 2026-12-24 | A/B, 60 s each (user) | table above; P2P slower |
| 2026-12-24 | `tests/jitter-policy.test.mjs` (7), `perf-stats` (5) | pass |
| - | Real Chromium against the bootstrap | **not run** (no browser in sandbox); `/_tr/diagnostics/` runs the key lifecycle on the phone |
| - | Swift build of the Remote/ code | **not run** (no Swift in sandbox) |
| - | Real-device run of the integrated feature | **not run yet** |

`test_session` / `test_session_dualstack` abort in the Linux sandbox at socket
creation on the base commit too (environment, not this change).

## 8. Pairing failure on a real phone (2.4.23, 2026-12-24) and diagnostics

Report (user): Mac Online, QR opens on the phone (Android Chrome, 4G,
Tailscale on), page says "confirm on the Mac", no Allow/Deny on the Mac,
phone ends with "The signaling server did not answer". That text came from
the phone's single 10 s timer around the whole signaling login, so the phone
never got `ready`: the request never reached the Mac. A Node client on the
Mac logged in fine, and so did the Mac's URLSession client.

Confirmed defect (reproduced, fixed, test `signaling/test/transport.test.mjs`
"a frame sent together with the upgrade request is not lost"): the server
ignored the `head` bytes Node passes with an HTTP upgrade. A WebSocket frame
that arrives in the same TCP read as the upgrade request was dropped, so the
`hello` never got a `challenge`. That gives exactly this symptom.

Not verified: whether the phone path delivers `hello` that way. Plausible
chain: Chrome may speak HTTP/2 to Tailscale Serve and use WebSockets over
HTTP/2 (extended CONNECT, RFC 8441) if the server offers it; a proxy that
acknowledges the stream before the backend's 101 lets Chrome send `hello`
immediately, and the proxy then writes request and frame to Node together.
Go's HTTP/2 server leaves extended CONNECT off by default since Go 1.24
because of browser behaviour like this; whether the user's Tailscale build
offers it is unknown. The server now logs `http` version and `head` bytes on
every upgrade, so the next run shows it.

Other fixes from the review:
- Phone: one timeout per stage (WebSocket open 6 s, challenge 8 s, sign 5 s,
  ready 8 s), errors name the stage and the close code/reason; `onerror` and
  async message errors are no longer swallowed; waiters are rejected on
  close (no forever-pending promises).
- If the WebSocket doesn't open, the phone falls back to the same protocol
  over HTTPS long polling (`/v1/poll/open|send|recv|close`), which works
  wherever plain HTTPS fetches work (the phone loaded `/healthz`).
- Protocol: `msg` may carry an `id`; the server answers `relayed` once it
  handed the message to the Mac's connection. The Mac answers a valid
  pairing request with `pair-ack` before showing Allow/Deny, so the phone
  says "confirm on your Mac" only then. Errors now have codes:
  `bad-signature`, `stale`, `pairing-expired`, `pairing-closed`,
  `bad-request`, `unknown-peer`.
- Mac: the Allow/Deny alert used one tag for all requests, so a second
  request (rescan) got no alert and no answer; tags are per request now. The
  QR window closes when the Allow/Deny alert opens.
- Logs: server JSON lines (conn ids, roles, stages, results, close codes; no
  bodies, keys, signatures, nonces), Mac `NativeP2P` log category.

Diagnostics:
- Phone pairing page: "Connection diagnostics" (collapsed; opens on
  failure), every step with time, ms, status, errors, close codes, the
  server connection id, and Copy diagnostics.
- `/_tr/diagnostics/`: HTTPS, WebCrypto, IndexedDB, signaling over
  WebSocket and over HTTPS polling with a throwaway key (role `diag`, no
  access to any Mac), ping RTT, paired Macs online yes/no.
- Server: stdout JSON lines; `TR_SIGNAL_DEBUG=1` adds per-message events.
- Mac: `log stream --info --predicate 'subsystem == "io.github.jaychen92825.tailremote.touch" AND category == "NativeP2P"'`.

Signing (permissions regression after an ad-hoc 2.4.23 build):
`macos/sign-identity.sh`, used by `build.sh`. Touch builds use the installed
app's identity or "TailRemote Touch Local Signing"; a missing identity is an
error; `SIGN_IDENTITY=-` needs `ALLOW_ADHOC=1`; after signing the designated
requirement must match the installed app's (`ALLOW_IDENTITY_CHANGE=1` to
override). Tests: `tests/sign-identity.test.mjs` (stubbed codesign).

### Root cause found with 2.4.24 (phone diagnostics, 2026-12-24)

Phone log (Android Chrome 159, Singtel 4G): `ws-open ok`, `challenge ok
conn=c2`, then `sign failed TypeError: Failed to execute 'sign' on
'SubtleCrypto': parameter 2 is not of type 'CryptoKey'`, with `device-key
value=loaded` just before. So WebSocket, Tailscale Serve and the server were
fine.

Cause: `web-remote/_tr/store.js` resolved `request.result ?? request`. For a
key that was never saved, `result` is undefined, so `getKey()` returned the
IDBRequest object. That looked like a saved key, so the phone never created
one, and `key.privateKey` was undefined at signing. Evidence: the old
store.js over a fake IndexedDB returns the request object, and signing with
its `privateKey` throws the same TypeError. 2.4.23's "The signaling server
did not answer" was the same failure: the exception happened inside the
WebSocket message handler, was swallowed, and the 10 s timer fired. The
upgrade-head bug fixed in 2.4.24 was real but was not what the phone hit.
Since no key was ever stored, no phone had a working pairing; nothing to
migrate in practice.

Fix (2.4.25):
- `store.js`: resolves exactly `request.result`; key record schema 2
  `{v, privateKey, pub, id, created}`; transaction abort/error and blocked
  opens reject.
- `keys.js`: `checkDeviceKey` (CryptoKey, private, ECDSA P-256, `sign`
  usage, non-extractable reported, public key format, id = hash of public
  key, real sign + verify with the stored public key) and `loadDeviceKey`:
  created / loaded / migrated (schema 1) / repaired (id only) /
  regenerated. A key that can't be used can't be recovered (it is
  non-extractable by design), so a new one is made, paired Macs are kept but
  marked `needsRepair`, and the page says to pair again. A new key is read
  back from IndexedDB and checked before use.
- Diagnostics: the device-key step shows key type, extractable, usages,
  schema, a short id and whether it signs; `/_tr/diagnostics/` checks the
  stored key and runs a create, store, reload, read, sign lifecycle in the
  real browser (own database).
- Tests: `tests/remote-keys.test.mjs` (fake IndexedDB that clones CryptoKey
  like browsers): empty store, create + reload + sign, schema 1 migration,
  id repair, broken/missing/JSON-damaged keys, mismatched public key, a
  public key in place of the private one, IndexedDB open and transaction
  failures.
- Test runs exit cleanly: the signaling server's close() now also destroys
  upgraded WebSocket sockets (which `server.close()` doesn't track) and
  pending polls, and waits for the server; tests await it; a test checks
  that a process exits right after close() with a client still connected.

### Viewer frame refused after P2P was up (2.4.25 phone test, 2026-12-24)

With 2.4.25 pairing and the direct link worked (`Direct P2P · 62 ms ·
3.9 s`), but the viewer frame showed Chrome's broken-frame icon. Cause: the
Mac answers every page with `X-Frame-Options: DENY` (`HostResponse` in
Server.swift), and `sw.js` copied that header onto the response for the
frame. The frame is same-origin with the bootstrap page, but DENY forbids
any frame, so Chrome refused to render it. The tunnel, the Mac and the P2P
link were fine. Evidence: the 2.4.25 worker, run over a fake worker scope
with the Mac's real headers, hands DENY to the frame
(`tests/remote-sw.test.mjs`, regression test).

Fix (web only; the Mac app is unchanged and keeps DENY for its own
address):
- `sw.js` turns `X-Frame-Options` into `SAMEORIGIN` and a CSP
  `frame-ancestors` into `'self'` for tunnel responses, so only the bootstrap
  origin can frame the viewer. It reports its version to the page and closes
  its message ports.
- `startBridge` waits for the new worker to take control, checks it answers
  (`sw-ready`, with a fallback update for an old cached worker), and logs the
  frame's page request (`viewer-request`: path, status, bytes, time, content
  type, the Mac's frame header) and every failed resource (`viewer-resource`).
- The connect screen stays up until the viewer page has really loaded:
  `loadViewer` loads the frame hidden at full size, then checks that the
  document is readable, same-origin and contains the viewer. A refused frame,
  an error page, a page without the viewer or a 25 s timeout is a failure
  with the reason in the diagnostics, a Try again button, and the P2P
  connection closed cleanly. Errors inside the viewer page are logged.

### Latency with Tailscale off (2.4.25 + frame fix, phone test, 2026-12-24)

Remote control works with the phone's Tailscale off, but it feels slower.
What the code says about where delay can come from:
- Video, touch, keyboard and mouse do not go through the control
  DataChannel tunnel. The viewer opens its own WebRTC connection to the Mac
  (offer and answer go through the tunnel, once), with the same channels as
  over Tailscale: `input` ordered, `mouse` unordered with no retransmits.
  Only `/api` calls (status, stats every 2 to 5 s, clipboard, app list) use
  the tunnel, so tunnel queuing can't hold back frames or input.
- The viewer's own path is public srflx to srflx with Tailscale addresses
  stripped, so its RTT is the mobile network's, which can be higher and less
  steady than a Tailscale direct path.
- The phone's jitter buffer target follows RTT (`createJitterBufferController`
  in codec.js): 30 ms from 20 ms RTT, 50 ms from 80 ms. A public path above
  80 ms adds about 20 ms of buffering on its own.
- Bitrate starts at 4 Mbps and is driven by TailRTC's congestion control,
  the same as over Tailscale.

Measurement first (2.4.26): the Stream panel's Stats HUD has a third
setting, Detailed. It shows each second the path (Tailscale, LAN, Direct
P2P, Relay, with candidate types), RTT, loss, fps, Mbps, dropped frames, the
Mac's encode time, jitter buffer and decode time per frame, the input
channels' send backlog, and a rough video delay after capture (encode +
RTT/2 + receive-to-decoded). Path changes are recorded. "Copy performance"
copies min / avg / max for the last minute, to compare the Tailscale page
with the remote one. Mac-side sender numbers beyond encode time (Mac RTT,
NACKs, target bitrate) need trace mode and are not shown.

### A/B data and fixes (2.4.27, 2026-12-24)

Phone test, 60 s each, same phone on 4G (user's numbers):

| Metric | Tailscale | Native P2P |
|---|---:|---:|
| Path | host/host UDP | srflx/srflx UDP |
| RTT avg / max | 40.7 / 87 ms | 69.3 / 129 ms |
| Est. video delay avg | 63.6 ms | 112.6 ms |
| Jitter buffer avg | 30.1 ms | 66.6 ms |
| Receive-to-decoded avg | 34.5 ms | 70.5 ms |
| Encode / decode avg | 9.2 / 4.3 ms | 7.1 / 3.9 ms |
| FPS avg / max | 31.7 / 56 | 25 / 32 |
| Mbps avg / max | 3.1 / 11.4 | 1.6 / 3.3 |
| Loss max | 2.3% | 5% |

Findings:
1. Same media stack in both modes. Video and input use the viewer's own
   WebRTC connection to TailRTC on the Mac in both cases; the only Mac
   differences for a remote viewer are the candidate list (LAN IPv4 + STUN
   srflx, no Tailscale) and `tailscale_only` off. Same encoder
   ("VideoToolbox Low Latency" rate control for H.264), same congestion
   control and caps (4 Mbps start, 25 Mbps cap unless Data Saver), same
   jitter buffer code on the phone. The HUD reads both modes from the same
   getStats() fields. No extra forwarding, copy or reliable queue: the
   tunnel only carries `/api`.
2. Jitter buffer: the phone set `jitterBufferTarget` from RTT, 30 ms from
   20 ms RTT and 50 ms from 80 ms. Chrome treats the target as a floor, so
   the measured averages are those floors: 30.1 ms on Tailscale (RTT 41) and
   66.6 ms on P2P (RTT 69, often above 80). This explains about 36 ms of the
   49 ms gap in estimated delay. "Low Latency" in TailRemote is the Mac
   encoder's rate control; it never touched the receive buffer.
3. 32 fps / 3.3 Mbps cap: Data Saver asks for exactly 30 fps and 3 Mbps
   (the encoder's 0.5 s burst allowance gives a little over 3). Stream
   settings are stored per web address, so the P2P page keeps its own
   choice, separate from the Tailscale page; the slow-network hint and the
   slow-connect screen both offer Data Saver. Not proven from the data;
   the copied report now records the mode, requested fps, target and
   available bitrate.
4. RTT 41 vs 69 ms: different network routes. Possible cause: Tailscale can
   use a direct IPv6 path, while the remote viewer only offers the Mac's
   IPv4 LAN address plus an IPv4 STUN address, so P2P goes through the
   carrier's IPv4 NAT. Unverified; the HUD now shows IPv4/IPv6 and
   `tailscale status` on the Mac shows which address Tailscale uses.

Changes:
- `web/jitter-policy.js`: the target follows measured network jitter (2x the
  10 s p90, 10 to 60 ms), rises 10 ms (to 80) for 10 s after a freeze, 2%
  loss or 3 dropped frames, and comes down 10 ms per 3 s at most. LAN
  behaviour unchanged. Chrome's own estimator still adds what the network
  needs. Stream panel (Detailed HUD): Auto, browser default, 10, 20, 30 or
  50 ms for A/B tests.
- HUD and copied report: p50/p95/p99, network jitter, jitter buffer actual,
  set and browser target, requested vs actual fps, Mac target vs actual
  Mbps, Mac available bandwidth estimate, IPv4/IPv6 path, resolution,
  decoder, stream settings. The Mac now always reports target bitrate,
  available bitrate and its RTT in session stats (before: trace only).

Real input-to-display test (not automated): film the phone and the Mac
screen together with a 240 fps camera, tap a button that changes the
screen (for example a key press in a text field), and count frames from the
finger touching the glass to the change on the phone. Ten taps per mode,
same place and settings; report median and worst. The HUD estimate leaves
out capture and display, so it reads lower than this.

### Phone tests with ADB and the fixes in 2.4.30 (2026-12-25)

Two 60 s rounds per path (user, Xiaomi 15 Ultra, Singtel 4G, 60 fps
requested). Round 2: RTT avg 43 ms Tailscale vs 72 ms P2P; jitter buffer
79.1 vs 47.3 ms; est. video delay 115.5 vs 98.2 ms; loss 2.16% vs 0%;
fps about 30 on both at 19 to 20 Mbps. The 80 ms jitter buffer target was
set in 60 of 60 Tailscale samples and 0 of 60 P2P samples. Round 1:
Tailscale went through the Singapore DERP relay and still had the lower
RTT (37.7 vs 67.0 ms).

Root causes confirmed in code and data:
1. Jitter buffer: 2.4.27's policy raised the floor 10 ms per second of 2%
   loss, up to 80 ms, and held it; Tailscale's lossy round pinned it at 80
   (actual 79). On P2P its 10 to 20 ms targets left the actual at 47 ms:
   Chrome's own estimate. A page target can only add delay. Fix: removed
   `jitter-policy.js` and the test setting; the page leaves the target to
   the browser (0 only under 3 ms RTT, as before 2.4.26). TailRTC's
   playout-delay header (sender bounds) is unchanged.
2. Missed taps after a scroll: in touchscreen mode a touch during a fling
   only stopped it, for the whole fling (up to about 0.9 s with scroll
   friction 5.5/s). The remote picture lags, so the page often already looks
   still and the tap seems lost. Now only a fling still above 180 px/s (as in
   the other modes) is caught; on the slow tail a tap clicks.
3. No local feedback in touchscreen mode (no cursor): a ring now shows at the
   finger when a tap is sent. It confirms sending only.
4. Mac: inbound DataChannel messages over 256 pending items (main thread
   busy) were all dropped, clicks and keys included. Now only moves, wheel
   and microphone blocks are dropped; buttons, keys, text and magnify always
   go through. Check for past drops with
   `log show --last 1d --predicate 'eventMessage CONTAINS "pending delivery ceiling"'`.

Checked, no change:
- Input transport: buttons, keys and text go on the reliable ordered
  `input` channel with coordinates in each button message; moves on the
  unordered `mouse` channel. Same channels on Tailscale and P2P, no tunnel.
  Touchscreen taps are sent at touchend with no timer (direct mode keeps its
  150 ms thumb-zoom wait). The Mac counts a second tap within 0.48 s and
  5 px as a double click, as macOS does.
- Encoder: real time, no frame reordering, MaxFrameDelayCount 0; capture
  minimum interval 0.85/fps. About 30 fps at 60 requested follows the
  content (ScreenCaptureKit sends frames on change); no cap found.
- RTT gap of about 29 ms: carrier routing (Tailscale's DERP relay in
  Singapore was faster than the direct public path). Not addressed.

### Disconnect button (2.4.31)

Why a Mac could keep showing apps on the virtual display after the phone
left:
- A backgrounded Chrome tab keeps its WebRTC connection and RTCP going, so
  the Mac rightly sees a viewer still connected; nothing said otherwise.
- On a remote (native P2P) page, the viewer's session delete on page exit
  goes through the service worker and the tunnel, which close with the page,
  so it rarely arrives; the Mac then waits for its liveness timeout (7.5 s
  after RTCP stops, 45 s if it never saw RTCP).
- After a session ends without a word, the main display and cover go back
  after 15 s, display modes after 3 s, and windows the app manager moved to
  the virtual display stay there (restoring them was manual).

Fix: a Disconnect button in the viewer toolbar (in More on phones) calls
`POST /api/sessions/<id>/disconnect`. The Mac closes the session and, when it
was the last one, gives the screen back at once: main display and cover (as
the Mac keyboard escape does, until the next viewer connects), display modes,
and the app manager's moved windows. Older Macs get the plain session
delete. On a remote page the viewer then tells the bootstrap page, which
closes the direct link and shows the list of Macs. Dropped connections keep
their grace periods.

### Mini window and screen re-layout after coming back (2.4.32)

Re-layout when the phone comes back from another app: after the page is
frozen or its network stops, the Mac ends the session (7.5 s), then 3 s
later put the virtual display back to its size before the phone fitted it,
and 15 s later moved the main display (menu bar, Dock; macOS swaps the
windows of the old and new main display) back to the Mac. On return the
phone reconnected, fitted the virtual display again and the main display
moved back: two resizes and two window swaps. Now a dropped connection keeps
the virtual display's size (physical displays are still put back); the
Disconnect button restores it. The 15 s main display grace is unchanged.

Mini window: a toolbar button (More on phones) puts the picture in system
picture-in-picture (standard API on Android Chrome, presentation mode on iOS
Safari). While it plays the page is not frozen, so the session stays up.
Automatic entry on leaving is desktop Chrome only (Chrome 134, top frame).

### Taking the Mac back at the Mac (2.4.33)

While the cover is up, a key press or click from the Mac's own keyboard,
trackpad or mouse (any event not posted by TailRemote itself) shows a
message on the cover for 8 s: press Control-Option-Command-Esc to end the
remote session and get the Mac back. The cover is left out of the stream,
so the viewer doesn't see it. A touch by accident ends nothing.

The key combination (from the Mac itself, not from a viewer) now takes the
Mac back fully: viewers get `local-takeover` (they stop and show Reconnect
instead of reconnecting by themselves), sessions close, and the cover,
keyboard light, main display, display modes (the virtual display's too)
and windows moved by the app manager are put back. Before, it only took
the cover off and the main display back. The virtual display itself is not
removed: removing it deletes its saved setup.

Keyboard light: it is turned off with the cover and put back when the
cover is released. When a phone left without the Mac noticing, the cover
and the light stayed until the session timed out. Disconnect and the key
combination now release both at once.

### 2.4.34: keep the layout while the phone is in the background

How each way of leaving reaches the Mac:

- Disconnect button: the Mac is told and gives everything back at once.
- Tab closed or page navigated away: `pagehide` sends DELETE, and a normal
  `pc.close()` sends a DTLS close_notify that TailRTC turns into an
  immediate disconnect.
- Page killed (or frozen in the background, or the network gone): nothing
  arrives. The Mac only sees silence (no RTCP or DataChannel traffic for
  7.5 s). A killed page and a frozen one can't be told apart this way.

So the viewer now sends `viewer-paused` on `visibilitychange` to hidden and
`viewer-resumed` when visible again. If the last session goes silent after
`viewer-paused` (and wasn't closed on purpose), the Mac holds: cover,
keyboard light, main display, display modes, app-manager follow and
autofit all stay, for N minutes (default 3; 1, 3, 5, 10 or 30; or off),
set in the app manager's settings tab (`POST /api/background-hold`,
stored as `backgroundHold` / `backgroundHoldMinutes` in settings.json).
A viewer connecting again ends the hold with nothing changed. When the
time runs out, the page is taken as killed and the Mac is given back as
Disconnect does (`giveMacBack`). The Mac keyboard escape ends the hold too.
A silent drop without `viewer-paused` (network, crash in the foreground)
keeps the old timings.

Disconnect, the hold running out and the Mac keyboard escape no longer put
the virtual display back to its old size: only TailRemote shows it, and
keeping the phone's size means the same phone connecting again needs no
resize. Windows still go back to the Mac's own screens.

Viewer: in touch mode on the virtual display, the fit is now sent before
the stream connects (when the size differs). Before, the stream connected at
the old size, the fit followed, and the Mac's `reconnectRequired` made a
second connection and a second layout pass.

### 2.4.36: the cover holds the Mac's own input back

Seen on 2.4.35: with the cover up, typing at the Mac showed no hint and the
keys went into the app on the virtual display. Two causes:

- The hint was drawn, but with no cover picture the built-in screen's
  backlight is at 0, so it couldn't be seen. The screen is now lit (0.4)
  while the hint shows, then dimmed again.
- The cover only watched the Mac's input (a global monitor); nothing held
  it back. Now an event tap (HID level, session level if refused) holds
  back the Mac's own keys, clicks, pointer movement and scrolling while the
  cover is up. Events posted for a remote viewer carry a marker in
  eventSourceUserData (PlatformInputSession, also inside the input daemon)
  and pass. Control-Option-Command-Esc is caught in the tap and takes the
  Mac back. Without Accessibility access the tap can't be made and it falls
  back to watching only.

### 2.4.37: windows back after a drop, fill again after a reconnect

Seen on 2.4.36: windows moved to the phone didn't go back after the phone
left, and after reconnecting some apps were no longer filled.

- A connection that went silent without `viewer-paused` (or with the hold
  off), and a page that closed with DELETE, only put the physical displays
  back; windows stayed on the virtual display. Now, after the main display's
  wait (15 s), the Mac is given back fully, windows included
  (`scheduleDropRestore`). A viewer connecting again cancels it.
- Restoring right after the main display moved back could be undone by
  macOS rearranging windows for the new layout. `giveMacBack` now waits
  800 ms after a main display switch, and each restored window is checked
  and set again (up to 4 tries, 400 ms apart) if it didn't land.
- The viewer remembered that it had turned autofit on, so after Disconnect,
  the hold running out or the Mac keyboard (which turn it off on the Mac),
  a reconnect in the same page never turned it on again. Now every first
  frame of a new connection sends it again.
- A window that was already on the virtual display when touch mode took
  it over (opened there, dragged there) was "put back" onto the virtual
  display. It now goes to the middle of the Mac's main screen.

### 2.4.38 and 2.4.39: two-finger right click, a strip for the dock buttons

- Touch screen mode: a two-finger tap anywhere right-clicks where the last
  one-finger tap left the cursor (it used to click under the fingers). For
  the first 180 ms after the second finger lands, a pair needs 32 px of
  movement (instead of 12) to become a scroll or pinch, so quick taps that
  spread a little as they land still count.
- Touch screen mode: the stage ends above a strip at the bottom
  (`body.dock-strip`) holding the keyboard, Apps and hold-key buttons, so
  they never cover the picture. The screen fit sizes the Mac's virtual
  display for the smaller stage; switching mode refits.

### 2.4.40: a lower bar that folds away, buttons that stay on screen

The 2.4.39 strip was too tall. Now (`web/dock-layout.js`):

- The bar is 42 px plus a bottom pad that reaches into the home-indicator
  area (`max(4px, safe-area - 14px)`), with 34 px buttons in a row.
- A fold button hides the bar: the picture takes the room back (refit) and
  a small handle at the bottom opens it again.
- The arrange button turns on arranging: buttons are then dragged, not
  used (capture-phase handlers on the viewer). Dropped on the screen, a
  button stays there (its center in fractions of the viewer); dropped on
  the bar, it goes back in. Kept in localStorage `tailremote.dockLayout`.
  Outside arranging, a button on the screen works as before (dragging the
  keyboard button still moves the mouse, the hold key still holds).
- Other modes are unchanged: the buttons go back to their old places.

### 2.4.41: the top toolbar joins the bottom bar

In touch screen mode the top toolbar (input mode, display, More, the
update button when there is one) moves into the bottom bar, after the dock
buttons, as a row of icons. It is always shown there (the auto-hide no
longer applies), More opens upwards, and it folds away with the bar. Other
modes keep the toolbar at the top.

### 2.4.42: one look for the bar, panels from the bottom, every touch mode

- Everything in the bar (dock buttons, toolbar buttons, the bar's own
  tools) is a 36 px rounded square, no border or shadow, 18 px line icon,
  the same pressed look. The input mode button showed an empty box on
  phones (its text label was hidden, and the phone rule hides its icon);
  it now shows the current mode's icon. Arrange moved into More (Mac group)
  to keep one row on small phones; a Done button shows in the bar while
  arranging.
- Panels (display, stream, apps, update) open upwards from the bar instead
  of under the old top toolbar.
- Mouse and direct modes use the same bar; in mouse mode the mouse buttons
  sit on top of it. The touch fit still applies to touch screen mode only.

### 2.4.43: the everyday buttons in the middle of the bar

Keyboard, Apps and the hold key are centered in the bar whatever else is
there; input mode and display sit on the left, More, the update button and
the fold or Done button on the right. The toolbar element stays whole in
the bar (`display: contents`), so its buttons are placed with `order`.

### 2.4.44: two modes on the virtual display, names on a long press

- On the virtual display the input mode button switches between mouse and
  touch screen only. Direct (zooming in on the Mac's own big screen) is
  offered only for a physical display; a saved Direct choice becomes touch
  screen when the virtual display is shown.
- Press and hold a button in the bar (or one kept on the screen) for about
  half a second to see its name above it; letting go then doesn't press
  it. The hold key is left out. A one-time toast tells about it.

### 2.4.45: no top handle while the toolbar is in the bar

With the bar folded, the old top handle (`#revealBar`) could still appear
after the toolbar's auto-hide and a tap did nothing: it reveals the
toolbar, which is inside the folded bar. It is now hidden whenever the
bar is in use (`body.dock-active`), folded or not.

### 2.4.46: one pop-up at a time

The More menu and a panel (display, stream, apps, update, unlock) could be
open together: a tap on More didn't close the panel, because the panel
only closes on taps outside the toolbar. Opening More now closes the
panel, and a panel opening (`tailremote:panelopen`) closes More. Panels
already replace each other (one dialog).

### 2.4.47: mini window on its own where allowed; keyboard "shrink" or "push up"

- Automatic mini window: Chrome on a computer (134+) asks the page through
  the media session action `enterpictureinpicture`, but only for audible
  media in the top frame (so the Tailscale page with sound on; not the
  remote page, whose viewer is in a frame). The viewer now registers that
  handler and sets `autoPictureInPicture`. Chrome on Android has no
  automatic mini window for this kind of page yet (a flag was being added
  in late 2025; not on by default), so phones keep the button.
- Keyboard up: the page resizes (`interactive-widget=resizes-content`),
  so the picture used to shrink into the smaller stage. A switch at the
  bottom right, shown only while the keyboard is up, picks "shrink" (as
  before) or "push up": the zoom fits the picture to the stage size from
  before the keyboard (`setFitLock`), so it keeps its width and the top
  goes off the screen, kept with the text cursor above the keyboard.
  Remembered in `tailremote.kbView`.

### 2.4.48: switching apps on the virtual display

Why an app switch still resized things: per-app widening. An app that
won't get as narrow as the phone's screen (Claude, some Electron apps)
gets a wider mode of the virtual display while it is in front, and the
display goes back to the base size when another app comes to the front.
Each switch to or from such an app is a display mode change, so the
picture on the phone rescales and the window is fitted again. Switching
between apps that fit changes no mode. Also, a window that already filled
the screen was placed again (same frame) on every switch; that is skipped
now (`fitOnDisplay`, not `prepare`).

### 2.4.49: the page behind the mini window

While the picture is in the mini window, the page shows a short note and
a "Back to full screen" button over the picture (which stays in place, so
the browser keeps feeding the mini window) and hides the bar and other
controls. A web page can't send the browser to the background, so going
to the home screen stays the user's swipe.

### 2.4.50: Dock to the phone, quit from the app manager, display icons

- Touch mode on the virtual display: a window brought to the front that
  was never placed is taken over and filled on the virtual display even
  when it is on the Mac's own screen, so clicking an open app in the Dock
  (on the virtual display) or Command-Tab brings it to the phone. It goes
  back with everything else when the phone leaves.
- App manager: no Put back buttons (windows go back when the phone
  leaves). Each app has a small ×: first tap arms it, second asks the app
  to quit normally (`POST /api/apps/quit`, NSRunningApplication.terminate;
  the app shows its own dialog for unsaved work). The tabs and a small
  round close moved to the bottom; the top row and the full-width close
  are gone.
- The display button's icon: a dashed screen with a V for the virtual
  display, a laptop for the Mac's built-in screen (`builtIn` in the
  display list), a monitor otherwise.
- Keyboard up: the bar used to hide only its buttons and keep its room,
  leaving an empty black strip above the key bar. Now the bar and its room
  go (`body.dock-kb`) and come back when the keyboard closes.
- Stream mode buttons (Maxxing, Data Saver) get icons.

### Push up behind the keyboard again on the remote page (after 07d1f2d)

Report (Jay): after installing the new build (and the remote page as an
app), push up hid the bottom again. Cause: the viewer runs in a frame of
the remote page, and only the top page's viewport setting decides how
the keyboard takes room. The viewer page has `interactive-widget=
resizes-content` (the page gets shorter, 2.4.54's case); the remote page
didn't, so Chrome used its default (only the visual viewport shrinks): the
frame kept its full height behind the keyboard and the viewer inside it
never saw the keyboard's room. The remote page now has the viewer's exact
viewport setting (also no page zoom). Test in tests/remote-pwa.test.mjs.
Worker deploy only.

### Remote page as an installable app; pairing kept (after 2.4.58)

Report (Jay): the Native P2P page on the Cloudflare address offered no
"Install app" in Android Chrome, while the Tailscale page did; a web-view
wrapper app opening the same address asked to pair again.

Differences found (Tailscale viewer `web/viewer.webmanifest` vs remote
`web-remote/_tr/manifest.webmanifest`):
- Icons: the viewer lists `/icon.svg` (any, maskable) and `/icon-180.png`;
  the remote manifest had `"icons": []`. Chrome won't offer install without
  a usable icon (a 192 px and a 512 px one, or an SVG "any"). This is the
  cause. No `id`, no `launch_handler`, no icon links in the page either.
- Service worker: the viewer has none; the remote page registered its
  viewer worker (`/sw.js`, scope `/`) only on Connect. Not needed for
  install in current Chrome, but it is now registered when the page opens
  (same script and scope), so the installed app starts with it in place.
- Served files: checked under `wrangler dev`: the manifest is
  `application/manifest+json`, icons `image/png` / `image/svg+xml`, all
  with the page headers (no-cache, nosniff, no-referrer, COOP same-origin);
  `/v1/ws` answers `challenge`. No CSP on either page.

Fix:
- `web-remote/_tr/icons/`: the TailRemote icon as 192 and 512 PNG, a
  maskable 512 PNG (full-bleed background, icon inside the safe zone), the
  SVG and the 180 px apple-touch icon. All under `/_tr/`, which the viewer
  worker never forwards to the Mac.
- Manifest: `id` and `start_url` `/_tr/` (no pairing data: the QR's secret
  is in the hash and dropped from the address bar before anything else),
  scope `/`, standalone, `launch_handler` focus-existing, the icons.
- Page: icon links; an "Install TailRemote on this phone" button when the
  browser offers install (`beforeinstallprompt`), a one-line manual hint
  otherwise, nothing when already installed.
- Pairing kept: the device key and paired Macs are in IndexedDB on the
  Cloudflare origin. An app installed from Chrome shares Chrome's storage
  for that origin, so it keeps the pairing. A separate app (another
  browser, a web-view wrapper) has its own storage and pairs once on its
  own; that is expected and keeps the key non-exportable. The page now
  asks the browser to keep this storage (`navigator.storage.persist()`)
  once a Mac is paired, logs the answer, and the empty list says that each
  browser or app keeps its own pairing.
- Existing error texts already tell apart: no IndexedDB, storage blocked
  (private mode), a key that couldn't be used (pair again), the Mac
  removed this phone (`not-paired`, no automatic retries), and signaling
  failures by stage.
- Tests: `tests/remote-pwa.test.mjs` (manifest fields, icon files and PNG
  sizes, links, the worker leaving `/_tr/` alone).
- No change to the Mac app for this; deploy the worker again.

### 2.4.58: taking the Mac back with the key combo brings the windows home

Report (Jay, 2.4.57): after Control-Option-Command-Escape at the covered
Mac, apps on the virtual display stayed there instead of coming to the
MacBook's own screen. Two causes:
- The key combo switches the main display back first (escape), then calls
  `giveMacBack`, which only waited for macOS to settle the screens when the
  main display was still switched, so on this path it didn't wait and
  macOS's own rearranging undid the window moves. The combo now notes
  whether the main display was switched before the escape and passes it in.
- `restoreAll` only knows windows TailRemote moved. Windows an app opened
  on the virtual display while it was the main display had no record and
  stayed on a screen nobody sees. `giveMacBack` now also moves every regular
  app window still on a virtual display into the middle of the main screen
  (`evacuateVirtualDisplays`, made to fit, looked at twice), on every way of
  giving the Mac back (key combo, Disconnect, a drop, the hold running out).

### 2.4.57: three-finger swipes; one-tap copy and paste

- Three fingers on a Mac host, like the trackpad: swipe left or right
  switches the Mac's desktop (Control + Right / Left), up opens Mission
  Control (Control + Up), down shows the app's windows (Control + Down);
  once per swipe, after 64 px. Zoomed in, with the keyboard up, or on a
  Windows / Linux host, three fingers still move the picture as before.
  Works in touch screen and mouse mode. Tests in tests/input-touch.test.mjs.
- Clipboard: both ways already existed and stay automatic: the Mac's
  clipboard comes to the phone when it changes (written straight away where
  the browser allows; where it needs a tap, a small Copy prompt shows just
  then), and the phone's clipboard goes to the Mac before a Cmd+V. New: a
  paste into the phone's own keyboard (its Paste, or a clipboard suggestion
  that arrives as a paste) now goes onto the Mac's clipboard and is pasted
  there with Cmd+V (Ctrl+V on Windows / Linux), so line breaks stay text and
  pictures work. A clipboard suggestion that a keyboard types in as plain
  text is still typed. App manager settings: "Sync the clipboard with the
  Mac" (on by default; this phone only); off, Mac copies stay on the Mac and
  phone pastes are typed. No clipboard buttons in More. Tests:
  tests/soft-keyboard-paste.test.mjs.
- Answers from reading the code, no change: pinch zoom only enlarges the
  stream the phone gets (the whole screen, at the size the stream settings
  allow); there is no "send just the zoomed area at full detail". The Mac's
  sound already comes to the phone (the sound button, an audio track).

### Reconnect on its own; signaling on Cloudflare (after 2.4.56)

Report (Jay): connected at home over Wi-Fi with Tailscale on; after turning
Tailscale off the phone couldn't connect again. Cause: the bootstrap page
and the signaling service were only reachable at the Mac's Tailscale Serve
address (`ts.net`), and the page didn't reconnect by itself. Path choice
was never the problem: once signaling is reachable, ICE picks the LAN path
on the same network and a direct (hole-punched) path elsewhere.

- Bootstrap (`web-remote/_tr/app.js`): after a drop (connection failed or
  closed; "disconnected" for more than 4 s; a network change while the link
  isn't connected) it connects again on its own, waiting 1, 2, 4, 8, 15, 30,
  30, 30 s between tries, at once when the phone comes back online or the
  page back to the front; "Reconnect now" skips the wait. Not after the
  Disconnect button, and not for errors a retry can't fix (no longer paired,
  an answer not signed by the pinned Mac key: `error.permanent`).
- `signaling/cloudflare/`: the same hub (`core.mjs`) in a Durable Object,
  WebSocket at `/v1/ws`, `/healthz`, and the bootstrap page as static assets
  with the Node server's headers. No HTTPS long polling there. Deployed by
  the user with their own account (`npx wrangler login`, `npx wrangler
  deploy`); then the Mac's Signaling Server setting gets the workers.dev
  address and the phone pairs again. Tests:
  `signaling/test/cloudflare.test.mjs` (fake sockets on the real hub).
- No change to the Mac app or its build; the bootstrap files are served by
  the signaling host, so the reconnect takes effect where that host reads
  `web-remote/` (git pull) or after the Cloudflare deploy.

### 2.4.56: quit feedback; one keyboard state

- Quitting an app from the app manager: after the request the page looks
  for up to about five seconds whether the app is gone, and says so
  ("Quitting…", then "has quit"). If it is still running it most likely
  waits on a question on the Mac (save changes?): the page says so and
  marks the app "Waiting on the Mac" until it goes. If the app refuses the
  request, the page says that. The list isn't blocked while it looks.
  New strings in all nine languages; I18N_VERSION updated.
- Keyboard state: whether the soft keyboard is up now has one source. The
  keyboard code (key bar shown or hidden) tells the zoom with
  `setKeyboardOpen`, and every rule goes by `zoom.keyboardOpen`: push up,
  hand moves, the touch fit pause and the home screen app viewport check.
  Before, each worked it out from the inset, the push-up sizes or the key
  bar, which is how 2.4.54's bug came about. Keyboard down also ends push
  up and forgets a hand move. Push up may place the picture above the
  stage's bottom without an inset. tests/zoom-push.test.mjs: 4 tests.

### 2.4.55: open button where the fold button was

The button that brings the folded bottom bar back was a small pill in the
middle of the bottom edge, right over the Mac's Dock, so it got in the way
of switching apps. It now sits at the bottom right, the same size and spot
as the bar's fold button, so folding and opening happen in one place.

### 2.4.54: push up on Android with the key bar off

Cause, from Jay's screenshots: the page is set to `interactive-widget=
resizes-content`, so on Android the page itself gets shorter when the
keyboard opens and the keyboard adds no offset; with the special key bar
off (display: none) the inset given to the zoom was 0. Push up only lined
up when the inset was above 0, so the picture stayed centred in the
shorter stage, cut at the top and the bottom (input box and Dock hidden).
Push up now runs whenever push mode is on with the keyboard up (fitLock
set), and moving the picture by hand works there too; a hand move is
forgotten when push up starts or ends. tests/zoom-push.test.mjs covers it
(the no-inset case fails on 2.4.53: bottom at 625 instead of 450).

### 2.4.53: browser full screen button; push up readout

- The browser's full screen button (#full) showed at the left of the
  bottom bar on phones: it was always hidden on touch screens by a plain
  rule, which the bar's button rule (display: grid !important) outranked
  from 2.4.42 on. It is hidden on touch screens again, in the page script
  and with a stronger rule. It is not part of the bottom bar's design.
- Push up readout: a long press on the keyboard view switch shows the
  numbers push up works from (window and visual viewport sizes, key bar
  edges, stage, picture top and bottom, target, and why it did or didn't
  move: aligned / clamped / fits already / moved by hand / zoomed in).
  `window.__tailremotePushNumbers()` gives the same text from a computer
  over USB. No user data in it.

### 2.4.52: fixes from trying 2.4.51

- Pin button showed in the bottom bar: 2.4.51 took it out of More, and the
  phone was most likely still using its old copy of style.css, which had
  no rule to hide it. The button is now hidden by the page script on touch
  screens, and the Mac sends the page files with `Cache-Control: no-cache`
  so a phone checks for a new copy each time instead of mixing old and new
  files (Server.swift, both the direct and the tunnelled path).
- Push up: the picture's bottom goes onto the measured top edge of the key
  bar (open or folded) or the keyboard (`setPushBottom`), not the sum of
  insets, which missed the folded key bar.
- Display menu rows carry the same kind icon as the display button.
- Bottom bar: every button and group is centred on one line.

### 2.4.51: fixes from trying 2.4.50

- Push up now moves the picture up by exactly the keyboard's (and key
  bar's) room, so its old bottom edge sits on the keyboard's top edge and
  only the top is cut (`alignPushed`). Before, the text-cursor anchor
  logic could cut much more of the bottom.
- The shrink / push up switch uses icons (names on the buttons' labels).
- No pin button on touch screens (the toolbar is in the bottom bar).
- The stream item in More ("Maxxing") showed no icon: a phone rule hides
  that button's icon in the top toolbar; it now shows in More.
- The app manager's × buttons are round (dialog button padding made them
  oval).
- App manager: no Switch or Move here buttons. A tap on a window row is
  the whole thing: it is moved onto this screen (or, already here, filled
  again), brought to the front, and the panel closes. Only the quit ×
  stays.

## 9. Open items

- Collect the Mac-side log for the baseline run.
- Swift code in this branch is not compiled in the sandbox (no Swift
  toolchain); it must be built on the Mac with the usual command.
- Bundle size: record before/after on the Mac build. Expected: TailRTC +~2 KB,
  Swift Remote/ ~1,000 lines; `web-remote/` and `signaling/` are not in the
  app bundle (`build.sh` copies `web/` only).
- The bootstrap page is trusted code on the signaling origin (D3). Add SRI /
  a pinned hash check, or move to a native client.

### 2.4.59: faster remote start; quicker recovery after the background

- The phone no longer waits for ICE gathering to "complete" before sending
  its offer (remote page and the viewer's media session). On mobile data,
  gathering often completes only when a slow STUN server times out (up to
  3 s per session); now it stops 250 ms after the first public (srflx)
  address, still capped at 3 s.
- Back from the background after more than 3 s, the remote page pings the
  Mac over the tunnel. No pong within 1.5 s means the Mac already dropped
  the link, so the page reconnects at once instead of waiting for the
  browser's consent checks to fail (often 10 to 30 s).
- Timings in the diagnostics: `ice-gather` (time, why it stopped, candidate
  counts), `first-frame` (time from tapping the Mac to the first picture),
  `resume-check`. The badge shows link and picture times for 6 s.
- Remote page changes need a Worker redeploy; the viewer change
  (web/session.js) needs a Mac rebuild.

### 2.4.60: steadier reconnects, slow links and touch

- Reconnects: the viewer marks a connection it drops to make a new one
  (`DELETE /api/sessions/<id>?reason=replace`); the Mac then waits 60 s
  before giving its screen, cover and windows back. Requests and the offer
  time out. The Mac asks its STUN servers together, not in turn.
- The remote page keeps the Mac's web files per Mac and version
  (`_tr/static-cache.js`, version from the `X-TR-Web` header) and accepts
  compressed text answers (`x-tr-encoding: deflate-raw`).
- Slow links: frames are skipped before the encoder while the send queue is
  too long (`maxSendQueueMs`, 80 to 250 ms by estimated bandwidth), instead
  of dropping the whole queue and sending a key frame.
- Touch: a tap that closes a menu doesn't click the Mac; finger scrolling
  uses the lossy channel; arrows and Del repeat while held; the bottom bar
  shows a slow or lost connection; back asks once before leaving.
- Mac: the menu shows viewers and can take the Mac back; quitting or
  updating puts windows and displays back first (3 s at most).
- Remote page changes need a Worker redeploy; everything else needs a Mac
  rebuild.

### 2.4.61: slow links, stalls, touch help

- Slow links: `tailrtc_pacing_floor_bps` lets the pacer go below 1.2 Mbps
  (to 300 kbps at least) once the queue delay is 60 ms or more and the link
  acknowledges less than that.
- Stalls: `web/link-watch.js` watches the packets received. The Mac sends a
  sender report every 500 ms even on a still screen, so 1.5 s without any
  packet is a stall: the viewer says so and drops new clicks whole.
- Control channel: `RemoteSendQueue.swift` sends answers in turns of 16 KB,
  urgent frames first, with 96 to 512 KB under way
  (`tailrtc_datachannel_unacked_bytes`).
- Touch: the gesture card (`web/gesture-card.js`) opens once and from More;
  More has two columns when the page is at most 520 px high.
- Mac: apps and icons are read off the main thread; a resolution left by a
  crash is undone at start; the direct card says the LAN is not encrypted.
- No remote page change: a Mac rebuild is enough, no Worker redeploy.

### 2.5.3: magnifier; unlock on the remote path, brightness, the connect screen

- Report (Jay): Unlock kept saying "Checking the Mac. Tap again." with the
  password saved. Cause: requests from the remote page carry no Host header,
  so the host refused every passkey request from it, and the page hid that
  behind the same line on every tap. Now the remote page's own name (the host
  of the signaling server address) is the relying party there. A phone set up
  over the Tailscale address sets up once more on the remote page. See Passkey
  unlock in DEVELOPMENT.md.
- Report (Jay): the Mac's brightness sometimes didn't come back after
  Disconnect. Cause: the phone had woken the screen, and the cover read its
  brightness before macOS had brought it back (`log show` for that day: the
  cover started 25 to 103 ms after the display came on, four times). See
  Brightness while covered in DEVELOPMENT.md.
- The remote page's own screens (`_tr/home.js`, `home.css`): one paired Mac is
  shown large, several as a list, none as the pairing steps; the drawing's
  screen lights up a step at a time while connecting, which can be cancelled
  (`connect(…, { signal })`). The step log moved to Connection details. A
  pairing link can be pasted, for an app whose storage is apart from the
  browser the camera opens (an iPhone Home Screen app). The viewer's
  connection screen has the same look while there is no picture behind it.

### 2.6.2: upstream 2.6.1 (trial)

- Wish (Jay): bring in what upstream did since 2.5.0. Its 134 commits up to
  2.6.1 are merged on the branch `merge/upstream-2.6.1`. As after 2.5.0, the
  number goes on from upstream's.
- New here: TailVision (the encoder's quality follows the picture and the
  link, up to 50 Mbps, with Data Saver beside it), HDR without a switch, pen
  pressure, Direct Network over TLS with a question on the Mac (once, always,
  no) and a list of trusted devices in the menu, press and hold in the two
  pointer modes (let go: right click, move: drag), a top bar on computers that
  can be moved sideways, steadier phone keyboards.
- Ours where the two disagreed: several devices on one Mac (upstream ends the
  first when another connects); paired phones don't go through upstream's
  question, their tunnel already proves who they are; touch screen mode and
  its gestures; one page in the main window; no official updates.
- "Allow once" ended with the connection, so a phone that lost it had to be
  allowed at the Mac again. It now outlives a lost connection by three
  minutes (`DirectAuthorization.reconnectGrace`); Disconnect ends it at once.
- On slow links ours stays around TailVision: frames are skipped before the
  encoder while the send queue is long (`skipWhileQueueIsLong`), and the
  pacing floor of `tailrtc_pacing_floor_bps` is used inside upstream's pacer.
- Gone with upstream: the HDR switch and the list of sleeping Macs to wake in
  the Stream panel, the looking for updates once a day.
- No remote page change: a Mac rebuild is enough, no Worker redeploy.
- Not tried yet: the Mac part was merged without a Mac. It has to be built,
  its XCTest suites run, and a phone tried with it.

### 2.5.28: full screen, and seven things around the picture

- Report (Jay): the browser window can't show the picture on the whole screen
  (ego lite). The viewer already used the browser's full screen, but said
  nothing when it was refused, kept a pinned toolbar over the picture and left
  bars where the display's shape differed. See "Full screen on a computer" in
  DEVELOPMENT.md. In ego lite every try ended with "not granted", but only from
  a page under automatic control, where Chrome refuses it as well; so what
  an ordinary click does there isn't known yet.
- Notes stay above the bottom bar in every input mode; they covered it in
  touch screen mode.
- After Disconnect only Reconnect (and Switch Mac) are left; the bars went on
  showing buttons that did nothing.
- Removing the virtual display takes two presses, on a larger button.
- Each input mode explains its gestures the first time, not only touch screen.
- Panels and the More menu are darker, to be read over a white window.
- The Stream button is called that, with the mode beside it in small.
- The More menu begins with the way to the Mac and the round trip.
- Not tried yet: full screen in a real browser window with a real Mac.

### 2.5.27: several devices, several Macs

- Wish (Jay): several devices on one Mac with only one operating it and
  control changing hands on request; several Macs from one device; no display
  opened twice.
- Several devices on one Mac: until now a new device ended the one before it.
  Now they stay, one operates, the others watch and can ask (see "Several
  devices on one Mac" in DEVELOPMENT.md). For the remote page a device is the
  paired phone together with the browser's own id.
- Several Macs from one device: all tabs of the remote page share one service
  worker, and it sent every request to the page that had connected last. A
  second tab with another Mac answered for the first one: its files, status
  and clicks on buttons went to the wrong Mac. The frame's address now names
  its page (`/?tr=<client id>&mac=<Mac id>`), the worker (sw-4) goes by it and
  takes it out before the request goes to the Mac, and the viewer keeps it
  when it changes its address. A request whose page is closed gets 503, not
  another Mac's answer.
- A display opened in a second tab still ends the first one, but only when it
  is the same Mac's: two Macs often have displays of the same name.
- **Switch Mac** in the viewer's More menu, when more than one Mac is paired
  (`&more=1` tells the viewer): the page shows the other Macs over the
  picture, leaves the current one as Disconnect does, and connects the chosen
  one.
- Needs both: this page for several Macs, and this version on the Mac for
  several devices. Either works with an older other half as before.
- Tests: `tests/remote-sw.test.mjs`, `tests/e2e/two-macs.test.mjs` (real
  browser, the Macs simulated), `tests/e2e/control.test.mjs`,
  `ControlDeskTests.swift`. The Mac's own connection code was tried with four
  simulated devices, without a picture. Not tried yet: two real devices on one
  Mac, with input, the pointer in the picture and refitting the display.

### 2.5.26: the virtual display after a start with the screens asleep

- Found while updating the other Mac over SSH with its screen asleep: twice
  the new version reported that macOS could not activate the virtual
  display's mode, and left it at another size. With the screen awake the same
  size was taken at once. It is now tried again when the screens wake. See The
  virtual display after a start with the screens asleep in DEVELOPMENT.md.
- Tests: `VirtualDisplayRestoreTests.swift`, with a stand-in for macOS. Not
  tried yet: a real start with the screen asleep.

### 2.5.25: Tailscale before the direct path

- Wish (Jay): local network, then Tailscale, then P2P. Until now the local
  network and the direct path started together and Tailscale came 5 s later
  (2.5.11). Now each way gets a head start before the next one joins it
  (`HEAD_STARTS` in `_tr/remote.js`): the local network 0.8 s, Tailscale 2 s,
  the direct path 3 s, then the relay, which is a little earlier than before.
  Shorter ones for automatic reconnects and after the relay. The first way
  that opens is used.
- The page takes the Mac's internet addresses out of the answer too
  (`holdBackDirect`) and adds them when it is their turn, so this works with
  any Mac from 2.5.11 on. For a Mac without Tailscale nothing changes: the
  local network and the direct path start together.
- The price: a phone without Tailscale, away from home, waits about 3 s for
  the direct path to a Mac that has Tailscale.
- The phone's public address stays in its offer, so the Mac opens its side of
  the direct path early. In a network that lets strangers' packets in, the
  direct path can then be up before its turn.
- The picture's own connection has all addresses of the way in use at once;
  the browser ranks the local network over Tailscale over the direct path.
- The path is called LAN also where the browser hides the device's own
  address.
- The keyboard light of 2.5.24: while the screen sleeps it reads 0 (seen on a
  Mac with macOS 26.6: 0 while asleep, also after a level was set; that level
  was there four seconds after waking it). That is how 0 got to be put back: a
  viewer that wakes the Mac. It is now set again until the light is seen on.
- Tests: `tests/remote-path-order.test.mjs`,
  `tests/e2e/remote-fallback.test.mjs` (real browser, the Mac's side
  simulated), `KeyboardBacklightTests.swift`. Not tried yet: a real phone with
  Tailscale away from home.

### 2.5.24: the keyboard light comes back

- Report (Jay): the keyboard light of this Mac went dark and never came on
  again. Found with automatic brightness on, a level of 0 and a dark room.
  The cover put back the level it had read when the viewer connected, also
  when that was 0, and macOS keeps such a 0 for good. Doing the same by hand
  gave exactly the state found; which session it was isn't known. See The
  keyboard light while covered in DEVELOPMENT.md.
- Tried on this Mac's own keyboard light with the cover's code, leaving the
  screens alone: on when the viewer connects, off, coming on while covered,
  gone and back at once, and stopped while covered. `KeyboardBacklightTests`
  has the same with a stand-in for macOS.
- Not tried: a light that macOS itself has turned off because the room is
  bright.

### 2.5.23: another Mac at home enters the disk password

- Report (Jay): after a restart only an SSH login from the other Mac at home
  got this one past its disk password; could the two do that for each other?
  Now the phone, connected to one, can unlock the other. The password is typed
  each time and kept nowhere. See Unlocking the disk from another Mac in
  DEVELOPMENT.md. The remote page needs its own deploy for its button.
- Tried against macOS's own sshd, run by the test with keys of its own: the
  words shown before unlocking, a running Mac, another machine at the address
  (no password sent), a wrong password (sent once), another address. Tried
  through the real routes against this Mac's Remote Login: running, and not
  recognized with another key.
- Not tried yet: a real restart. That macOS shows the same host key and those
  words before the disk is unlocked is taken from its manual and
  `sshd-keygen-wrapper`. If the key were another one, nothing is sent and the
  page says so.
- In one of the remote page's tests the Mac's Tailscale address could be
  missing after pairing again, when the computer was busy; it now waits.

### 2.5.22: updates that don't ask for the password

- Report (Jay): every update asked for the login password on the Mac, so
  another remote desktop app was needed to answer. The new version now gets the
  saved unlock password from the old one; see "Updating without a password" in
  DEVELOPMENT.md. When macOS does ask, TailRemote no longer waits for the answer
  before it goes online.
- `kSecUseAuthenticationUIFail` doesn't keep the login Keychain from asking, and
  `SecItemDelete` leaves an item saved by another build where it is (both
  measured on macOS 27.3). `SecKeychainSetUserInteractionAllowed` and
  `SecKeychainItemDelete` do what is needed.
- Tried with renamed copies of the release build and a made-up password: given
  to the new version and back without a dialog, refused to a copy with another
  signature and to a shell. The script was tried with stand-in apps: a normal
  update, one from a version that can't hand over, a wrong signature, and new
  versions that don't come up.
- Seen with the release build: online within half a second while macOS was
  still asking.
- The first real one, from 2.5.22 to 2.5.23: no dialog, and the phone was back
  after 14 s.

### 2.5.21: reachable at the login window

- Report (Jay): after a restart the Mac couldn't be reached until somebody had
  logged in to the desktop; another remote desktop app could be. Now there is a
  switch for it, Connect at the login window, off by default. See there in
  DEVELOPMENT.md. The disk password (FileVault) still comes first, at the Mac
  or over SSH: before that no installed program runs, theirs neither.
- Measured at the real login window with a small test program run as root
  (macOS 27.3): the screen can be captured, hardware encoding works, and
  `IOHIDPostEvent` moves the pointer and types into the password field.
  `CGEvent.post` hangs there. Clicks, double clicks, dragging, capitals and
  scrolling that way were checked on the desktop only.
- The service itself was tried on the desktop, as the user, with a local
  signaling server and Chrome: picture after about 1 s, everything outside
  `LoginWindowHost.allows` refused, gone when P2P is turned off or macOS ends
  it. Twice in ten runs macOS started its video encoder service more than a
  minute late, for two processes at once, and the picture waited for it; the
  cause isn't known.
- Not tried yet: the installed service after a real restart, the way over the
  internet from there, and the change to the desktop after the login.

### 2.5.20: a new connection before the old one is gone

- Report (Jay): the remote desktop on a computer kept dropping and coming
  back. The Mac's log had twelve drops of a relay connection within 80
  minutes, 1 to 18 minutes apart; the picture was back after 8 to 17 s, once
  after 51 s. Both sides stopped hearing each other at the same moment, while
  the Mac's own way to the relay lost none of 1,440 pings. So the cause is
  outside this app, on the viewer's network or its way to the relay. This
  version makes such a gap shorter; it doesn't remove it.
- **Early:** the remote page looks every 1.5 s, while in front, whether
  anything arrives from the Mac (`web-remote/_tr/link.js`). After 3 s of
  silence it makes a new connection next to the old one (`watchConnection` in
  `app.js`). If the old one is heard again first, the new one is dropped.
  Otherwise the running viewer page is moved over to it (`createTunnelSwitch`)
  and told so (`tr-new-link`), and makes a new picture connection at once when
  its own has stalled. The page isn't loaded again. Only when no new
  connection comes up within 10 s of the old one's end does "Connection lost"
  take over, as before.
- **Relay at once:** when the last path was the relay, an automatic reconnect
  asks for it along with the direct path (`relayNow` in `connect`), instead of
  about 3 s later. Connect pressed by hand still gives the direct path its
  head start.
- **Log:** see Why a connection ended in DEVELOPMENT.md. A direct attempt that
  the relay has overtaken is closed, so it no longer logs "no connection
  within 30 s".
- Measured in Chrome with a local TURN server that falls silent
  (`tests/helpers/relay-mac.mjs`), three runs each: moving picture again after
  14.5 to 15.0 s before, 5.8 to 5.9 s now. An older Mac with the new page:
  7.5 s (one run).
- `web-remote/` changed, so the page has to be deployed; an older Mac and an
  older page each work with the new other half.
- Not tried yet: the network that drops, Safari and Firefox, a phone.

### 2.5.19: buttons on the picture, on a computer too

- Report (Jay): 2.5.18 could only arrange the toolbar; a button couldn't be
  kept on the picture as on the phone. It was left out because it covers part
  of the picture; that is for the user to decide. See Arrange buttons (on a
  computer) in DEVELOPMENT.md.
- Not tried yet: Safari and Firefox.

### 2.5.18: the computer's toolbar in your own order

- Request (Jay): arranging the buttons, as on the phone, in the viewer on a
  computer too. See Arrange buttons (on a computer) in DEVELOPMENT.md.
- A toolbar too wide for its window used to stick out of its frame; it now
  drops its words, then moves buttons into More.
- Only `web/` changed: the Mac serves it, so there is nothing to deploy.

### 2.5.17: Files both ways, also over P2P and the relay

- Wish (Jay): files in both directions, and sending from the Mac's menu bar.
  How it works: Send files from the Mac and Files over P2P in DEVELOPMENT.md.
  Needs no deploy: the remote page and the signaling server are unchanged.
- Not SSH or SFTP: a browser speaks neither, and it would open a second way
  into the Mac. The files use the encrypted connection that is there.
- Tried with the app's own `HostController`, server and engine, the real
  remote page and Chromium on the same Mac, a made-up picture in place of
  ScreenCaptureKit: 60 MB each way direct (about 3 and 5 s), 20 MB each way
  through a test relay, and 24 MB each way at once with a line that was dead
  for 12 s in the middle. All arrived whole, and went on where they stopped.
- The same over a line of limited rate, with a picture made to need all it may
  (moving noise, 30 frames/s; Mbit/s):

  | Line down/up, round trip | Picture alone | While downloading | File down | File up |
  |---|---|---|---|---|
  | 25/8, 40 ms | 11.7 | 10.6 | 9.0 | 6.5 |
  | 20/5, 150 ms | 11.0 | 7.3 | 9.3 | 4.5 |
  | 8/2, 40 ms | 4.9 | 2.9 | 3.7 | 1.7 |
  | 3/1, 80 ms | 1.2 to 2.2 | 1.0 to 1.5 | 1.1 to 1.7 | 0.8 to 0.9 |

  The frame rate stayed at 30 on all but the last, where it was 16 to 30. An
  upload doesn't touch the picture, but the input shares its way: on 2 Mbit/s
  up it waited about 0.1 s longer meanwhile. A normal screen needs far less
  than this picture, so files get more of the line then.
- Judging the pace by each single piece got the download stuck at 0.1 MB/s
  next to an upload: every frame of the picture holds the line for a moment.
  It goes by the quickest of the last three now, and starts with one piece.
- Fixed on the way: removing a phone in the Mac's list didn't end its running
  session when its id had capital letters.
- Not tried yet: a drop on the menu bar icon by hand, the file chooser from the
  menu, a real phone (Android's download, the iPhone's share sheet), and a
  real relay.

### 2.5.16: Three switches for when you're away

- After a look at what a commercial remote desktop app offers that TailRemote
  didn't: stay awake while plugged in, lock when remote use ends, mute this Mac
  during remote use. All off by default. How they work: When you're away in
  DEVELOPMENT.md.
- Tried with the app's own `HostController` and engine and a real browser on
  the same Mac, a made-up picture in place of ScreenCaptureKit, and a counter
  in place of the Lock Screen: Disconnect, taking the Mac back, closing the
  page, coming back in time, a lost connection, a phone in the background, and
  a crash during a session. The sound output was really muted and came back
  each time; `pmset -g assertions` showed the assertion only while the switch
  was on.
- Not tried yet: whether ScreenCaptureKit still delivers the Mac's sound while
  its output is muted, and the real Lock Screen call.

### 2.5.15: The picture pauses while nobody looks

- Wish (Jay): the page often stays open in the background, or in front without
  being used. Keep the connection, show the last picture with a note, and send
  no picture meanwhile. How it works: Paused picture in DEVELOPMENT.md.
- Before: a connection nobody used went on with about 30 frames/s and
  0.3 Mbit/s over the relay, some 130 MB an hour.
- Measured with the app's own `MediaEngine` and engine, a made-up picture in
  place of ScreenCaptureKit, and a real browser on the same Mac: paused it
  sends 0.7 kbit/s (about 0.3 MB an hour) and needs next to no CPU; the new
  picture is there 0.3 to 0.4 s after waking, in the same connection. That
  was without sound: when it is on, it goes on and adds its own traffic.
- While paused the engine goes on with its sender reports, so the viewer sees
  no stall, and the Mac notices a viewer that is gone as it does with a still
  screen.
- The Mac itself stays awake with its display on, as during any connection.
- Tried with the installed app and a real computer over the relay: in the
  background for about two minutes, the real screen capture stopped and came
  back within about a second in the same connection. The app sent 255 kbit/s
  before and at most 10 kbit/s while paused (with the measuring itself in it).

### 2.5.14: More on a computer

- Question (Jay): the toolbar on a computer has far fewer choices than a phone;
  on purpose? Partly: input modes, soft keyboard, gestures and wider modes are
  for fingers. The app manager, shortcuts and the microphone were simply made
  for phones first. They are now under More in the computer's toolbar, and in
  the app manager windows keep their size and place there. See More on a
  computer in DEVELOPMENT.md.
- Files over a connection without Tailscale (direct or relayed) are still not
  possible, on any device.
- Adding a shortcut brings the whole editor into view; its buttons could be
  below the edge of the panel.
- Not tried here: moving windows on a real Mac from a computer, and the relay
  with it. The browser tests stand in for the Mac.

### 2.5.13: IPv6, and a relay for networks that let nothing through

- Report (Jay): on the office Wi-Fi the phone connects directly, a computer on
  the same Wi-Fi name doesn't: signaling, answer and signature fine, then no
  path in 17 s. Its details showed 6 public addresses for at most 4 sockets:
  that network gives IPv4 a new public port for every destination, so the
  port the Mac learned isn't the one its packets come from. The computer
  isn't in the tailnet either.
- IPv6: the answer now also has the address this Mac's own connections come
  from (`internetIPv6Address`; an answer from another of its addresses would
  be ignored). There is no address translation, so firewalls that let answers
  in are enough. It ranks below the public IPv4 address (`rankIPv6Last`):
  whoever connects over IPv4 today keeps doing that.
- Relay, optional (`signaling/turn.mjs`): Cloudflare TURN on the owner's
  account. Without its three settings nothing changes. Order: local network
  and direct; Tailscale after 5 s; the relay 1.5 s later, or right after 5 s
  without Tailscale, or as soon as the browser gives up. All of them go on
  until one opens (`firstPath`). After a relayed connection the next one waits
  1.5 s instead of 5.
- The relay is a connection of its own with only the relay's address in the
  offer; the Mac keeps it next to the first one (`relayKey`) and needs no TURN
  code, because the relay looks like any other peer address. The picture's
  connection gets the same servers from the page (`__trRemoteIceServers`).
- Security: the relay carries packets the two have already encrypted, and the
  answer is signed as before. The TURN key stays on the signaling server. A
  phone gets access for 12 hours, only through its Mac, which checks that it is
  paired; the server gives it only to Macs on its list, because anyone can
  connect there as a Mac of their own and the traffic is billed to the owner.
  Removing a phone doesn't end access it already has, which leads to the relay,
  not to the Mac.
- A phone that tries again ends what it left unfinished on the Mac, so
  retries don't run into "too many connections".
- Details: `path-checks` says how many checks each kind of address sent and
  got answered, without the addresses. The remote page's texts say "this
  device" instead of "this phone": it may be a computer.
- Files don't go over the relay either (not over any path without Tailscale).
- Result on that computer (2026-12-28): none of the direct ways was answered,
  IPv6 included; the relay connected about 7 s after the start.
- The key: `signaling/cloudflare/set-turn-key.mjs` tries it with Cloudflare
  before storing it. A Serverless SFU app's id and secret look the same and were
  stored first. The server took up to five minutes to restart with new secrets.
- Tests: `signaling/test/turn.test.mjs`, `tests/remote-path-order.test.mjs`,
  `tests/e2e/remote-fallback.test.mjs` and `datachannel-recovery.test.mjs` with
  a small TURN server (`tests/helpers/turn.mjs`), `RemoteIPv6Tests.swift`.
- Remote page and server changes need a Worker redeploy; IPv6 and the relay
  need a Mac rebuild. Old and new versions of either work together without
  the new paths.

### 2.5.12: one code for new and paired phones

- Report: once a phone was paired, the P2P card had only the list of phones
  and Pair a Phone. A paired phone that wanted to connect again found no code
  and no link.
- The card now always shows the code and Copy Link, with the page's plain
  address under them. Pair a Phone and Cancel are gone; the menu's entry is
  called Connect a Phone.
- Phone page: a link whose Mac (id and key) this phone is paired with connects
  at once; the code in it isn't used, so an old link works too. If the Mac
  has removed the phone meanwhile, it goes on to pairing with the same link.
  A phone that isn't paired pairs as before.
- Security: the code is on show more often than before (whenever the window
  is), under the same rules: single use, 5 minutes, and nothing is paired
  without Allow on the Mac.
- The code stays through a short drop of the signaling connection, so the
  window doesn't change its height each time.
- Tests: `tests/e2e/remote-fallback.test.mjs` (paired, removed, new, old
  link); `checkPhones` in `--ui-snapshot`.

### 2.5.11: one link that finds its own way; one page in the main window

- Question: can one link try the ways in order? The address of the remote page
  now does: the local network and a direct path at the same time (the browser
  prefers the local one), and the Mac's Tailscale address when neither has
  worked after 5 s, or as soon as the browser gives up on them. It stays one
  page, so pairing, settings and unlock are the same on every path. The path
  in use is shown as before.
- How: the Mac puts its Tailscale address in its answer as
  `a=x-tr-tailscale:` instead of `a=candidate:` (`holdBackTailscale`).
  Browsers skip that line, so a page from before this works as it did;
  the new page takes it out and adds it later (`heldBack`, `openPath` in
  `_tr/remote.js`). The Mac's signature covers it. The phone's own Tailscale
  address is still left out: the engine learns it from the first packet. The
  media session gets the Mac's Tailscale address only when the control session
  came over Tailscale. The Mac waits 30 s for a phone, the phone tries for at
  most 17 s.
- The signaling server sees the Mac's Tailscale address in the answer, as it
  already did the LAN addresses.
- After a connection over Tailscale, an automatic reconnect waits 1.5 s
  instead of 5 before it adds Tailscale.
- When the signaling server can't be reached there is nothing to fall back
  within: the page then offers a button, Open over Tailscale, to the Mac's own
  `https://….ts.net:7443`. A button, not a redirect: it is another address,
  with its own settings and unlock setup. The phone asks the Mac for that
  address while connected and only takes an https one under ts.net. Without
  Tailscale there is no button and no mention of it.
- Main window: one page instead of three. On top the best way that is set up:
  P2P, else Tailscale, else LAN / VPN (also while Tailscale is broken and the
  LAN link works). The others are below, under Other Ways to Connect, which is
  open by itself while nothing is set up or P2P still needs its server, and
  otherwise stays as the user left it. The Mac's name is the window's title.
- Tests: `tests/remote-path-order.test.mjs`; `tests/e2e/remote-fallback.test.mjs`
  (real browser, the Mac's side simulated; run by hand with `WEB_E2E_CHROME`);
  `RemotePathOrderTests.swift`. Once by hand with the real engine and this
  Mac's Tailscale address: added after 5.0 s, open 0.06 s later. Not tried
  yet: a real phone on a network where the direct path fails.

### 2.5.10: a signaling server set up by the user's AI

- Question: can the app put the Cloudflare part in place itself, or give a
  prompt for an AI? An address gives no right to deploy, and an API token
  pasted into the app would be a powerful secret to look after. So: a prompt.
- The app brings the server as a folder that stands alone
  (`Contents/Resources/SignalServer`, made by `scripts/pack-signal-server.py`
  from `signaling/` and `web-remote/`, about 300 KB). The server is then
  always the version the app was built with.
- P2P page, no server yet: Copy AI Prompt, the three steps, and Enter
  Address. The prompt (`SignalServerSetup.swift`) has the agent copy the
  folder, let the user sign in in the browser, deploy, check `/healthz` and
  give back the address. It must not ask for passwords or tokens, buy
  anything, or touch other Workers; it asks before it replaces a Worker of
  the same name or installs Node.js.
- An address is tried (`/healthz`) before it is used. When nothing or
  something else answers there: change it, or use it anyway.
- The Server button now opens a menu with the address in use, Change Address,
  and for a server on workers.dev a prompt that updates it in place (same
  name, same address: phones stay paired).
- Turning P2P on without a server no longer opens a question; it is on, and
  the page says what is missing.

### 2.5.9: P2P and phone unlock in the main window

- Report: connecting a phone over P2P and unlocking from the phone were both
  hidden in submenus of the menu bar icon. Now what is set up once is in the
  window, and the menu has what is switched often.
- Main window: a P2P page next to Tailscale and LAN / VPN. With no phone
  paired yet it shows the code by itself; later, Pair a Phone shows one. A
  code is made only while the page is on show, stays the same when one looks
  away and back, and is replaced when it runs out. Below it, each paired
  phone with how it is connected, and Remove (asks first).
- Main window: a card for unlocking from the phone, with its switch, what is
  left to do, and each device with Allow and Remove. It replaces the Remote
  unlock checkbox of 2.5.8, and has one name everywhere: it was called
  Remote unlock in the window and Passkey Unlock in the menu.
- Menu: switches with a check mark for P2P, the direct network and phone
  unlock, and Pair a Phone, which opens the window on the P2P page.
- The remote page's steps name the new places (needs its own deploy).
- `--ui-snapshot <folder>` (debug builds only: a release build ignores it and
  starts as a second TailRemote, with this Mac's Keychain entry) draws the window in its states to
  PNG files without showing it, and runs the checks of the P2P page.

### 2.5.8: buttons in your own order; two switches that work

- Report: arranging the buttons should also change their order. It does now,
  by dragging sideways. See Arrange buttons in DEVELOPMENT.md.
- Report: Remote unlock and Launch at login were greyed out in the Mac's
  window. They were locked on purpose: the official Remote unlock needs a
  system service this edition can't use, and starting at login could clash
  with the official app. Remote unlock now switches passkey unlock, and a
  taken port is named and waited for instead of leaving the window at
  "connecting" for good.
- Error messages in the Mac's window that were English only have Chinese texts.
- Settings on the phone are grouped, and what each switch does can be read there.
- A check of the whole app, Mac side. Fixed: the sound input stayed on the
  silent TailRemote Microphone when the old one was gone; screen sizes and
  windows left changed by a crash weren't all put back at the next launch; a
  second pairing left the old, dead code on screen; turning Direct Network off
  ended paired phones too, while removing a phone or turning remote access off
  didn't end what it had open; ⌘V, ⌘C and ⌘W did nothing in the Mac's windows;
  a Keychain refusal was reported as a wrong password; the window came up after
  a crash relaunch; a phone reconnecting within the first seconds had the rest
  of its windows taken away; a dead signaling connection was noticed late.
- The same on the phone. Fixed: Disconnect showed nothing until the Mac
  answered, and said the screen was back even when the Mac hadn't heard;
  "Connecting…" could stay over a live picture; a first open without network
  never tried again; a display that went away ended in an error (now the next
  one is shown, with a note); black without a word while the virtual display is
  resized; the microphone went off silently after a reconnect (now a note, and
  a red dot on More while it is on); with clipboard sync off, ⌘C still read the
  phone's clipboard; ⌘ and a letter didn't work on a pinyin keyboard; every
  refused access code looked like a wrong one; a session taken over by another
  device said "Connection lost"; the Mac's explanations were in English.
- Remote page (needs its own deploy, see web-remote): Disconnect over a dead
  link no longer starts a reconnect, and the tries aren't used up while the
  page is in the background. Pictures and files can't be sent this way yet:
  that is now said, and pressing paste again pastes what the Mac has.

### 2.5.7: shortcuts of your own; no more windows that aren't there

- Report: Claude was in the app manager twice, and the entry just called
  Claude only said "That window is no longer available." It was a closed
  window the app keeps, on no desktop; Tailscale and others have such windows
  too. The list took every titled window that is not on screen for one on
  another desktop. See Search matches app names in DEVELOPMENT.md.
- Report: shortcuts should be keys of one's own choice, press as long as
  the finger does, and be more than one, in a row that scrolls; first of all
  the Mac's own window overview. The one hold key became a list, with Mission
  Control in it from the start. See Shortcuts in DEVELOPMENT.md.
- Found on the way: in browsers whose click after a touch carries no click
  count, a tap on an arrow key above the keyboard was sent twice (it looked
  like a screen reader's click).

### 2.5.6: room for what is too wide; a faster pointer

- Report (Jay): windows wider than the phone's portrait width are cut off and
  can only be used by switching to another screen; seen with the Apps
  launcher. The display already widened for the front app's normal windows in
  touch mode. The launcher is a floating panel of the Siri process (layer 23,
  844 points wide), so it was never looked at; dialogs and mouse mode weren't
  either. Now they are, and the More menu has Widen for this app for content
  an app cuts off itself. See Dialogs, panels and mouse mode in
  DEVELOPMENT.md. Not known yet: whether the launcher recentres or closes when
  the display changes size under it; the code allows for both.
- Report (Jay): six swipes to bring the pointer from the bottom to the top.
  The gain stopped at 1.6. See Pointer speed in mouse mode in DEVELOPMENT.md.

### 2.5.5: the magnifier stays in one place

- Report (Jay): out of the way of menus, the magnifier now flew about while
  one was looking at it. It chose the best of four corners all the time, and
  next to the picture it followed the pointer. Others keep it still: the Mac's
  Zoom has a stationary window, iPhone and Android let one put a window
  somewhere, and the Shift study (Vogel and Baudisch, CHI 2007) names
  predictable placement as a goal. Now it has one place and steps aside once
  when it is in the way. See Magnifier in mouse mode in DEVELOPMENT.md.
- The access code check in the smoke test failed once on GitHub (2.5.3) and
  passed again without a change (2.5.4); 56 local runs under load didn't
  repeat it, so the cause isn't known. It now waits for the new page and says
  which part failed.

### 2.5.4: magnifier out of the way; phone setup at the Lock Screen

- Report (Jay): with the password saved on the Mac, the phone still said "Set
  up this device while the Mac is unlocked". Cause: saving the password
  doesn't set up the phone, and the remote page could set it up only while the
  Mac was unlocked, but its Unlock button shows only while the Mac is locked.
  Now that tap registers the phone's passkey, to be allowed on the Mac after
  the next unlock; a tap also asks the Mac for its state first (it could be 12
  seconds old), and the Mac says what is next after saving the password.
- Report (Jay): the magnifier covered the options of an open menu. See
  Magnifier in mouse mode in DEVELOPMENT.md.
