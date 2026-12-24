# TailRemote P2P proof of concept (one tap, no server)

Tests whether a phone on mobile data can reach TailRTC on a Mac behind home
NAT directly, using only public STUN. Not part of the app; it doesn't change
the app's connection flow or expose the app's HTTP mode.

- `macos/Sources/TailRTCP2PPoC/main.c` (`tailrtc-p2p-poc`): serves this page
  and `POST /offer` on the Mac's Tailscale address only, answers each offer
  with a fresh TailRTC session that has a STUN srflx candidate, and echoes /
  sends DataChannel messages (`mac:N:got=M`).
  Build: `cd macos && TAILREMOTE_SKIP_WEBRTC=1 swift build -c release --product tailrtc-p2p-poc`,
  run from the repo root: `macos/.build/release/tailrtc-p2p-poc`.
- `tools/p2p-poc/index.html`: the phone page. One button.
- TailRTC change: `tailrtc_gather_srflx()` (off unless called). Test:
  `tailrtc/tests/test_srflx.c`.

Why it's honest: Tailscale carries only the offer and answer. Both sides drop
Tailscale candidates (100.64.0.0/10, fd7a:115c:a1e0::/48) before ICE, so ICE
can only find public paths (or the LAN, which the page flags as not counting).
After it connects, turning Tailscale off makes the page's `/ping` fail; the
page then checks that messages keep flowing both ways, which shows the data
path never depended on Tailscale. No ICE restart is needed because the path
doesn't change when Tailscale goes away.

Don't use a Tailscale exit node on either side during the test.
