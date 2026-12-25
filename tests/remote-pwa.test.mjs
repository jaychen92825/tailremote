// The remote (Native P2P) page as an installable app: the manifest meets the
// browsers' install rules (Chrome: name, start_url, display, a 192 and a 512
// PNG icon) and every file it names exists, at the size it says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../web-remote', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, '_tr/manifest.webmanifest'), 'utf8'));

function pngSize(file) {
  const b = readFileSync(file);
  assert.equal(b.toString('latin1', 1, 4), 'PNG', file + ' is not a PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

test('manifest: install fields, and the start address carries no pairing data', () => {
  assert.ok(manifest.name && manifest.short_name);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/_tr/');
  assert.ok(!/[?#]/.test(manifest.start_url), 'no query or hash in start_url');
  assert.ok(manifest.start_url.startsWith(manifest.scope), 'start_url inside scope');
  assert.equal(manifest.id, '/_tr/');
});

test('manifest: 192 and 512 PNG icons and a maskable one, all present at their sizes', () => {
  const pngs = manifest.icons.filter((i) => i.type === 'image/png');
  for (const want of ['192x192', '512x512']) {
    assert.ok(pngs.some((i) => i.sizes === want && (i.purpose || 'any').includes('any')), 'any-purpose ' + want);
  }
  assert.ok(pngs.some((i) => (i.purpose || '').includes('maskable')), 'a maskable icon');
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith('/_tr/'), icon.src + ' stays under /_tr/ (not sent to the Mac by the viewer worker)');
    const file = join(root, icon.src);
    assert.ok(existsSync(file), icon.src + ' exists');
    if (icon.type === 'image/png') {
      const [w, h] = pngSize(file);
      assert.equal(`${w}x${h}`, icon.sizes, icon.src);
    }
  }
});

test('the page links the manifest and an icon; the viewer worker leaves /_tr/ alone', () => {
  const html = readFileSync(join(root, '_tr/index.html'), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/_tr\/manifest\.webmanifest">/);
  assert.match(html, /<link rel="icon"[^>]+href="\/_tr\/icons\//);
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  assert.match(sw, /const OWN = \['\/_tr\/'/);
});

test('the remote page lets the keyboard resize it, like the viewer page', () => {
  const viewport = (file) => readFileSync(file, 'utf8').match(/<meta name="viewport" content="([^"]+)"/)[1];
  const remote = viewport(join(root, '_tr/index.html'));
  const viewer = viewport(new URL('../web/index.html', import.meta.url).pathname);
  assert.equal(remote, viewer);
  assert.match(remote, /interactive-widget=resizes-content/);
});
