// Every script the viewer loads is named in index.html's modulepreload list:
// one left out costs an extra round trip on the way to the first picture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const web = new URL('../web/', import.meta.url);

test('modulepreload names every module app.js imports, directly or not', () => {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const source = fs.readFileSync(new URL(name, web), 'utf8');
    for (const [, next] of source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s*'\.\/([\w-]+\.js)'/gm)) visit(next);
  };
  visit('app.js');
  const listed = new Set([...fs.readFileSync(new URL('index.html', web), 'utf8').matchAll(/modulepreload" href="\/([\w-]+\.js)"/g)].map((m) => m[1]));
  assert.deepEqual([...seen].filter((n) => !listed.has(n)).sort(), []);
  assert.deepEqual([...listed].filter((n) => !seen.has(n)).sort(), []);
});
