// Signaling client for the phone page and the diagnostics page.
// - WebSocket first; if it doesn't open in time (or fails), the same
//   protocol over HTTPS long polling, which gets through proxies that break
//   WebSockets.
// - Every step is reported to log(step, status, detail) so the page can show
//   where a connection stops. Nothing secret is reported: no keys, signatures,
//   nonces or pairing data.
// - Each stage has its own timeout, and every failure names its stage and
//   the close code / reason.
import { msg } from './protocol.js';

export class SignalError extends Error {
  constructor(stage, message, extra = {}) {
    super(message);
    this.stage = stage;
    Object.assign(this, extra);
  }
}

const WS_STATES = ['connecting', 'open', 'closing', 'closed'];
export const DEFAULT_TIMEOUTS = { wsOpen: 6000, pollOpen: 8000, challenge: 8000, sign: 5000, ready: 8000 };

class WsTransport {
  constructor(url) { this.url = url; this.name = 'websocket'; }
  state() { return this.ws ? WS_STATES[this.ws.readyState] : 'none'; }
  open(timeoutMs) {
    return new Promise((resolve, reject) => {
      let ws;
      try { ws = new WebSocket(this.url); } catch (e) { reject(new SignalError('ws-open', 'WebSocket could not be created: ' + e.message)); return; }
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new SignalError('ws-open', `WebSocket did not open within ${timeoutMs} ms`, { wsState: this.state() }));
        try { ws.close(); } catch {}
      }, timeoutMs);
      ws.onopen = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      ws.onerror = () => { this.sawError = true; };
      ws.onclose = (e) => {
        const info = { code: e.code, reason: e.reason || '', wasClean: e.wasClean, sawError: Boolean(this.sawError) };
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SignalError('ws-open', `WebSocket closed before opening (code ${e.code})`, info));
          return;
        }
        this.onclose?.(info);
      };
      ws.onmessage = (e) => this.onmessage?.(typeof e.data === 'string' ? e.data : '');
    });
  }
  send(text) { this.ws.send(text); }
  close() { try { this.ws?.close(1000, 'client-close'); } catch {} }
}

class PollTransport {
  constructor(base) { this.base = base; this.name = 'https-poll'; this.closed = false; this.queue = []; this.flushing = false; }
  state() { return this.closed ? 'closed' : this.sid ? 'open' : 'connecting'; }
  async open(timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(this.base + '/v1/poll/open', { method: 'POST', signal: ctl.signal, cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      this.sid = (await r.json()).sid;
    } catch (e) {
      throw new SignalError('poll-open', 'HTTPS polling could not start: ' + (e.name === 'AbortError' ? `no answer within ${timeoutMs} ms` : e.message));
    } finally {
      clearTimeout(timer);
    }
    this._loop();
  }
  async _loop() {
    let failures = 0;
    while (!this.closed) {
      try {
        const r = await fetch(`${this.base}/v1/poll/recv?sid=${encodeURIComponent(this.sid)}`, { cache: 'no-store' });
        if (r.status === 404) { this._end({ code: 4404, reason: 'poll session gone' }); return; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const out = await r.json();
        failures = 0;
        for (const text of out.msgs || []) this.onmessage?.(text);
        if (out.closed) { this._end(out.closed); return; }
      } catch (e) {
        if (++failures >= 3) { this._end({ code: 1006, reason: 'polling failed: ' + e.message }); return; }
        await new Promise((ok) => setTimeout(ok, 500 * failures));
      }
    }
  }
  _end(info) {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ wasClean: info.code === 1000, ...info });
  }
  send(text) {
    this.queue.push(text);
    if (!this.flushing) this._flush();
  }
  async _flush() {
    this.flushing = true;
    while (this.queue.length && !this.closed) {
      const batch = this.queue.splice(0, 20);
      try {
        const r = await fetch(`${this.base}/v1/poll/send?sid=${encodeURIComponent(this.sid)}`, {
          method: 'POST', body: JSON.stringify(batch), headers: { 'content-type': 'application/json' }, cache: 'no-store',
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
      } catch (e) {
        this._end({ code: 1006, reason: 'send failed: ' + e.message });
      }
    }
    this.flushing = false;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.sid) fetch(`${this.base}/v1/poll/close?sid=${encodeURIComponent(this.sid)}`, { method: 'POST', keepalive: true }).catch(() => {});
  }
}

/**
 * Opens a signaling connection and authenticates.
 * role "phone": joins macId (needs key {privateKey, pub}).
 * role "diag": proves a throwaway key; no access to any Mac.
 * Resolves with { transport, conn, send, request, next, ping, close, closeInfo }.
 */
export async function openSignal({ role, macId, key, sign, log = () => {}, transport = 'auto', base, timeouts = {} }) {
  const t = { ...DEFAULT_TIMEOUTS, ...timeouts };
  const origin = base || location.origin;
  const wsURL = origin.replace(/^http/, 'ws') + '/v1/ws';
  let tr;
  if (transport === 'auto' || transport === 'websocket') {
    log('ws-connect', 'pending', { url: wsURL.replace(/\?.*$/, '') });
    const ws = new WsTransport(wsURL);
    try {
      await ws.open(t.wsOpen);
      log('ws-open', 'ok', { wsState: ws.state() });
      tr = ws;
    } catch (e) {
      log('ws-open', 'failed', { error: e.message, code: e.code, reason: e.reason, wsState: ws.state(), sawError: e.sawError });
      if (transport === 'websocket') throw e;
    }
  }
  if (!tr) {
    log('poll-open', 'pending', {});
    const poll = new PollTransport(origin);
    try {
      await poll.open(t.pollOpen);
    } catch (e) {
      log('poll-open', 'failed', { error: e.message });
      throw e;
    }
    log('poll-open', 'ok', {});
    tr = poll;
  }

  const inbox = [];
  const waiters = [];
  let closeInfo = null;
  let conn = null;
  const deliver = (m) => {
    const i = waiters.findIndex((w) => w.match(m));
    if (i >= 0) { const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); w.resolve(m); } else inbox.push(m);
  };
  tr.onmessage = (text) => {
    let m;
    try { m = JSON.parse(text); } catch { log('message', 'failed', { error: 'unreadable message from server' }); return; }
    if (m && typeof m.t === 'string') deliver(m);
  };
  tr.onclose = (info) => {
    closeInfo = info;
    log('closed', 'info', { code: info.code, reason: info.reason, transport: tr.name });
    for (const w of waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new SignalError(w.stage, `Connection to the signaling server closed during ${w.stage} (code ${info.code}${info.reason ? ', ' + info.reason : ''})`, { code: info.code, reason: info.reason }));
    }
  };
  const next = (match, ms, stage) => {
    const i = inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    if (closeInfo) return Promise.reject(new SignalError(stage, `Connection to the signaling server is closed (code ${closeInfo.code})`, closeInfo));
    return new Promise((resolve, reject) => {
      const w = { match, resolve, reject, stage };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new SignalError(stage, `No answer during ${stage} within ${ms} ms`, { wsState: tr.state() }));
      }, ms);
      waiters.push(w);
    });
  };
  const sendRaw = (obj) => tr.send(JSON.stringify(obj));
  const serverError = (m) => m.t === 'error';

  try {
    sendRaw({ t: 'hello', role, v: 1 });
    log('hello', 'ok', { role, transport: tr.name });
    const ch = await next((m) => m.t === 'challenge' || serverError(m), t.challenge, 'challenge');
    if (ch.t === 'error') throw new SignalError('challenge', 'Server refused: ' + ch.code, { serverCode: ch.code });
    conn = ch.conn || null;
    log('challenge', 'ok', { conn });
    log('sign', 'pending', {});
    let sig;
    const signStart = Date.now();
    try {
      const message = role === 'phone' ? msg.phoneAuth(ch.nonce, macId) : 'tr-sig-v1|diag|' + ch.nonce;
      let guard;
      try {
        sig = await Promise.race([sign(key.privateKey, message), new Promise((_, bad) => { guard = setTimeout(() => bad(new Error(`signing took longer than ${t.sign} ms`)), t.sign); })]);
      } finally {
        clearTimeout(guard);
      }
    } catch (e) {
      log('sign', 'failed', { error: e.name + ': ' + e.message });
      throw new SignalError('sign', 'This browser could not sign with the device key: ' + e.message);
    }
    log('sign', 'ok', { ms: Date.now() - signStart });
    sendRaw(role === 'phone' ? { t: 'connect', macId, pub: key.pub, sig } : { t: 'auth', pub: key.pub, sig });
    log('auth-sent', 'ok', {});
    const ready = await next((m) => m.t === 'ready' || serverError(m), t.ready, 'ready');
    if (ready.t === 'error') {
      throw new SignalError('ready', ready.code === 'offline' ? 'mac-offline' : 'Server refused: ' + ready.code, { serverCode: ready.code });
    }
    log('ready', 'ok', { conn: ready.conn || conn });
  } catch (e) {
    if (!(e instanceof SignalError)) e = new SignalError('auth', e.message);
    log(e.stage, 'failed', { error: e.message, code: e.code, reason: e.reason, wsState: tr.state() });
    tr.close();
    throw e;
  }

  let nextId = 1;
  return {
    transport: tr.name,
    conn,
    get closeInfo() { return closeInfo; },
    state: () => tr.state(),
    send(body) { sendRaw({ t: 'msg', body }); },
    /** Sends a message and waits for the server to confirm it reached the Mac's connection. */
    async request(body, ms = 8000) {
      const id = 'm' + (nextId++);
      sendRaw({ t: 'msg', body, id });
      const ack = await next((m) => m.t === 'relayed' && m.id === id, ms, 'relay');
      if (!ack.ok) throw new SignalError('relay', ack.code === 'mac-offline' ? 'mac-offline' : 'Relay failed: ' + ack.code);
      return ack;
    },
    /** Next message from the Mac whose body matches. */
    async body(match, ms, stage) {
      const m = await next((x) => x.t === 'msg' && x.body && match(x.body), ms, stage);
      return m.body;
    },
    async ping(ms = 5000) {
      const ts = Date.now();
      sendRaw({ t: 'ping', ts });
      await next((m) => m.t === 'pong' && m.ts === ts, ms, 'ping');
      return Date.now() - ts;
    },
    next,
    /** Diagnostics only: asks whether a Mac is connected (yes/no). */
    async macOnline(macId, ms = 4000) {
      sendRaw({ t: 'diag-mac', macId });
      return (await next((m) => m.t === 'diag-mac', ms, 'diag-mac')).online;
    },
    close() { tr.close(); },
  };
}
