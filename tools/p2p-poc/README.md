# TailRemote P2P proof of concept (no Tailscale, no server)

Tests whether a phone on mobile data can reach TailRTC on a Mac behind home
NAT directly, using only public STUN. Not part of the app; nothing here is
served by TailRemote or changes its connection flow.

- `macos/Sources/TailRTCP2PPoC/main.c`: command-line answerer on the Mac.
  Build: `cd macos && TAILREMOTE_SKIP_WEBRTC=1 swift build -c release --product tailrtc-p2p-poc`,
  then run `.build/release/tailrtc-p2p-poc`.
- `tools/p2p-poc/index.html`: the test page for the phone (self-contained).
- TailRTC change: `tailrtc_gather_srflx()` (off unless called) asks a STUN
  server from the session's socket and adds a `typ srflx` candidate to the
  answer. Test: `tailrtc/tests/test_srflx.c`.

Flow: phone page makes an offer (base64) -> copy to the Mac tool -> the tool
prints an answer (base64) -> paste into the page -> the page shows the
selected candidate pair, relay or not, RTT and message counts both ways.

Loading the page on the phone: while the phone is still on home Wi-Fi, serve
this folder on the LAN for a moment, for example
`python3 -m http.server 8799 --bind <Mac LAN IP> --directory tools/p2p-poc`,
open `http://<Mac LAN IP>:8799/`, then stop the server, switch the phone to
mobile data and turn Tailscale off before pressing the first button. The page
needs nothing more from the network than STUN.
