// USB drop end to end: lib/remote's Machine against an in-process ssh2 server that honours ssh -R (tcpip-forward),
// and the real nexus-usb helper (python3) run in the server's throwaway home, writing into a folder here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { Server, Client, utils } = require('ssh2');
const { Machine } = require('../lib/remote');
const { UsbDrop, resolveInside, ejectPlan, openFlags } = require('../lib/usbdrop');

test('resolveInside keeps every path inside the USB folder', () => {
  const dir = path.resolve('/usb');
  assert.strictEqual(resolveInside(dir, '/a/b.txt'), path.join(dir, 'a', 'b.txt'));
  assert.strictEqual(resolveInside(dir, '/'), dir);
  assert.strictEqual(resolveInside(dir, '/../../x'), path.join(dir, 'x'));
  assert.strictEqual(resolveInside(dir, 'a/./b/../c'), path.join(dir, 'a', 'c'));
  for (const bad of ['/a\\..\\..\\x', '/c:x', '/a\x00b']) assert.strictEqual(resolveInside(dir, bad), null, bad);
});

test('openFlags maps every SFTP open mode (cp creates with CREAT|EXCL)', () => {
  const { OPEN_MODE: M } = utils.sftp;
  const C = fs.constants;
  assert.strictEqual(openFlags(M.READ), C.O_RDONLY);
  assert.strictEqual(openFlags(M.WRITE | M.CREAT | M.EXCL), C.O_WRONLY | C.O_CREAT | C.O_EXCL);
  assert.strictEqual(openFlags(M.READ | M.WRITE | M.CREAT | M.TRUNC), C.O_RDWR | C.O_CREAT | C.O_TRUNC);
  assert.strictEqual(openFlags(M.WRITE | M.APPEND), C.O_WRONLY | C.O_APPEND);
});

test('ejectPlan picks the volume to eject on each OS', () => {
  const [ps, args, root] = ejectPlan('E:\\ARES\\trip1', 'win32');
  assert.strictEqual(ps, 'powershell.exe');
  assert.match(args.at(-1), /ParseName\('E:'\)\.InvokeVerb\('Eject'\)/);
  assert.strictEqual(root, 'E:\\');
  assert.strictEqual(ejectPlan('\\\\server\\share\\x', 'win32'), null); // a network share isn't a drive to eject
  assert.deepStrictEqual(ejectPlan('/Volumes/STICK/ares', 'darwin').slice(0, 2), ['diskutil', ['eject', '/Volumes/STICK']]);
  assert.strictEqual(ejectPlan('/Users/me/ares', 'darwin'), null);
  const [sh, la] = ejectPlan('/media/me/STICK/a b', 'linux');
  assert.strictEqual(sh, 'sh');
  assert.strictEqual(la.at(-1), '/media/me/STICK/a b'); // passed as $1, never spliced into the script
  assert.match(la[1], /udisksctl unmount -b "\$dev" && udisksctl power-off -b "\$dev"/);
});

function startServer(home) {
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'publickey' ? ctx.accept() : ctx.reject(['publickey'])));
    client.on('ready', () => {
      client.setNoDelay(true);
      client.on('request', (accept, reject, name, info) => {
        if (name !== 'tcpip-forward') return reject && reject();
        const l = net.createServer((sock) => sock.setNoDelay(true) && client.forwardOut(info.bindAddr, l.address().port, sock.remoteAddress, sock.remotePort, (err, ch) => {
          if (err) return sock.destroy();
          sock.pipe(ch).pipe(sock);
        }));
        l.listen(0, '127.0.0.1', () => accept(l.address().port));
        client.on('close', () => l.close());
      });
      client.on('session', (accept) => accept().on('exec', (ok, _no, info) => {
        const ch = ok();
        const p = spawn('sh', ['-c', info.command], { env: { ...process.env, HOME: home }, cwd: home });
        p.stdout.on('data', (d) => ch.write(d));
        p.stderr.on('data', (d) => ch.stderr.write(d));
        ch.on('data', (d) => p.stdin.write(d));
        ch.on('end', () => p.stdin.end());
        p.on('close', (code) => { ch.exit(code == null ? 1 : code); ch.end(); });
      }));
    });
    client.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

// sshfs's side, played by an ssh2 client: through the forwarded port, with the key and host key Nexus wrote there.
function sftpAs(home, port, keyText = fs.readFileSync(path.join(home, '.nexus', 'usb_key'), 'utf8')) {
  const known = fs.readFileSync(path.join(home, '.nexus', 'usb_known_hosts'), 'utf8').trim().split(' ');
  const want = utils.parseKey(`${known[1]} ${known[2]}`).getPublicSSH();
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => c.setNoDelay(true) && c.sftp((e, s) => (e ? reject(e) : resolve({ c, s }))));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port, username: 'nexus', privateKey: keyText, hostVerifier: (k) => k.equals(want) });
  });
}
const p = (fn) => new Promise((resolve, reject) => fn((e, v) => (e ? reject(e) : resolve(v))));

test('over SSH: the machine reads and writes the USB folder here through the SFTP server', { skip: process.platform === 'win32' && 'needs sh', timeout: 60000 }, async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-usb-home-')));
  const usb = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-usb-stick-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-usb-outside-')));
  fs.writeFileSync(path.join(outside, 'secret'), 'no');
  fs.symlinkSync(outside, path.join(usb, 'escape'));
  const keyFile = path.join(home, 'client_key');
  fs.writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
  const { server, port } = await startServer(home);
  const cfg = { id: 't', name: 'Test box', type: 'ssh', os: 'linux', host: '127.0.0.1', port, user: 'tester', keyPath: keyFile };
  const pins = {};
  const m = new Machine('t', { get: () => cfg, known: (k) => pins[k], remember: (k, fp) => { pins[k] = fp; }, confirmHost: async () => true });
  const d = new UsbDrop(m, usb);
  let c;
  try {
    await d.start();
    const info = await d.info();
    assert.ok(info.armed && info.present && info.free > 0 && info.active === 0);
    assert.strictEqual(fs.statSync(path.join(home, '.nexus', 'usb_key')).mode & 0o777, 0o600);

    // Another key is turned away.
    await assert.rejects(sftpAs(home, d.port, utils.generateKeyPairSync('ed25519').private), /authentication/i);

    let s;
    ({ c, s } = await sftpAs(home, d.port));
    await p((cb) => s.mkdir('/trip1', cb));
    const big = Buffer.alloc(3 * 1024 * 1024 + 7, 0xab);
    await p((cb) => s.writeFile('/trip1/model.bin', big, cb));
    assert.ok(big.equals(fs.readFileSync(path.join(usb, 'trip1', 'model.bin'))));
    assert.ok(big.equals(await p((cb) => s.readFile('/trip1/model.bin', cb))));
    assert.strictEqual((await p((cb) => s.stat('/trip1/model.bin', cb))).size, big.length);
    await p((cb) => s.rename('/trip1/model.bin', '/trip1/m.bin', cb));
    // Requests are answered in order: sshfs sends OPEN and then LSTAT of the new file without waiting.
    const opened = p((cb) => s.open('/trip1/new.txt', 'wx', cb));
    const st = p((cb) => s.lstat('/trip1/new.txt', cb));
    const h = await opened;
    assert.strictEqual((await st).size, 0);
    await p((cb) => s.close(h, cb));
    await p((cb) => s.unlink('/trip1/new.txt', cb));
    assert.deepStrictEqual((await p((cb) => s.readdir('/trip1', cb))).map((x) => x.filename), ['m.bin']);
    assert.strictEqual((await d.info()).files, 2); // model.bin and new.txt
    assert.strictEqual((await d.info()).active, 0);

    // '..' stays at the stick's root; a symlink on the stick can't lead out of it.
    await p((cb) => s.writeFile('/../../up.txt', 'x', cb));
    assert.ok(fs.existsSync(path.join(usb, 'up.txt')));
    await assert.rejects(p((cb) => s.readFile('/escape/secret', cb)), /denied|outside/i);
    await assert.rejects(p((cb) => s.writeFile('/escape/new', 'x', cb)), /denied|outside/i);
    assert.ok(!fs.existsSync(path.join(outside, 'new')));

    await p((cb) => s.unlink('/trip1/m.bin', cb));
    await p((cb) => s.rmdir('/trip1', cb));
    assert.ok(!fs.existsSync(path.join(usb, 'trip1')));
    c.end();

    // Stopping removes the key from the machine.
    await d.stop();
    assert.ok(!fs.existsSync(path.join(home, '.nexus', 'usb_key')));
  } finally {
    if (c) c.end();
    await d.stop().catch(() => {});
    m.disconnect();
    server.close();
    for (const x of [home, usb, outside]) fs.rmSync(x, { recursive: true, force: true });
  }
});
