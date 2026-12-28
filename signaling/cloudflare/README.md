# TailRemote signaling on Cloudflare Workers

Runs the same signaling relay as `../server.mjs` on Cloudflare, so the phone
and the Mac can find each other from any network, with Tailscale on or off.
It serves the remote bootstrap page too. It relays only small signed
messages; video, audio and input go directly between the phone and the Mac,
or over a relay if you add one (below).

You deploy it with your own Cloudflare account. Nothing here signs up,
deploys or pays for anything on its own.

## Deploy with an AI agent

In the TailRemote window on the Mac: P2P at the top, turn it on, **Copy AI
Prompt**, and paste it to an agent that can run commands on that Mac (Claude
Code, Codex). The app brings these files with it, so the repository isn't
needed. The agent deploys them and gives you the address; you sign in to
Cloudflare yourself, in the browser, and enter the address in the window. To
bring the server up to the app's version later: **Server** next to the title,
**Copy AI Prompt to Update It**.

## Deploy by hand (about 5 minutes)

On the Mac, in the repository:

```sh
cd signaling/cloudflare
npx wrangler login      # opens the browser: sign in to (or create) your Cloudflare account
npx wrangler deploy     # prints the address, e.g. https://tailremote-signal.<you>.workers.dev
curl https://tailremote-signal.<you>.workers.dev/healthz   # should print: ok
```

Then in the TailRemote window on the Mac: P2P at the top, turn it on, **Enter
Address…** (or **Server** next to the title, **Change Address…**), enter
`https://tailremote-signal.<you>.workers.dev` (the Mac adds `/v1/ws` itself,
and tries the address before it uses it), and scan the code with the phone: the phone's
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

## A relay for strict networks (optional)

Some office and hotel networks let nothing through directly. With a TURN key
from Cloudflare Realtime, phones fall back to Cloudflare's relay there, after
the direct ways and Tailscale. It passes on packets the phone and the Mac have
encrypted for each other. Cloudflare's price (December 2026): 1,000 GB a month
free, then $0.05 per GB; a picture at 5 Mbps is about 2.25 GB an hour.

1. In the Cloudflare dashboard: Realtime, TURN Server, Create (not Serverless
   SFU, whose apps have an id and a secret too). It shows the key's id and,
   once, its secret.
2. Give the server both; the first command tries them with Cloudflare before it
   stores them. Then the ids of the Macs that may use the relay (22 characters
   each, separated by commas):

```sh
node set-turn-key.mjs
npx wrangler secret put TR_RELAY_MACS
```

The list is required: anyone can connect to this server as a Mac of their own,
and the traffic is billed to you. A Mac writes its id to its log each time it
connects (TailRemote Touch 2.5.13 or later):

```sh
/usr/bin/log show --last 1d --predicate 'eventMessage BEGINSWITH "online as Mac"'
```

The server reads these when it restarts, which can take a few minutes after the
last one. The Mac then connects again by itself: a new "online as Mac" line in
its log (the command above) is the sign.

To switch it off: `npx wrangler secret delete TURN_KEY_API_TOKEN`.

## Not offered here

HTTPS long polling (`/v1/poll/*`). The phone uses the WebSocket first and
needs polling only where a proxy breaks WebSockets; the Node server keeps it.
