const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execSync, execFileSync } = require('child_process');
const { posix, validBranch, worktreeSlug, worktreeScript, parseAgent, addressesOf, isTwingateAddress } = require('../lib/remote');
const push = require('../lib/push');

const POSIX_SH = process.platform !== 'win32';
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('posix: commands reach sh untouched whatever the login shell', { skip: !POSIX_SH && 'needs sh' }, () => {
  assert.strictEqual(posix('echo hi'), `sh -c 'eval "$(printf "echo hi")"'`);
  // Everything fish, csh or nushell would trip over: if/then/fi, for/do, $(…), quotes, !, a newline, non-ASCII.
  const script = `if [ 1 = 1 ]; then for x in a b; do printf '%s!\\n' "$x$(printf q)é"; done; fi\nprintf "it's \\"ok\\"\\n"`;
  const wrapped = posix(script);
  assert.match(wrapped, /^sh -c 'eval "\$\(printf "[A-Za-z0-9 _.\/:=,@+\\-]*"\)"'$/);
  assert.strictEqual(execSync(wrapped).toString(), 'aqé!\nbqé!\nit\'s "ok"\n');
  // exec and the exit status behave as if the script had been run directly.
  assert.throws(() => execSync(posix("exec sh -c 'exit 7'"), { stdio: 'ignore' }), (e) => e.status === 7);
});

test('branch names and the worktree script', { skip: (!POSIX_SH || !hasGit) && 'needs sh and git' }, () => {
  for (const ok of ['main', 'feat/login', 'fix-1.2_x']) assert.ok(validBranch(ok), ok);
  for (const bad of ['', '-x', '/x', '.x', 'x/', 'x.', 'a..b', 'a//b', 'x.lock', 'a b', 'a;rm', 'x'.repeat(81)]) assert.ok(!validBranch(bad), bad);
  assert.strictEqual(worktreeSlug('feat/login/v2'), 'feat-login-v2');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-wt-')));
  const repo = path.join(dir, "my 'repo'");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  git('add', '.'); git('commit', '-q', '-m', 'one');
  const run = (branch) => execSync(posix(worktreeScript(repo, branch))).toString();
  const made = run('feat/login');
  assert.strictEqual(made, path.join(dir, "my 'repo'-worktrees", 'feat-login'));
  assert.ok(fs.existsSync(path.join(made, 'a.txt')));
  assert.match(git('branch', '--list', 'feat/login'), /feat\/login/);
  // An existing branch is checked out rather than created.
  git('branch', 'old');
  assert.ok(fs.existsSync(path.join(run('old'), 'a.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parseAgent keeps the known fields, bounded', () => {
  assert.deepStrictEqual(parseAgent('{"ts":5,"event":"Stop","summary":"done","x":1}'), { ts: 5, event: 'Stop', cwd: '', message: '', summary: 'done' });
  assert.strictEqual(parseAgent('{"message":"' + 'm'.repeat(999) + '"}').message.length, 300);
  for (const bad of ['', 'nope', '[1]', 'null', '3']) assert.strictEqual(parseAgent(bad), null);
});

test('phone alerts: one POST with an ASCII title, bad addresses refused', async () => {
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { got.push({ url: req.url, method: req.method, title: req.headers.title, tags: req.headers.tags, body: b }); res.statusCode = req.url === '/down' ? 500 : 200; res.end('{}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  await push.send(`${base}/topic`, 'Claude · gpu-böx\r\nX-Evil: 1', 'needs you ✓' + 'x'.repeat(900));
  assert.strictEqual(got.length, 1);
  assert.deepStrictEqual({ ...got[0], body: got[0].body.length }, { url: '/topic', method: 'POST', title: 'Claude ? gpu-b?x??X-Evil: 1', tags: 'robot', body: 600 });
  await assert.rejects(push.send(`${base}/down`, 't', 'b'), /500/);
  for (const bad of ['', 'ntfy.sh/x', 'ftp://x/y', 'https://ntfy.sh/a b', 'https://ntfy.sh/a\nb']) await assert.rejects(push.send(bad, 't', 'b'), /should look like/);
  assert.strictEqual(got.length, 2);
  srv.closeAllConnections();
  srv.close();
});

test('machine addresses are tried LAN, then Tailscale, then Twingate', () => {
  assert.deepStrictEqual(addressesOf({}), []);
  assert.deepStrictEqual(addressesOf(null), []);
  const m = { host: '10.0.0.5', tsHost: 'spark.tail1.ts.net', tgHost: 'spark.internal' };
  assert.deepStrictEqual(addressesOf(m), ['10.0.0.5', 'spark.tail1.ts.net', 'spark.internal']);
  assert.ok(isTwingateAddress(m, 'spark.internal') && !isTwingateAddress(m, '10.0.0.5') && !isTwingateAddress(m, ''));
  // The same address in two fields is tried once, and the LAN address is not a Twingate route.
  assert.deepStrictEqual(addressesOf({ ...m, tgHost: '10.0.0.5' }), ['10.0.0.5', 'spark.tail1.ts.net']);
  assert.ok(!isTwingateAddress({ ...m, tgHost: '10.0.0.5' }, '10.0.0.5'));
  assert.deepStrictEqual(addressesOf({ tgHost: 'only.internal' }), ['only.internal']);
});
