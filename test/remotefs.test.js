// Files panel: path helpers, the upload plan, and lib/remote's Machine + RemoteFs end to end against an in-process
// ssh2 server whose SFTP side serves a throwaway folder (the same SFTP handler the USB drop uses).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Server, utils } = require('ssh2');
const { Machine } = require('../lib/remote');
const { UsbDrop } = require('../lib/usbdrop');
const { RemoteFs, planUpload, uniqueName, expandRemote, posixJoin, posixParent, validName } = require('../lib/remotefs');

const tmp = (tag) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nexus-files-${tag}-`)));

test('remote paths: ~ expands to home, relative paths sit under home, .. is resolved', () => {
  const h = '/home/me';
  assert.strictEqual(expandRemote('', h), h);
  assert.strictEqual(expandRemote('~', h), h);
  assert.strictEqual(expandRemote('~/proj/', h), '/home/me/proj');
  assert.strictEqual(expandRemote('proj', h), '/home/me/proj');
  assert.strictEqual(expandRemote('/srv/../etc', h), '/etc');
  assert.strictEqual(expandRemote('/', h), '/');
  assert.strictEqual(expandRemote('\\data\\x', h), '/data/x');
  assert.throws(() => expandRemote('/a\0b', h));
  assert.strictEqual(posixJoin('/', 'a'), '/a');
  assert.strictEqual(posixJoin('/x/', 'a'), '/x/a');
  assert.strictEqual(posixParent('/x/y'), '/x');
  assert.strictEqual(posixParent('/x'), '/');
  for (const bad of ['', '.', '..', 'a/b', 'a\0b']) assert.strictEqual(validName(bad), false, bad);
  assert.strictEqual(validName('report (1).pdf'), true);
});

test('uniqueName keeps the extension and skips taken numbers', () => {
  assert.strictEqual(uniqueName('a.txt', new Set()), 'a.txt');
  assert.strictEqual(uniqueName('a.txt', new Set(['a.txt', 'a (1).txt'])), 'a (2).txt');
  assert.strictEqual(uniqueName('data', new Set(['data'])), 'data (1)');
  assert.strictEqual(uniqueName('.env', new Set(['.env'])), '.env (1)');
  assert.strictEqual(uniqueName('x.tar.gz', new Set(['x.tar.gz'])), 'x.tar (1).gz');
});

test('planUpload walks folders parents-first and skips symlinks', { skip: process.platform === 'win32' && 'symlinks need admin' }, () => {
  const src = tmp('plan');
  try {
    fs.mkdirSync(path.join(src, 'proj', 'sub', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(src, 'proj', 'a.txt'), 'aaa');
    fs.writeFileSync(path.join(src, 'proj', 'sub', 'deep', 'b.bin'), Buffer.alloc(10));
    fs.writeFileSync(path.join(src, 'one.txt'), 'x');
    fs.symlinkSync('/etc', path.join(src, 'proj', 'link'));
    const plan = planUpload([{ local: path.join(src, 'proj'), name: 'proj' }, { local: path.join(src, 'one.txt'), name: 'one (1).txt' }], '/home/me');
    assert.deepStrictEqual(plan.dirs, ['/home/me/proj', '/home/me/proj/sub', '/home/me/proj/sub/deep']);
    assert.deepStrictEqual(plan.files.map((f) => f.remote), ['/home/me/proj/a.txt', '/home/me/proj/sub/deep/b.bin', '/home/me/one (1).txt']);
    assert.strictEqual(plan.bytes, 14);
    assert.deepStrictEqual(plan.skipped, [path.join(src, 'proj', 'link')]);
    assert.throws(() => planUpload([{ local: src, name: '..' }], '/x'), /Can't upload/);
  } finally { fs.rmSync(src, { recursive: true, force: true }); }
});

// An SSH server: SFTP serves `root` as /, so the machine's home is /home/tester there; exec runs sh with HOME set to
// that same folder's real path.
function startServer(root) {
  const sftpSide = Object.assign(Object.create(UsbDrop.prototype), { dir: root, active: 0, files: 0, bytes: 0 });
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('sftp', (acc) => UsbDrop.prototype.sftp.call(sftpSide, acc()));
      session.on('exec', (ok, _no, info) => {
        const ch = ok();
        const pr = spawn('sh', ['-c', info.command], { env: { ...process.env, HOME: path.join(root, 'home', 'tester') }, cwd: root });
        pr.stdout.on('data', (d) => ch.write(d));
        pr.stderr.on('data', (d) => ch.stderr.write(d));
        ch.on('data', (d) => pr.stdin.write(d));
        ch.on('end', () => pr.stdin.end());
        pr.on('close', (code) => { ch.exit(code == null ? 1 : code); ch.end(); });
      });
    }));
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('over SSH: list the tree, drop files and folders into it, resolve name clashes, cancel', { skip: process.platform === 'win32' && 'needs sh', timeout: 60000 }, async () => {
  const root = tmp('remote');
  const src = tmp('local');
  const home = path.join(root, 'home', 'tester');
  fs.mkdirSync(path.join(home, 'projects', 'web'), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.md'), 'hi');
  fs.symlinkSync('projects', path.join(home, 'p'));
  const keyFile = path.join(src, 'key');
  fs.writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
  // What the user drags in from Explorer: a folder with nested files, and a loose file.
  fs.mkdirSync(path.join(src, 'drop', 'Report', 'figures'), { recursive: true });
  fs.writeFileSync(path.join(src, 'drop', 'Report', 'draft.docx'), 'draft');
  fs.writeFileSync(path.join(src, 'drop', 'Report', 'figures', 'fig1.png'), Buffer.alloc(300 * 1024, 7));
  fs.writeFileSync(path.join(src, 'drop', 'notes.md'), 'new notes');
  const old = new Date('2024-01-02T03:04:05Z');
  fs.utimesSync(path.join(src, 'drop', 'Report', 'draft.docx'), old, old);

  const { server, port } = await startServer(root);
  const cfg = { id: 't', name: 'Test box', type: 'ssh', os: 'linux', host: '127.0.0.1', port, user: 'tester', keyPath: keyFile };
  const pins = {};
  const m = new Machine('t', { get: () => cfg, known: (k) => pins[k], remember: (k, fp) => { pins[k] = fp; }, confirmHost: async () => true });
  m.home = async () => '/home/tester'; // as SFTP sees it
  const rfs = new RemoteFs(m);
  try {
    // Home listing: folders first (a link to a folder counts as one), then files; ~/.nexus was made on connect.
    const l = await rfs.list('~');
    assert.strictEqual(l.path, '/home/tester');
    assert.deepStrictEqual(l.entries.map((e) => [e.name, e.dir]), [['.nexus', true], ['p', true], ['projects', true], ['notes.md', false]]);
    assert.deepStrictEqual((await rfs.list('~/projects')).entries.map((e) => e.name), ['web']);

    // A clash is reported before anything is written.
    const drop = [path.join(src, 'drop', 'Report'), path.join(src, 'drop', 'notes.md')];
    const ask = await rfs.upload('j1', drop, '~');
    assert.deepStrictEqual(ask.conflicts, ['notes.md']);
    assert.ok(!fs.existsSync(path.join(home, 'Report')));

    // Keep both: the folder goes in whole, the clashing file gets a new name, dates are kept.
    const seen = [];
    const r = await rfs.upload('j2', drop, '~', { conflict: 'rename', onProgress: (x) => seen.push(x) });
    assert.strictEqual(r.files, 3);
    assert.strictEqual(r.dirs, 2);
    assert.deepStrictEqual(r.renamed, { 'notes.md': 'notes (1).md' });
    assert.strictEqual(fs.readFileSync(path.join(home, 'Report', 'draft.docx'), 'utf8'), 'draft');
    assert.strictEqual(fs.statSync(path.join(home, 'Report', 'figures', 'fig1.png')).size, 300 * 1024);
    assert.strictEqual(fs.readFileSync(path.join(home, 'notes.md'), 'utf8'), 'hi');
    assert.strictEqual(fs.readFileSync(path.join(home, 'notes (1).md'), 'utf8'), 'new notes');
    assert.strictEqual(Math.round(fs.statSync(path.join(home, 'Report', 'draft.docx')).mtimeMs), old.getTime());
    const fin = seen.at(-1);
    assert.strictEqual(fin.done, 3);
    assert.strictEqual(fin.bytes, fin.totalBytes);

    // Replace overwrites files and merges into the existing folder; skip leaves both alone.
    fs.writeFileSync(path.join(src, 'drop', 'Report', 'draft.docx'), 'draft v2');
    fs.writeFileSync(path.join(home, 'Report', 'keep.txt'), 'mine');
    await rfs.upload('j3', drop, '/home/tester', { conflict: 'replace' });
    assert.strictEqual(fs.readFileSync(path.join(home, 'Report', 'draft.docx'), 'utf8'), 'draft v2');
    assert.strictEqual(fs.readFileSync(path.join(home, 'Report', 'keep.txt'), 'utf8'), 'mine');
    assert.strictEqual(fs.readFileSync(path.join(home, 'notes.md'), 'utf8'), 'new notes');
    const sk = await rfs.upload('j4', drop, '~', { conflict: 'skip' });
    assert.strictEqual(sk.files, 0);
    assert.strictEqual(sk.skipped, 2);

    // Into a sub-folder (a drop on a row of the tree), and a new folder made from the panel.
    assert.strictEqual((await rfs.mkdir('~/projects', 'data')).path, '/home/tester/projects/data');
    await rfs.upload('j5', [path.join(src, 'drop', 'notes.md')], '~/projects/data');
    assert.ok(fs.existsSync(path.join(home, 'projects', 'data', 'notes.md')));
    await assert.rejects(rfs.mkdir('~', '../escape'), /valid folder name/);
    await assert.rejects(rfs.upload('j6', drop, '~/notes.md'), /not a folder/);

    // Cancel mid-file: the job stops and no half-written file is left behind.
    fs.writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(24 * 1024 * 1024, 1));
    const c = await rfs.upload('j7', [path.join(src, 'big.bin')], '~', { onProgress: (x) => { if (x.bytes > 0) rfs.cancel('j7'); } });
    assert.strictEqual(c.cancelled, true);
    assert.ok(!fs.existsSync(path.join(home, 'big.bin')));
    // Browsing still works on the shared channel afterwards.
    assert.ok((await rfs.list('~')).entries.some((e) => e.name === 'Report'));
  } finally {
    m.disconnect();
    server.close();
    for (const x of [root, src]) fs.rmSync(x, { recursive: true, force: true });
  }
});
