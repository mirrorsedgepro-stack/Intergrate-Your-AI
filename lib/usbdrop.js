// Write to a USB drive on this computer from an SSH machine (ssh -R over the machine's existing connection): the
// machine's sshd listens on its own loopback, and what arrives there is written into the folder picked here (a USB
// stick). On the machine: `~/.nexus/bin/nexus-usb FILE...`. Every request needs a random token kept in
// ~/.nexus/usb.env (mode 600): the loopback port is reachable by every account on that machine.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const HELPER = String.raw`#!/usr/bin/env python3
"""nexus-usb: copy files from this machine onto the USB drive picked in Nexus on the other computer.
usage: nexus-usb [--to DIR] PATH...   copy files (folders whole) into DIR on the USB drive
       nexus-usb status               the USB folder and its free space
Each file is synced to the drive and its SHA-256 checked before the next one starts."""
import hashlib, http.client, json, os, sys, urllib.parse

def env():
    try:
        with open(os.path.expanduser('~/.nexus/usb.env')) as f:
            d = dict(l.strip().split('=', 1) for l in f if '=' in l)
        return int(d['NEXUS_USB_PORT']), d['NEXUS_USB_TOKEN']
    except (OSError, KeyError, ValueError):
        sys.exit('nexus-usb: no USB drive is open. In Nexus, on the other computer: machine menu > Write to a USB drive...')

def req(method, rel, body=None, size=0):
    port, tok = env()
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=900)
    c.putrequest(method, '/' + urllib.parse.quote(rel))
    c.putheader('Authorization', 'Bearer ' + tok)
    if body is not None:
        c.putheader('Content-Length', str(size))
    c.endheaders()
    h = hashlib.sha256()
    if body is not None:
        while True:
            chunk = body.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
            c.send(chunk)
    r = c.getresponse()
    raw = r.read()
    try:
        data = json.loads(raw or b'{}')
    except ValueError:
        data = {'error': raw[:200].decode('utf8', 'replace')}
    if r.status >= 300:
        sys.exit('nexus-usb: %s: %s' % (rel or 'status', data.get('error', r.status)))
    if body is not None and data.get('sha256') != h.hexdigest():
        sys.exit('nexus-usb: %s: checksum mismatch on the USB copy' % rel)
    return data

a = sys.argv[1:]
if not a or a[0] in ('-h', '--help'):
    print(__doc__)
    sys.exit(0)
if a == ['status']:
    s = req('GET', '')
    print('%s: %.1f GB free' % (s['dir'], s['free'] / 1e9))
    sys.exit(0)
to = ''
if a[0] == '--to':
    if len(a) < 3:
        sys.exit('nexus-usb: --to needs a folder and at least one path')
    to, a = a[1].strip('/'), a[2:]
for p in a:
    p = os.path.abspath(p)
    if os.path.isfile(p):
        files = [p]
    elif os.path.isdir(p):
        files = sorted(os.path.join(r, f) for r, _, fs in os.walk(p) for f in fs)
    else:
        sys.exit('nexus-usb: %s: no such file or folder' % p)
    for f in files:
        rel = '/'.join(x for x in (to, os.path.relpath(f, os.path.dirname(p)).replace(os.sep, '/')) if x)
        with open(f, 'rb') as fh:
            d = req('PUT', rel, fh, os.fstat(fh.fileno()).st_size)
        print('%s  %d bytes  sha256 ok' % (rel, d['bytes']))
`;

// A relative path from the machine -> absolute path inside dir, or null. No '..', no drive letters, nothing Windows
// can't name.
function resolveInside(dir, rel) {
  let s;
  try { s = decodeURIComponent(rel); } catch { return null; }
  const segs = s.split('/').filter(Boolean);
  if (!segs.length || segs.some((x) => x === '.' || x === '..' || /[\\:*?"<>|\x00-\x1f]/.test(x))) return null;
  const abs = path.join(dir, ...segs);
  return abs.startsWith(dir + path.sep) ? abs : null;
}

// How to eject the drive a folder lives on, per OS: [program, args], or null when it isn't on a removable volume.
function ejectPlan(dir, platform = process.platform) {
  if (platform === 'win32') {
    const root = path.win32.parse(dir).root; // "E:\\"
    if (!/^[A-Za-z]:\\$/.test(root)) return null;
    const letter = root.slice(0, 2);
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object -ComObject Shell.Application).Namespace(17).ParseName('${letter}').InvokeVerb('Eject')`], root];
  }
  if (platform === 'darwin') {
    const m = /^\/Volumes\/[^/]+/.exec(dir);
    return m ? ['diskutil', ['eject', m[0]], m[0]] : null;
  }
  return ['sh', ['-c', 'dev=$(findmnt -no SOURCE -T "$1") && case "$(lsblk -ndo RM,HOTPLUG "$dev" 2>/dev/null)" in *1*) ;; *) echo "$1 is not on a removable drive" >&2; exit 1;; esac && udisksctl unmount -b "$dev" && udisksctl power-off -b "$dev"', 'eject', dir], null];
}

// Eject, then wait until the volume is really gone (Windows' Eject verb reports nothing, success or not).
async function ejectDrive(dir) {
  const plan = ejectPlan(dir);
  if (!plan) throw new Error(`${dir} is not on a drive that can be ejected`);
  const [cmd, args, root] = plan;
  await new Promise((resolve, reject) => execFile(cmd, args, { timeout: 30000, windowsHide: true }, (e, _o, err) => (e ? reject(new Error(String(err || e.message).trim().split('\n').pop())) : resolve())));
  const gone = root || dir;
  for (let i = 0; i < 20 && fs.existsSync(gone); i++) await new Promise((r) => setTimeout(r, 500));
  if (fs.existsSync(gone)) throw new Error('The drive is still mounted: something on this computer has a file open on it');
}

class UsbDrop {
  constructor(machine, dir) {
    this.machine = machine;
    this.dir = path.resolve(dir);
    this.token = crypto.randomBytes(24).toString('hex');
    this.port = null;
    this.conn = null;
    this.files = 0;
    this.bytes = 0;
    this.active = 0; // uploads in progress: eject waits for none
    this.lastError = null;
    this.http = http.createServer((req, res) => this.handle(req, res));
    this.onTcp = (info, accept) => { if (info.destPort === this.port) this.http.emit('connection', accept()); };
    this.onStatus = (status) => { if (status === 'online') this.arm().catch((e) => { this.lastError = e.message; }); };
  }

  async start() {
    this.machine.on('status', this.onStatus);
    await this.machine.connect();
    await this.arm();
    return this;
  }

  // (Re)open the remote listener on the current connection; a reconnect gets a new port, so usb.env is rewritten.
  // connect() also fires 'online', so start() and onStatus can both get here: one forward per connection, shared.
  arm() {
    const conn = this.machine.conn;
    if (!conn) return Promise.resolve();
    if (conn !== this.conn) { this.conn = conn; this.arming = this.forward(conn); }
    return this.arming;
  }

  async forward(conn) {
    conn.on('tcp connection', this.onTcp);
    try {
      this.port = await new Promise((resolve, reject) => conn.forwardIn('127.0.0.1', 0, (e, p) => (e ? reject(new Error(`The machine refused the reverse forward (sshd AllowTcpForwarding?): ${e.message}`)) : resolve(p))));
    } catch (e) { conn.off('tcp connection', this.onTcp); this.conn = null; throw e; }
    await this.machine.exec('umask 077; mkdir -p ~/.nexus/bin && cat > ~/.nexus/usb.env', `NEXUS_USB_PORT=${this.port}\nNEXUS_USB_TOKEN=${this.token}\n`);
    await this.machine.exec('umask 077; mkdir -p ~/.nexus/bin && cat > ~/.nexus/bin/nexus-usb && chmod 700 ~/.nexus/bin/nexus-usb', HELPER);
    this.lastError = null;
  }

  async stop() {
    this.machine.off('status', this.onStatus);
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      conn.off('tcp connection', this.onTcp);
      try { conn.unforwardIn('127.0.0.1', this.port); } catch {}
      await this.machine.exec('rm -f ~/.nexus/usb.env').catch(() => {});
    }
    this.http.close();
  }

  async info() {
    const present = fs.existsSync(this.dir);
    const free = present ? await fs.promises.statfs(this.dir).then((s) => s.bavail * s.bsize, () => null) : null;
    return { dir: this.dir, port: this.port, files: this.files, bytes: this.bytes, active: this.active, present, free, armed: !!this.conn && this.machine.conn === this.conn, error: this.lastError };
  }

  async eject() {
    if (this.active) throw new Error(`${this.active} file${this.active > 1 ? 's are' : ' is'} still being written to the drive`);
    await ejectDrive(this.dir);
  }

  handle(req, res) {
    const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const auth = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${this.token}`);
    if (auth.length !== want.length || !crypto.timingSafeEqual(auth, want)) { req.resume(); return reply(401, { error: 'bad token' }); }
    if (!fs.existsSync(this.dir)) { req.resume(); return reply(503, { error: `USB folder ${this.dir} is not there (drive unplugged?)` }); }
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && url === '/') {
      return fs.promises.statfs(this.dir).then((s) => reply(200, { dir: this.dir, free: s.bavail * s.bsize }), (e) => reply(500, { error: e.message }));
    }
    if (req.method !== 'PUT') { req.resume(); return reply(405, { error: 'PUT a file, or GET / for status' }); }
    const target = resolveInside(this.dir, url.slice(1));
    if (!target) { req.resume(); return reply(400, { error: 'bad path' }); }
    const part = `${target}.${crypto.randomBytes(4).toString('hex')}.nexus-part`;
    const size = Number(req.headers['content-length']);
    this.active++;
    (async () => {
      const s = await fs.promises.statfs(this.dir);
      if (size > s.bavail * s.bsize) throw Object.assign(new Error(`not enough space on the USB drive (${size} bytes needed)`), { code507: true });
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const fh = await fs.promises.open(part, 'w');
      const hash = crypto.createHash('sha256');
      let n = 0;
      try {
        for await (const chunk of req) { hash.update(chunk); n += chunk.length; await fh.write(chunk); }
        if (req.readableAborted || (size >= 0 && n !== size)) throw new Error('upload cut short');
        await fh.sync(); // on the stick before we say so, not in the OS write cache
      } finally { await fh.close(); }
      await fs.promises.rename(part, target);
      this.files++;
      this.bytes += n;
      reply(201, { path: path.relative(this.dir, target), bytes: n, sha256: hash.digest('hex') });
    })().catch((e) => {
      fs.promises.unlink(part).catch(() => {});
      if (!res.headersSent) reply(e.code507 ? 507 : 500, { error: e.message });
    }).finally(() => { this.active--; });
  }
}

module.exports = { UsbDrop, resolveInside, ejectPlan, HELPER };
