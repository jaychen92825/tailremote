// Which machines a broker's name stands for, seen from here and from China,
// and a way to connect to one of them by address.
//
// A public broker can have machines in several parts of the world that don't
// pass messages on to each other, and DNS sends each caller to a nearby one.
// So the Mac waits on every address it can find, or the phone could end up on
// a machine where nobody is listening.
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import tls from 'node:tls';

// Addresses of well-known resolvers in Shanghai (China Telecom, Mobile,
// Unicom): DNS over HTTPS is asked on behalf of their networks. Only the
// broker's public name is sent.
const CHINA = ['202.96.209.0/24', '211.136.112.0/24', '210.22.70.0/24'];
const DOH = ['https://dns.alidns.com/resolve', 'https://dns.google/resolve'];

async function ask(fetchImpl, server, host, subnet) {
  const url = `${server}?name=${encodeURIComponent(host)}&type=A&edns_client_subnet=${encodeURIComponent(subnet)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(6000), headers: { accept: 'application/dns-json' } });
  return ((await res.json()).Answer || []).filter((a) => a.type === 1 && isIPv4(a.data)).map((a) => a.data);
}

/** {here: [ip], china: [ip], asked}: asked is false when nobody could say how China sees it. */
export async function addressesOf(host, { fetchImpl = fetch, lookupImpl = lookup } = {}) {
  const here = await lookupImpl(host, { all: true, family: 4 }).then((l) => l.map((a) => a.address), () => []);
  const answers = await Promise.all(DOH.flatMap((d) => CHINA.map((s) => ask(fetchImpl, d, host, s).catch(() => null))));
  return { here: [...new Set(here)], china: [...new Set(answers.flat().filter(Boolean))], asked: answers.some((a) => a?.length) };
}

/** MQTT over TLS to one address, shaped like a WebSocket for mqttConnect. The certificate must be for `host`. */
export function tlsTo(ip, host, port = 8883, options = {}) {
  return class {
    readyState = 0;
    constructor() {
      const s = this.socket = tls.connect({ host: ip, port, servername: host, ...options });
      s.setNoDelay(true);
      s.once('secureConnect', () => { this.readyState = 1; this.onopen?.(); });
      s.on('data', (data) => this.onmessage?.({ data }));
      s.once('error', () => this.onerror?.());
      s.once('close', () => { this.readyState = 3; this.onclose?.({}); });
    }
    send(bytes) { this.socket.write(bytes); }
    close() { this.readyState = 3; this.socket.end(); setTimeout(() => this.socket.destroy(), 500).unref(); }
  };
}
