// The Mac's side of files over the connection without Tailscale, for the
// browser tests: a page like web-remote's around the viewer, and the answers
// of /api/files/* (macos/Sources/TailRemote/Platform/PlatformFilePieces.swift).
export function fileMac({ host = 'mac-1' } = {}) {
  const uploads = new Map();
  const mac = {
    host, offers: [], settled: [], stored: [], asked: [], parts: 0,
    /** Every request fails, as over a link that is gone. */
    down: false,
    /** The link breaks after so many more pieces. */
    breakAfter: Infinity,
    delayMs: 0,
    content: new Map(),
    forget: () => uploads.clear(),
  };
  const json = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  mac.handle = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/_tr/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh;display:block}</style>
        <script>window.__trRemoteIceServers = [{ urls: 'stun:127.0.0.1:9' }];</script><iframe id="viewer" src="/"></iframe>`);
      return true;
    }
    if (!url.pathname.startsWith('/api/files/')) return false;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (mac.delayMs) await new Promise((resolve) => setTimeout(resolve, mac.delayMs));
    const step = url.pathname.slice('/api/files/'.length);
    if (step === 'part' && --mac.breakAfter < 0) mac.down = true;
    if (mac.down) { json(res, {}, 502); return true; }
    const id = url.searchParams.get('id');
    const offset = Number(url.searchParams.get('offset'));
    mac.asked.push(`${req.method} ${step}`);
    if (step === 'offers' && req.method === 'GET') json(res, { host: mac.host, offers: mac.offers });
    else if (step === 'offers') {
      const { id: offer, state } = JSON.parse(body);
      mac.settled.push([offer, state]);
      mac.offers = mac.offers.filter((o) => o.id !== offer);
      json(res, {});
    } else if (step === 'part' && req.method === 'GET') {
      const file = mac.content.get(url.searchParams.get('token'));
      if (!file) json(res, { error: 'File is no longer available.' }, 404);
      else {
        mac.parts++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(file.subarray(offset, offset + Number(url.searchParams.get('length'))));
      }
    } else if (step === 'begin') {
      const about = JSON.parse(body);
      const known = uploads.get(id);
      if (about.directory) json(res, { done: true, name: about.name, path: about.name });
      else if (known) json(res, known.done ? { done: true, name: about.name, path: about.name } : { received: known.from() });
      else {
        const got = [];
        uploads.set(id, { ...about, data: Buffer.alloc(about.size), got, done: false,
          from() { let n = 0; for (const [a, b] of got.sort((x, y) => x[0] - y[0])) { if (a > n) break; n = Math.max(n, b); } return n; } });
        json(res, { received: 0 });
      }
    } else {
      const upload = uploads.get(id);
      if (!upload) json(res, { error: 'Unknown file transfer.' }, 404);
      else if (step === 'part') {
        mac.parts++;
        body.copy(upload.data, offset);
        upload.got.push([offset, offset + body.length]);
        json(res, { received: upload.from() });
      } else if (step === 'finish') {
        if (upload.from() !== upload.size) json(res, { error: 'The file isn\'t complete yet.' }, 409);
        else {
          upload.done = true;
          mac.stored.push({ name: upload.name, destination: upload.destination, relativePath: upload.relativePath, transferId: upload.transferId, data: upload.data });
          json(res, { done: true, name: upload.name, path: `${upload.transferId}/${upload.name}`, destination: upload.destination, size: upload.size });
        }
      } else { uploads.delete(id); json(res, {}); }
    }
    return true;
  };
  return mac;
}
