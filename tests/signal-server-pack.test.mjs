// The signaling server the Mac app brings along: a folder that works without
// the repository around it (scripts/pack-signal-server.py).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/pack-signal-server.py');
const python = process.platform === 'win32' ? 'python' : 'python3';
let temp;
let packed;

const files = (dir) => readdirSync(dir, { recursive: true })
  .filter((f) => statSync(join(dir, f)).isFile() && !f.endsWith('.DS_Store')).sort();

before(() => {
  temp = mkdtempSync(join(tmpdir(), 'signal-pack-'));
  packed = join(temp, 'SignalServer');
  execFileSync(python, ['-B', script, packed]);
});
after(() => rmSync(temp, { recursive: true, force: true }));

test('the page in it is the whole remote page, unchanged', () => {
  const from = join(root, 'web-remote');
  const to = join(packed, 'page');
  assert.deepEqual(files(to), files(from));
  for (const f of files(from)) assert.ok(readFileSync(join(to, f)).equals(readFileSync(join(from, f))), f);
});

test('nothing in it points outside the folder', () => {
  const imports = (f) => [...readFileSync(join(packed, f), 'utf8')
    .matchAll(/^(?:import|export)\b[^\n]*\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/gm)].map((m) => m[1] ?? m[2]);
  assert.deepEqual(imports('worker.mjs'), ['./core.mjs', './turn.mjs']);
  assert.deepEqual(imports('core.mjs'), []);
  assert.deepEqual(imports('turn.mjs'), []);
  const config = readFileSync(join(packed, 'wrangler.toml'), 'utf8');
  assert.match(config, /^main = "worker\.mjs"$/m);
  assert.match(config, /^directory = "\.\/page"$/m);
  assert.doesNotMatch(config, /\.\.\//);
  // The name the app's prompt deploys to and looks for.
  assert.match(config, /^name = "tailremote-signal"$/m);
  const swift = readFileSync(join(root, 'macos/Sources/TailRemote/Remote/SignalServerSetup.swift'), 'utf8');
  assert.match(swift, /defaultWorkerName = "tailremote-signal"/);
  assert.deepEqual(readdirSync(packed).sort(), ['LICENSE', 'core.mjs', 'page', 'turn.mjs', 'worker.mjs', 'wrangler.toml']);
});

test('the packed Worker answers the check the app makes, and serves the page', async () => {
  const worker = (await import(pathToFileURL(join(packed, 'worker.mjs')).href)).default;
  const env = { ASSETS: { fetch: async (req) => new Response('page ' + new URL(req.url).pathname) } };
  const health = await worker.fetch(new Request('https://x.example/healthz'), env);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  assert.equal(await (await worker.fetch(new Request('https://x.example/'), env)).text(), 'page /');
});

test('a folder that is already there is left alone', () => {
  const again = spawnSync(python, ['-B', script, packed], { encoding: 'utf8' });
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /already there/);
  assert.ok(files(packed).length > 5, relative(temp, packed));
});
