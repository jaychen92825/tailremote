# TailRemote signaling on Cloudflare Workers

Runs the same signaling relay as `../server.mjs` on Cloudflare, so the phone
and the Mac can find each other from any network, with Tailscale on or off.
It serves the remote bootstrap page too. It relays only small signed
messages; video, audio and input go directly between the phone and the Mac.

You deploy it with your own Cloudflare account. Nothing here signs up,
deploys or pays for anything on its own.

## Deploy (about 5 minutes)

On the Mac, in the repository:

```sh
cd signaling/cloudflare
npx wrangler login      # opens the browser: sign in to (or create) your Cloudflare account
npx wrangler deploy     # prints the address, e.g. https://tailremote-signal.<you>.workers.dev
curl https://tailremote-signal.<you>.workers.dev/healthz   # should print: ok
```

Then in the TailRemote window on the Mac: P2P at the top, turn it on (or click
Server next to the title), enter `https://tailremote-signal.<you>.workers.dev`
(the Mac adds `/v1/ws` itself), and scan the code with the phone: the phone's
page and its pairing live on the new address. Phones paired on the old address keep
working only there.

Logs: `npx wrangler tail` (JSON lines; no bodies, keys, signatures or
nonces). More detail: set `TR_SIGNAL_DEBUG = "1"` in `wrangler.toml` and
deploy again.

## Cost

One Mac keeps one WebSocket open around the clock. This worker doesn't use
WebSocket hibernation (it keeps the hub in memory, like the Node server), so
the Durable Object stays awake while the Mac is connected: about 11,000 of
the 13,000 GB-seconds a day of the Workers Free plan for one Mac (128 MB x
86,400 s), and well under the free request limits. Fine for personal use;
for many users, see section 5 of `docs/NATIVE_P2P_IMPLEMENTATION.md`.

## Not offered here

HTTPS long polling (`/v1/poll/*`). The phone uses the WebSocket first and
needs polling only where a proxy breaks WebSockets; the Node server keeps it.
