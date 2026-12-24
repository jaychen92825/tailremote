// Live performance numbers for the stats HUD's detailed mode, and a copyable
// summary of the last minute, so a Tailscale connection and a native P2P one
// can be compared side by side. Pure: it only reads getStats() reports and
// the few numbers passed in, so it can be tested without a browser.

const KEEP = 60; // samples (one a second)

function ipKind(address) {
  if (!address || typeof address !== 'string') return 'unknown';
  if (address.endsWith('.local')) return 'mdns';
  const v4 = address.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return 'private';
    if (a === 127) return 'loopback';
    return 'public';
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('fd7a:115c:a1e0:')) return 'tailscale';
  if (/^f[cd]/.test(lower) || lower.startsWith('fe80:')) return 'private';
  return 'public';
}

/** The selected candidate pair, described: Tailscale, LAN, Direct P2P or Relay. */
export function describePath(report) {
  if (!report) return null;
  let pair = null;
  for (const r of report.values()) {
    if (r.type === 'transport' && r.selectedCandidatePairId) {
      pair = report.get(r.selectedCandidatePairId) || null;
      if (pair) break;
    }
  }
  if (!pair) {
    for (const r of report.values()) {
      if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) { pair = r; break; }
    }
  }
  if (!pair) return null;
  const l = report.get(pair.localCandidateId) || {};
  const r = report.get(pair.remoteCandidateId) || {};
  const lk = ipKind(l.address || l.ip);
  const rk = ipKind(r.address || r.ip);
  let kind;
  if (l.candidateType === 'relay' || r.candidateType === 'relay') kind = 'Relay';
  else if (lk === 'tailscale' || rk === 'tailscale') kind = 'Tailscale';
  else if ((lk === 'private' || lk === 'mdns') && (rk === 'private' || rk === 'mdns') && l.candidateType === 'host' && r.candidateType === 'host') kind = 'LAN';
  else kind = 'Direct P2P';
  const protocol = l.protocol || r.protocol || '';
  const addr = r.address || r.ip || l.address || l.ip || '';
  const family = addr.includes(':') ? 'IPv6' : /^\d+\.\d+\.\d+\.\d+$/.test(addr) ? 'IPv4' : '';
  return {
    pairId: pair.id,
    kind,
    family,
    key: `${kind} ${l.candidateType || '?'}/${r.candidateType || '?'} ${protocol}${family ? ' ' + family : ''}`.trim(),
    rttMs: Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null,
  };
}

function inboundVideo(report) {
  for (const r of report.values()) if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) return r;
  return null;
}

const perFrame = (dTotalSec, dCount) => (dCount > 0 && dTotalSec >= 0 ? (dTotalSec * 1000) / dCount : null);
const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

export function createPerfTracker({ now = () => Date.now() } = {}) {
  let prev = null;
  let lastPathKey = null;
  const samples = [];
  const pathChanges = [];

  return {
    /**
     * report: RTCStatsReport (a Map). extras: { inputQueueBytes, encodeMs }.
     * Returns this second's numbers (null where the browser gives none).
     */
    sample(report, extras = {}) {
      if (!report) return null;
      const at = now();
      const path = describePath(report);
      const v = inboundVideo(report);
      const out = {
        at,
        path: path?.kind || null,
        pathKey: path?.key || null,
        rttMs: path?.rttMs ?? null,
        fps: v && Number.isFinite(v.framesPerSecond) ? Math.round(v.framesPerSecond) : null,
        mbps: null, lossPct: null, decodeMs: null, jitterBufferMs: null, processingMs: null,
        framesDropped: null, nacks: null, plis: null, freezes: null,
        inputQueueBytes: Number.isFinite(extras.inputQueueBytes) ? extras.inputQueueBytes : null,
        encodeMs: Number.isFinite(extras.encodeMs) ? round1(extras.encodeMs) : null,
        estimatedDelayMs: null,
        // Network jitter (RTP interarrival, RFC 3550), the jitter buffer
        // target this page asked for, and the one the browser actually used.
        networkJitterMs: v && Number.isFinite(v.jitter) ? round1(v.jitter * 1000) : null,
        jbTargetSetMs: extras.jb ? extras.jb.targetMs : null,
        jbMode: extras.jb ? extras.jb.mode : null,
        jbSupported: extras.jb ? extras.jb.supported : null,
        jbBrowserTargetMs: null,
        jbMinimumMs: null,
        targetFps: Number.isFinite(extras.targetFps) ? extras.targetFps : null,
        macFps: Number.isFinite(extras.macFps) ? Math.round(extras.macFps) : null,
        targetMbps: Number.isFinite(extras.targetBitrateBps) ? round1(extras.targetBitrateBps / 1e6) : null,
        availableMbps: Number.isFinite(extras.availableBitrateBps) && extras.availableBitrateBps > 0 ? round1(extras.availableBitrateBps / 1e6) : null,
        width: v?.frameWidth || null,
        height: v?.frameHeight || null,
        decoder: v?.decoderImplementation || null,
      };
      if (path?.key && path.key !== lastPathKey) {
        if (lastPathKey !== null) pathChanges.push({ at, from: lastPathKey, to: path.key });
        if (pathChanges.length > 10) pathChanges.shift();
        lastPathKey = path.key;
      }
      if (v) {
        const cur = {
          ts: v.timestamp, bytes: v.bytesReceived || 0, recv: v.packetsReceived || 0, lost: v.packetsLost || 0,
          decoded: v.framesDecoded || 0, decodeTime: v.totalDecodeTime || 0,
          jbDelay: v.jitterBufferDelay || 0, jbCount: v.jitterBufferEmittedCount || 0,
          proc: v.totalProcessingDelay || 0, dropped: v.framesDropped || 0,
          jbTarget: v.jitterBufferTargetDelay || 0, jbMin: v.jitterBufferMinimumDelay || 0,
          nacks: v.nackCount || 0, plis: v.pliCount || 0, freezes: v.freezeCount || 0,
        };
        if (prev && cur.ts > prev.ts) {
          const dt = (cur.ts - prev.ts) / 1000;
          out.mbps = round1(((cur.bytes - prev.bytes) * 8) / (dt * 1e6));
          const dRecv = Math.max(0, cur.recv - prev.recv);
          const dLost = Math.max(0, cur.lost - prev.lost);
          out.lossPct = dRecv + dLost > 0 ? round1((dLost * 100) / (dRecv + dLost)) : 0;
          const dDec = cur.decoded - prev.decoded;
          out.decodeMs = round1(perFrame(cur.decodeTime - prev.decodeTime, dDec));
          out.processingMs = round1(perFrame(cur.proc - prev.proc, dDec));
          out.jitterBufferMs = round1(perFrame(cur.jbDelay - prev.jbDelay, cur.jbCount - prev.jbCount));
          if (v.jitterBufferTargetDelay != null) out.jbBrowserTargetMs = round1(perFrame(cur.jbTarget - prev.jbTarget, cur.jbCount - prev.jbCount));
          if (v.jitterBufferMinimumDelay != null) out.jbMinimumMs = round1(perFrame(cur.jbMin - prev.jbMin, cur.jbCount - prev.jbCount));
          out.framesDropped = Math.max(0, cur.dropped - prev.dropped);
          out.nacks = Math.max(0, cur.nacks - prev.nacks);
          out.plis = Math.max(0, cur.plis - prev.plis);
          out.freezes = Math.max(0, cur.freezes - prev.freezes);
        }
        prev = cur;
      }
      // Rough video delay after capture: encode, half the round trip, then
      // receive-to-decoded (jitter buffer plus decode). Display time and
      // capture time are not included.
      const after = out.processingMs ?? (out.jitterBufferMs != null && out.decodeMs != null ? out.jitterBufferMs + out.decodeMs : null);
      if (out.rttMs != null && after != null) out.estimatedDelayMs = Math.round((out.encodeMs || 0) + out.rttMs / 2 + after);
      samples.push(out);
      if (samples.length > KEEP) samples.shift();
      return out;
    },

    reset() {
      prev = null;
      lastPathKey = null;
      samples.length = 0;
      pathChanges.length = 0;
    },

    get pathChanges() { return pathChanges.slice(); },

    /**
     * Plain text for copying: p50 / p95 / p99, min, average and max over the
     * kept samples, and the stream settings. config: { mode, requestedFps,
     * maxBitrateMbps, codec, maxSize } from the page.
     */
    summary(title = 'TailRemote performance', config = {}) {
      const lines = [title, `samples: ${samples.length} (1/s)`];
      const last = samples[samples.length - 1];
      if (last) {
        lines.push(`path: ${last.pathKey || 'unknown'}`);
        lines.push(`video: ${last.width && last.height ? last.width + 'x' + last.height : '?'} decoder ${last.decoder || '?'}`);
        lines.push(`jitter buffer: mode ${last.jbMode || '?'}, target set ${last.jbTargetSetMs ?? 'browser default'}, supported ${last.jbSupported ?? '?'}`);
      }
      const cfg = Object.entries(config).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${v}`).join(' ');
      if (cfg) lines.push(`settings: ${cfg}`);
      const fields = [
        ['rttMs', 'RTT ms'], ['networkJitterMs', 'network jitter ms'], ['estimatedDelayMs', 'est. video delay ms'],
        ['encodeMs', 'encode ms (Mac)'], ['jitterBufferMs', 'jitter buffer ms'], ['jbBrowserTargetMs', 'jitter buffer target (browser) ms'],
        ['jbMinimumMs', 'jitter buffer minimum ms'], ['decodeMs', 'decode ms'], ['processingMs', 'receive-to-decoded ms'],
        ['fps', 'fps'], ['macFps', 'fps sent (Mac)'], ['targetFps', 'fps requested'], ['mbps', 'Mbps'], ['targetMbps', 'target Mbps (Mac)'],
        ['availableMbps', 'available Mbps (Mac estimate)'], ['lossPct', 'loss %'], ['framesDropped', 'frames dropped/s'],
        ['nacks', 'NACK/s'], ['plis', 'PLI/s'], ['freezes', 'freezes/s'], ['inputQueueBytes', 'input queue bytes'],
      ];
      for (const [key, label] of fields) {
        const vals = samples.map((s) => s[key]).filter((x) => x != null && Number.isFinite(x));
        if (!vals.length) continue;
        const sorted = vals.slice().sort((a, b) => a - b);
        const pct = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        lines.push(`${label}: p50 ${round1(pct(50))} p95 ${round1(pct(95))} p99 ${round1(pct(99))} min ${round1(sorted[0])} avg ${round1(avg)} max ${round1(sorted[sorted.length - 1])}`);
      }
      for (const c of pathChanges) lines.push(`path change at ${new Date(c.at).toISOString()}: ${c.from} -> ${c.to}`);
      lines.push('note: est. video delay = encode + RTT/2 + receive-to-decoded; it leaves out capture and display, so it is not the real input-to-display time.');
      return lines.join('\n');
    },
  };
}

/** Lines for the detailed HUD. */
export function formatPerfLines(m) {
  if (!m) return [];
  const n = (v, unit) => (v == null ? '–' : `${v}${unit}`);
  const jbSet = m.jbTargetSetMs == null ? 'default' : m.jbTargetSetMs + ' ms';
  return [
    `${m.path || '–'} · RTT ${n(m.rttMs, ' ms')} · jitter ${n(m.networkJitterMs, ' ms')} · loss ${n(m.lossPct, '%')}`,
    `${n(m.fps, '')}/${n(m.targetFps, ' fps')} · ${n(m.mbps, '')}/${n(m.targetMbps, ' Mbps')} · ${m.width && m.height ? m.width + 'x' + m.height : '–'}`,
    `encode ${n(m.encodeMs, ' ms')} · decode ${n(m.decodeMs, ' ms')} · drop ${n(m.framesDropped, '')}`,
    `jitter buf ${n(m.jitterBufferMs, ' ms')} (set ${jbSet}, browser ${n(m.jbBrowserTargetMs, ' ms')})`,
    `≈ video delay ${n(m.estimatedDelayMs, ' ms')} · input queue ${n(m.inputQueueBytes, ' B')}`,
  ];
}
