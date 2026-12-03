// USB drop end to end: lib/remote's Machine against an in-process ssh2 server that honours ssh -R (tcpip-forward),
// and the real nexus-usb helper (python3) run in the server's throwaway home, writing into a folder here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Server, utils } = require('ssh2');
const { Machine } = require('../lib/remote');
const { UsbDrop, resolveInside, ejectPlan } = require('../lib/usbdrop');

const hasPy = (() => { try { execFileSync('python3', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('resolveInside keeps every path inside the USB folder', () => {
  const dir = path.resolve('/usb');
  assert.strictEqual(resolveInside(dir, 'a/b.txt'), path.join(dir, 'a', 'b.txt'));
  assert.strictEqual(resolveInside(dir, 'a%20b/c'), path.join(dir, 'a b', 'c'));
  for (const bad of ['', '..', 'a/../../x', '%2e%2e/x', 'a\\b', 'c:x', 'a/%00', '%E0%A4%A', './x']) assert.strictEqual(resolveInside(dir, bad), null, bad);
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
      client.on('request', (accept, reject, name, info) => {
        if (name !== 'tcpip-forward') return reject && reject();
        const l = net.createServer((sock) => client.forwardOut(info.bindAddr, l.address().port, sock.remoteAddress, sock.remotePort, (err, ch) => {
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

const helper = (home, args) => new Promise((resolve) => {
  const p = spawn('python3', [path.join(home, '.nexus', 'bin', 'nexus-usb'), ...args], { env: { ...process.env, HOME: home }, cwd: home });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, out, err }));
});

test('over SSH: the machine writes files and folders onto the USB folder here', { skip: (process.platform === 'win32' || !hasPy) && 'needs sh and python3', timeout: 60000 }, async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-usb-home-')));
  const usb = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-usb-stick-')));
  const keyFile = path.join(home, 'client_key');
  fs.writeFileSync(keyFile, utils.generateKeyPairSync('ed25519').private, { mode: 0o600 });
  const { server, port } = await startServer(home);
  const cfg = { id: 't', name: 'Test box', type: 'ssh', os: 'linux', host: '127.0.0.1', port, user: 'tester', keyPath: keyFile };
  const pins = {};
  const m = new Machine('t', { get: () => cfg, known: (k) => pins[k], remember: (k, fp) => { pins[k] = fp; }, confirmHost: async () => true });
  const d = new UsbDrop(m, usb);
  try {
    await d.start();
    let info = await d.info();
    assert.ok(info.armed && info.present && info.free > 0 && info.active === 0);
    assert.strictEqual((fs.statSync(path.join(home, '.nexus', 'usb.env')).mode & 0o777), 0o600);

    const big = Buffer.alloc(3 * 1024 * 1024 + 7, 0xab);
    fs.writeFileSync(path.join(home, 'model.bin'), big);
    fs.mkdirSync(path.join(home, 'kit', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kit', 'a.txt'), 'A');
    fs.writeFileSync(path.join(home, 'kit', 'sub', 'b c.txt'), 'BC');

    let r = await helper(home, ['--to', 'trip1', 'model.bin', 'kit']);
    assert.strictEqual(r.code, 0, r.err);
    assert.ok(big.equals(fs.readFileSync(path.join(usb, 'trip1', 'model.bin'))));
    assert.strictEqual(fs.readFileSync(path.join(usb, 'trip1', 'kit', 'sub', 'b c.txt'), 'utf8'), 'BC');
    assert.match(r.out, /trip1\/kit\/a\.txt {2}1 bytes {2}sha256 ok/);
    assert.deepStrictEqual(fs.readdirSync(path.join(usb, 'trip1')).filter((f) => f.endsWith('.nexus-part')), []);
    assert.strictEqual((await d.info()).files, 3);

    r = await helper(home, ['status']);
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /GB free/);

    // A wrong token is refused and writes nothing.
    fs.writeFileSync(path.join(home, '.nexus', 'usb.env'), `NEXUS_USB_PORT=${d.port}\nNEXUS_USB_TOKEN=nope\n`);
    r = await helper(home, ['model.bin']);
    assert.notStrictEqual(r.code, 0);
    assert.match(r.err, /bad token/);
    assert.ok(!fs.existsSync(path.join(usb, 'model.bin')));

    // Stopping removes the machine's key file, so the helper says so instead of hanging.
    await d.stop();
    assert.ok(!fs.existsSync(path.join(home, '.nexus', 'usb.env')));
    r = await helper(home, ['model.bin']);
    assert.match(r.err, /no USB drive is open/);
  } finally {
    await d.stop().catch(() => {});
    m.disconnect();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(usb, { recursive: true, force: true });
  }
});
