// macos/sign-identity.sh: TailRemote Touch must keep its signing identity, or
// macOS stops honoring its Screen Recording / Accessibility permissions.
// Runs the shell functions with stub `security` and `codesign` commands.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const lib = resolve('macos/sign-identity.sh');
const LOCAL = 'TailRemote Touch Local Signing';
const DR_A = 'identifier "io.github.jaychen92825.tailremote.touch" and certificate leaf = H"628a55ae1e528f7de3cb040381a37a84e2ecd24c"';
const DR_B = 'cdhash H"0000"';

function sandbox({ identities = [], authority = '', drs = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sign-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const list = identities.map((n, i) => `  ${i + 1}) ABCDEF${i} "${n}"`).join('\n') + `\n     ${identities.length} valid identities found`;
  writeFileSync(join(bin, 'security'), `#!/bin/sh\ncat <<'X'\n${list}\nX\n`);
  const drCases = Object.entries(drs).map(([app, dr]) => `  *"${app}"*) echo "designated => ${dr}" >&2 ;;`).join('\n');
  writeFileSync(join(bin, 'codesign'), `#!/bin/sh
case "$1" in
  -dvv) echo "Authority=${authority}" >&2 ;;
  -d) case "$3" in
${drCases}
  esac ;;
  --verify) exit 0 ;;
esac
`);
  chmodSync(join(bin, 'security'), 0o755);
  chmodSync(join(bin, 'codesign'), 0o755);
  const installed = join(dir, 'Installed.app');
  mkdirSync(installed);
  const built = join(dir, 'Built.app');
  mkdirSync(built);
  return { dir, bin, installed, built };
}

function run(box, script, env = {}) {
  const r = spawnSync('bash', ['-c', `source "${lib}"; ${script}`], {
    env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, ...env },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

test('Touch build picks the local signing identity', () => {
  const box = sandbox({ identities: [LOCAL, 'Apple Development: x'] });
  const r = run(box, 'choose_sign_identity 1 /nonexistent.app');
  assert.equal(r.code, 0);
  assert.equal(r.out, LOCAL);
});

test('Touch build keeps the installed app\'s identity when it is available', () => {
  const box = sandbox({ identities: [LOCAL, 'Other Cert'], authority: 'Other Cert' });
  const r = run(box, `choose_sign_identity 1 "${box.installed}"`);
  assert.equal(r.out, 'Other Cert');
});

test('SIGN_IDENTITY=- is refused for Touch builds unless ALLOW_ADHOC=1', () => {
  const box = sandbox({ identities: [LOCAL] });
  const refused = run(box, 'choose_sign_identity 1', { SIGN_IDENTITY: '-' });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /Leave SIGN_IDENTITY out/);
  const allowed = run(box, 'choose_sign_identity 1', { SIGN_IDENTITY: '-', ALLOW_ADHOC: '1' });
  assert.equal(allowed.code, 0);
  assert.equal(allowed.out, '-');
});

test('a missing identity is an error, never a silent ad hoc fallback', () => {
  const box = sandbox({ identities: ['Apple Development: x'] });
  const r = run(box, 'choose_sign_identity 1 /nonexistent.app');
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(r.err, /Not falling back to ad hoc/);
  const named = run(box, 'choose_sign_identity 1', { SIGN_IDENTITY: 'Missing Cert' });
  assert.equal(named.code, 1);
});

test('verify_app_identity refuses a build whose requirement differs from the installed app', () => {
  const box = sandbox({ drs: { 'Built.app': DR_B, 'Installed.app': DR_A } });
  const r = run(box, `verify_app_identity "${box.built}" "${box.installed}"`);
  assert.equal(r.code, 1);
  assert.match(r.err, /differs from the installed app/);
  const ok = run(box, `verify_app_identity "${box.built}" "${box.installed}"`, { ALLOW_IDENTITY_CHANGE: '1' });
  assert.equal(ok.code, 0);
});

test('verify_app_identity accepts the same requirement and checks EXPECTED_REQUIREMENT', () => {
  const box = sandbox({ drs: { 'Built.app': DR_A, 'Installed.app': DR_A } });
  const same = run(box, `verify_app_identity "${box.built}" "${box.installed}"`);
  assert.equal(same.code, 0);
  assert.match(same.err, /Same identity/);
  const expected = run(box, `verify_app_identity "${box.built}"`, { EXPECTED_REQUIREMENT: DR_B });
  assert.equal(expected.code, 1);
});
