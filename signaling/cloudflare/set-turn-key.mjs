// Asks for a TURN key, tries it with Cloudflare, and only then stores it as the
// server's secrets: node set-turn-key.mjs
// (A Serverless SFU app has an id and a secret of the same lengths; stored by
// mistake, they would only show up later as a relay that is never offered.)
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { cloudflareTurn } from '../turn.mjs';

/** What is wrong with the id by itself, or ''. */
export function idProblem(id) {
  return /^[0-9a-f]{32}$/i.test(id) ? '' : `The id has 32 characters (0-9, a-f); this has ${id.length}.`;
}

/** What is wrong with this pair, or '' when Cloudflare gives relay access for it. */
export async function problem(id, secret, options) {
  if (idProblem(id)) return idProblem(id);
  if (!secret) return 'The secret is empty.';
  try {
    await cloudflareTurn({ TURN_KEY_ID: id, TURN_KEY_API_TOKEN: secret, TR_RELAY_MACS: 'x'.repeat(22) }, options).servers();
    return '';
  } catch (e) {
    if (e.message === 'HTTP 404') return 'Cloudflare has no TURN key with this id. Is it from Realtime, TURN Server (not Serverless SFU)?';
    if (/^HTTP 40[13]$/.test(e.message)) return 'The secret does not belong to this TURN key.';
    return `Could not check it with Cloudflare: ${e.message}`;
  }
}

async function main() {
  const tty = Boolean(process.stdin.isTTY);
  let hide = false; // the id is shown while it is typed, of the secret only its length
  const output = new Writable({ write: (chunk, encoding, done) => { if (!hide) process.stdout.write(chunk); done(); } });
  const lines = createInterface({ input: process.stdin, output, terminal: tty });
  lines.on('SIGINT', () => { console.log('\nNothing stored.'); process.exit(1); });
  const next = lines[Symbol.asyncIterator]();
  const answer = async () => {
    const { value, done } = await next.next();
    if (done) { console.log('\nNothing stored.'); process.exit(1); }
    return value.trim();
  };
  let id;
  for (;;) {
    lines.setPrompt('TURN key id: ');
    lines.prompt();
    id = await answer();
    if (!idProblem(id)) break;
    console.log(`✖ ${idProblem(id)} Paste it once more.`);
  }
  const label = 'TURN key secret (not shown), then Return: ';
  process.stdout.write(label);
  hide = true;
  const count = () => setImmediate(() => { if (hide) process.stdout.write(`\r${label}${lines.line.length} characters\x1b[K`); });
  if (tty) process.stdin.on('keypress', count);
  const secret = await answer();
  hide = false;
  console.log(`\r${label}${secret.length} characters`);
  lines.close();
  const wrong = await problem(id, secret);
  if (wrong) { console.log(`✖ ${wrong}\nNothing stored.`); process.exit(1); }
  console.log('✔ Cloudflare gives relay access for this key. Storing it…');
  const wrangler = spawn('npx', ['wrangler', 'secret', 'bulk'], { cwd: import.meta.dirname, stdio: ['pipe', 'inherit', 'inherit'] });
  wrangler.stdin.end(JSON.stringify({ TURN_KEY_ID: id, TURN_KEY_API_TOKEN: secret }));
  wrangler.on('exit', (code) => process.exit(code ?? 1));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
