// End to end over a real SSH connection: lib/remote's Machine against an in-process ssh2 server whose "login shell"
// refuses anything that isn't the plain-character form posix() produces (as fish or csh effectively would), and
// then runs it with sh in a throwaway home folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils } = require('ssh2');
const { Machine } = require('../lib/remote');

const POSIX_SH = process.platform !== 'win32';
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const WRAPPED = /^sh -c 'eval "\$\(printf "[A-Za-z0-9 _.\/:=,@+\\-]*"\)"'$/;

function startServer(home) {
  const refused = [];
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('ready', () => client.on('session', (accept) => {
      accept().on('exec', (ok, _no, info) => {
        const ch = ok();
        if (!WRAPPED.test(info.command)) { refused.push(info.command); ch.stderr.write('login shell: Expected end of the statement\n'); ch.exit(127); ch.end(); return; }
        const p = spawn('sh', ['-c', info.command], { env: { ...process.env, HOME: home }, cwd: home });
        p.stdout.on('data', (d) => ch.write(d));
        p.stderr.on('data', (d) => ch.stderr.write(d));
        ch.on('data', (d) => p.stdin.write(d));
        ch.on('end', () => p.stdin.end());
        p.on('close', (code) => { ch.exit(code == null ? 1 : code); ch.end(); });
      });
    }));
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, refused })));
}

test('over SSH: every command survives the login shell; agent reports, recordings and worktrees', { skip: !POSIX_SH && 'needs sh', timeout: 60000 }, async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-e2e-')));
  const keyFile = path.join(home, 'client_key');
  fs.writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
  const { server, port, refused } = await startServer(home);
  const cfg = { id: 't', name: 'Test box', type: 'ssh', os: 'linux', host: '127.0.0.1', port, user: 'tester', keyPath: keyFile };
  const pins = {};
  const m = new Machine('t', { get: () => cfg, known: (k) => pins[k], remember: (k, fp) => { pins[k] = fp; }, confirmHost: async () => true });
  try {
    await m.connect();
    assert.strictEqual(m.status, 'online');
    // The tmux configuration written on connect went through the wrapper too.
    assert.match(fs.readFileSync(path.join(home, '.nexus', 'tmux.conf'), 'utf8'), /Managed by Nexus/);

    const r = await m.exec(`if [ -d "$HOME" ]; then for x in a b; do printf '%s!' "$x$(printf q)"; done; fi; exit 3`);
    assert.deepStrictEqual({ code: r.code, stdout: r.stdout }, { code: 3, stdout: 'aq!bq!' });
    assert.strictEqual((await m.exec('cat', 'through stdin')).stdout, 'through stdin');
    assert.strictEqual(await m.home(), home);

    // Agent reports: one file per Nexus tmux session, written by the Claude hook.
    fs.mkdirSync(path.join(home, '.nexus', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(home, '.nexus', 'agent', 'nx-claude-ab12.json'), JSON.stringify({ ts: 42, event: 'Notification', message: 'Claude needs your permission to use Bash' }) + '\n');
    fs.writeFileSync(path.join(home, '.nexus', 'agent', 'nx-claude-cd34.json'), '{"ts":7,"event":"Stop",\n"summary":"All tests pass."}');
    fs.writeFileSync(path.join(home, '.nexus', 'agent', 'pid-99.json'), '{"ts":1,"event":"Stop"}');
    fs.writeFileSync(path.join(home, '.nexus', 'agent', 'nx-broken.json'), 'not json');
    const all = await m.agentStatuses();
    assert.deepStrictEqual(Object.keys(all).sort(), ['nx-claude-ab12', 'nx-claude-cd34']);
    assert.strictEqual(all['nx-claude-ab12'].message, 'Claude needs your permission to use Bash');
    assert.strictEqual(all['nx-claude-cd34'].summary, 'All tests pass.');
    assert.strictEqual((await m.agentStatus('nx-claude-ab12')).event, 'Notification');
    assert.strictEqual(await m.agentStatus('nx-none'), null);

    // Recordings: listed newest first with sizes; read back byte for byte (escape codes and all); nothing else readable.
    assert.deepStrictEqual(await m.listLogs(), []);
    const logs = path.join(home, '.nexus', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const bytes = Buffer.concat([Buffer.from('\x1b[32mhello\x1b[0m\r\n'), Buffer.from([0xff, 0x00, 0xe2, 0x9c, 0x93])]);
    fs.writeFileSync(path.join(logs, 'nx-claude-ab12-20261101.log'), 'older');
    fs.utimesSync(path.join(logs, 'nx-claude-ab12-20261101.log'), new Date(Date.now() - 86400000), new Date(Date.now() - 86400000));
    fs.writeFileSync(path.join(logs, 'nx-claude-ab12-20261129.log'), bytes);
    fs.writeFileSync(path.join(logs, 'notes.txt'), 'not a recording');
    assert.deepStrictEqual(await m.listLogs(), [{ name: 'nx-claude-ab12-20261129.log', size: bytes.length }, { name: 'nx-claude-ab12-20261101.log', size: 5 }]);
    assert.ok(bytes.equals(await m.readLog('nx-claude-ab12-20261129.log')));
    for (const bad of ['', '.hidden.log', '../../etc/passwd', 'a b.log', 'x;id.log']) await assert.rejects(m.readLog(bad), /Not a recording/);
    await assert.rejects(m.readLog('missing.log'));

    // A worktree for an agent, beside the repository.
    if (hasGit) {
      const repo = path.join(home, 'proj');
      fs.mkdirSync(repo);
      const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe', env: { ...process.env, HOME: home, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
      git('init', '-q'); fs.writeFileSync(path.join(repo, 'a.txt'), 'a'); git('add', '.'); git('commit', '-q', '-m', 'one');
      const dest = await m.addWorktree('~/proj', 'feat/login');
      assert.strictEqual(dest, path.join(home, 'proj-worktrees', 'feat-login'));
      assert.ok(fs.existsSync(path.join(dest, 'a.txt')));
      await assert.rejects(m.addWorktree('~/nowhere', 'x'), (e) => e.message.length > 0 && e.message.length <= 300);
    }
    assert.deepStrictEqual(refused, [], 'a command reached the login shell unwrapped');

    // A machine whose LAN name can't be found is reached at its Twingate address, and the route says so.
    const routes = [];
    const tgCfg = { ...cfg, id: 'g', host: 'nexus-no-such-host.invalid', tgHost: '127.0.0.1' };
    const g = new Machine('g', { get: () => tgCfg, known: (k) => pins[k], remember: (k, fp) => { pins[k] = fp; }, confirmHost: async () => true });
    g.on('status', (status, _err, route) => routes.push([status, route]));
    await g.connect();
    assert.deepStrictEqual(routes[routes.length - 1], ['online', 'twingate']);
    g.disconnect();
    // Nothing answers there: the error names Twingate rather than a bare "not found".
    const lostCfg = { ...tgCfg, id: 'l', tgHost: 'nexus-no-such-resource.invalid' };
    const lost = new Machine('l', { get: () => lostCfg, known: (k) => pins[k], remember: () => {}, confirmHost: async () => true });
    await assert.rejects(lost.connect(), /through Twingate/);
    lost.disconnect();
  } finally {
    m.disconnect();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
