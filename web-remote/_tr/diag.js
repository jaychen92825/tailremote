// Connection diagnostics: a step-by-step log the pairing page and the
// diagnostics page show and let the user copy. Only whitelisted, non-secret
// fields are kept (never keys, signatures, nonces, pairing secrets or links).
const SAFE_KEYS = new Set(['error', 'code', 'reason', 'wsState', 'conn', 'transport', 'role', 'ms', 'url', 'sawError',
  'online', 'rttMs', 'kind', 'serverCode', 'mac', 'count', 'value', 'wasClean', 'version', 'name',
  'keyType', 'extractable', 'usages', 'schema', 'id', 'signs',
  'path', 'status', 'bytes', 'contentType', 'frameHeader']);

const zh = /^zh/i.test(globalThis.navigator?.language || '');
const LABELS = {
  'secure-context': ['HTTPS secure context', 'HTTPS 安全环境'],
  webcrypto: ['WebCrypto available', 'WebCrypto 可用'],
  indexeddb: ['IndexedDB ready', 'IndexedDB 可用'],
  'device-key': ['Device key loaded or created', '读取或生成设备密钥'],
  'ws-connect': ['WebSocket connecting', 'WebSocket 开始连接'],
  'ws-open': ['WebSocket open', 'WebSocket 已连接'],
  'poll-open': ['HTTPS polling fallback', 'HTTPS 轮询备用通道'],
  hello: ['Hello sent', '已发送 Hello'],
  challenge: ['Challenge received', '收到 Challenge'],
  sign: ['ECDSA signature', 'ECDSA 签名'],
  'auth-sent': ['Authentication sent', '已发送认证'],
  ready: ['Ready from server', '服务器返回 Ready'],
  'pair-build': ['Pairing request built', '生成配对请求'],
  'pair-send': ['Pairing request delivered to the Mac connection', '配对请求已送到 Mac 的连接'],
  'pair-ack': ['Mac received the request', 'Mac 已收到配对请求'],
  'pair-wait': ['Waiting for Allow on the Mac', '等待 Mac 上点允许'],
  'pair-result': ['Pairing answer', '配对结果'],
  'pair-verify': ['Answer signed by this Mac', '确认回复是这台 Mac 签的'],
  'pair-save': ['Pairing saved on this device', '配对信息已保存到这台设备'],
  relay: ['Relay', '转发'],
  ping: ['Ping', 'Ping'],
  closed: ['Connection closed', '连接已关闭'],
  'diag-auth': ['Signed diagnostics login', '诊断签名登录'],
  'diag-mac': ['Mac online check', 'Mac 在线检查'],
  'offer-send': ['Connection offer delivered', '连接请求已送达'],
  answer: ['Answer from the Mac', 'Mac 的回复'],
  'tailscale-path': ['Local network not there in time, Tailscale tried too', '局域网没连上，加上 Tailscale 再试'],
  'direct-path': ['Tailscale not there in time, a direct path tried too', 'Tailscale 没连上，加上公网直连再试'],
  'relay-access': ['Access to the relay', '取得中转的使用权'],
  'relay-open': ['Connection over the relay', '经中转连接'],
  'path-checks': ['What each way answered', '各条路的回应'],
  'dc-open': ['Channel to the Mac open', '和 Mac 的通道已打开'],
  'ice-gather': ['This device\'s addresses gathered', '收集到这台设备的地址'],
  'first-frame': ['First picture from the Mac', 'Mac 的第一帧画面'],
  'resume-check': ['Back from the background: link check', '回到前台：检查连接'],
  'sw-register': ['Page helper registered', '页面组件已注册'],
  'storage-persist': ['Storage kept on this device', '这台设备上的存储保留'],
  reconnect: ['Reconnect try', '重连尝试'],
  'link-quiet': ['Nothing arrives from the Mac: making a new connection', '收不到 Mac 的数据：准备新的连接'],
  'link-renew': ['New connection took over', '换到新的连接'],
  'sw-ready': ['Page helper (service worker) ready', '页面组件（Service Worker）就绪'],
  'viewer-load': ['Loading the remote desktop page', '加载远程桌面页面'],
  'viewer-request': ['Remote desktop page from the Mac', 'Mac 返回的远程桌面页面'],
  'viewer-resource': ['Page resource from the Mac', 'Mac 返回的页面资源'],
  'viewer-ready': ['Remote desktop page shown', '远程桌面页面已显示'],
  'viewer-error': ['Error inside the remote desktop page', '远程桌面页面内部出错'],
};

export function label(step) {
  const l = LABELS[step];
  return l ? (zh ? l[1] : l[0]) : step;
}

function clean(detail = {}) {
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!SAFE_KEYS.has(k) || v === undefined || v === null || v === '') continue;
    out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
  }
  return out;
}

export class DiagLog {
  constructor(onChange = () => {}) {
    this.start = Date.now();
    this.entries = [];
    this.onChange = onChange;
  }

  log(step, status, detail) {
    // A page left open for days, on a network that drops often.
    if (this.entries.length >= 400) this.entries.splice(0, 100);
    this.entries.push({ at: new Date().toISOString(), ms: Date.now() - this.start, step, status, detail: clean(detail) });
    this.onChange(this);
  }

  /** Last failed entry, for a short message to the user. */
  failure() {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const { step, status } = this.entries[i];
      if (status === 'failed') return this.entries[i];
      // Whatever failed before has been overcome.
      if (step === 'link-renew' && status === 'ok') return null;
    }
    return null;
  }

  text(title = 'TailRemote connection diagnostics') {
    const lines = [title, `page: ${location.pathname}`, `browser: ${navigator.userAgent}`, `language: ${navigator.language}`,
      `network: ${navigator.connection?.type || navigator.connection?.effectiveType || 'unknown'}`, `started: ${new Date(this.start).toISOString()}`, ''];
    for (const e of this.entries) {
      const d = Object.entries(e.detail).map(([k, v]) => `${k}=${v}`).join(' ');
      lines.push(`+${String(e.ms).padStart(6)} ms  ${e.status.padEnd(7)} ${e.step}${d ? '  ' + d : ''}`);
    }
    return lines.join('\n');
  }

  /** Renders into a <details> element (collapsed unless open is set). */
  render(container) {
    if (!container) return;
    const list = container.querySelector('.diag-list');
    if (!list) return;
    list.textContent = '';
    for (const e of this.entries) {
      const row = document.createElement('div');
      row.className = 'diag-row ' + e.status;
      const what = document.createElement('span');
      what.textContent = label(e.step) + (e.status === 'failed' ? (zh ? '：失败' : ': failed') : e.status === 'pending' ? '…' : '');
      const when = document.createElement('span');
      when.textContent = (e.ms / 1000).toFixed(2) + ' s';
      row.append(what, when);
      const d = Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join(', ');
      if (d) {
        const more = document.createElement('small');
        more.textContent = d;
        row.append(more);
      }
      list.append(row);
    }
  }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}
