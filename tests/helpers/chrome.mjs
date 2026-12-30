// Drives a headless Chrome over its debugging port, for the browser tests.
import { accessSync, constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function findChrome() {
  if (process.env.WEB_E2E_CHROME) return process.env.WEB_E2E_CHROME;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    for (const directory of (process.env.PATH || '').split(path.delimiter)) {
      const candidate = path.join(directory, name);
      try { accessSync(candidate, constants.X_OK); return candidate; } catch {}
    }
  }
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  try { accessSync(macChrome, constants.X_OK); return macChrome; } catch {}
  throw new Error('Chromium not found; set WEB_E2E_CHROME');
}
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectCdp(proc) {
  const address = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    proc.once('error', reject);
    proc.stderr.on('data', (data) => {
      stderr += data;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const api = `http://127.0.0.1:${new URL(address).port}/json`;
  const targets = await (await fetch(api + '/list')).json();
  const tabs = [];
  const newTab = async () => {
    const target = await (await fetch(api + '/new?about:blank', { method: 'PUT' })).json();
    const tab = await drive(target.webSocketDebuggerUrl);
    tabs.push(tab);
    return tab;
  };
  return { ...await drive(targets.find((target) => target.type === 'page').webSocketDebuggerUrl), tabs, newTab };
}

async function drive(url) {
  const ws = new WebSocket(url);
  await once(ws, 'open');
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    pending.set(requestId, { resolve, reject, timer });
    ws.send(JSON.stringify({ id: requestId, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const wait = async (expression, timeout = 12000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const result = await evaluate(expression);
      if (result) return result;
      await delay(25);
    }
    throw new Error(`Timed out: ${expression}`);
  };
  return { ws, send, evaluate, wait };
}

/** Starts Chrome with a fresh profile; close() ends it and removes the profile. `newTab()`: one more page of it. */
export async function startChrome() {
  const profile = await mkdtemp(path.join(tmpdir(), 'tailremote-chrome-'));
  const proc = spawn(findChrome(), ['--headless=new', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let page = null;
  const close = async () => {
    for (const tab of page ? [page, ...page.tabs] : []) tab.ws.close();
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([once(proc, 'exit'), delay(3000)]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
    // Chrome's helper processes can still write here for a moment after it has
    // exited, which makes the folder "not empty": try again a little later.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    page = await connectCdp(proc);
    return { ...page, close };
  } catch (error) {
    await close();
    throw error;
  }
}
