// A USB drive on this computer, mounted on an SSH machine at ~/nexus-usb. Over the machine's existing connection the
// machine's sshd listens on its own loopback (ssh -R); what arrives there is a small SSH server here that serves the
// picked folder over SFTP, and Nexus runs sshfs on the machine against it. That server accepts one key, made for this
// drop and kept in ~/.nexus/usb_key (mode 600): the loopback port is reachable by every account on that machine.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Server, utils } = require('ssh2');

const { OPEN_MODE, STATUS_CODE } = utils.sftp;
const MOUNT = '"$HOME/nexus-usb"';

// An SFTP path from the machine -> absolute path inside dir, or null. Every path is taken as rooted at the folder
// ('..' can't climb out of it); no drive letters, nothing Windows can't name.
function resolveInside(dir, p) {
  const segs = path.posix.normalize('/' + String(p)).split('/').filter(Boolean);
  if (segs.some((x) => /[\\:*?"<>|\x00-\x1f]/.test(x))) return null;
  return segs.length ? path.join(dir, ...segs) : dir;
}

// How to eject the drive a folder lives on, per OS: [program, args, volume root], or null when it can't be.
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

// SFTP open flags -> fs.open flags. Every combination (cp asks for CREAT|EXCL, which ssh2's flagsToString lacks).
function openFlags(f) {
  const C = fs.constants;
  const rw = (f & OPEN_MODE.READ) && (f & (OPEN_MODE.WRITE | OPEN_MODE.APPEND)) ? C.O_RDWR : f & (OPEN_MODE.WRITE | OPEN_MODE.APPEND) ? C.O_WRONLY : C.O_RDONLY;
  return rw | (f & OPEN_MODE.APPEND ? C.O_APPEND : 0) | (f & OPEN_MODE.CREAT ? C.O_CREAT : 0) | (f & OPEN_MODE.TRUNC ? C.O_TRUNC : 0) | (f & OPEN_MODE.EXCL ? C.O_EXCL : 0);
}

const attrsOf = (st) => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
const codeOf = (e) => (e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : e && (e.code === 'EACCES' || e.code === 'EPERM') ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE);

class UsbDrop {
  constructor(machine, dir) {
    this.machine = machine;
    this.dir = path.resolve(dir);
    this.hostKey = utils.generateKeyPairSync('ed25519');
    this.clientKey = utils.generateKeyPairSync('ed25519');
    this.clientPub = utils.parseKey(this.clientKey.public);
    this.port = null;
    this.conn = null;
    this.mounted = false;
    this.mounting = false;
    this.files = 0;   // files written and closed
    this.bytes = 0;
    this.active = 0;  // files open for writing: eject waits for none
    this.lastError = null;
    this.ssh = new Server({ hostKeys: [this.hostKey.private] }, (client) => this.serve(client));
    this.onTcp = (info, accept) => { if (info.destPort === this.port) this.ssh.injectSocket(accept()); };
    this.onStatus = (status) => { if (status === 'online') this.arm().catch((e) => { this.lastError = e.message; }); };
    // A stick plugged back in after an eject (or a first mount that failed) is retried here.
    this.timer = setInterval(() => { if (this.conn && this.port && !this.mounted && !this.mounting && !this.held && fs.existsSync(this.dir)) this.mount().catch(() => {}); }, 5000);
    this.timer.unref?.();
  }

  async start() {
    this.machine.on('status', this.onStatus);
    await this.machine.connect();
    await this.arm();
    return this;
  }

  // connect() also fires 'online', so start() and onStatus can both get here: one forward per connection, shared.
  arm() {
    const conn = this.machine.conn;
    if (!conn) return Promise.resolve();
    if (conn !== this.conn) { this.conn = conn; this.mounted = false; this.arming = this.forward(conn); }
    return this.arming;
  }

  async forward(conn) {
    conn.setNoDelay(true); // SFTP is many small request/reply round trips: Nagle + delayed ACK stall each one ~40 ms
    conn.on('tcp connection', this.onTcp);
    try {
      this.port = await new Promise((resolve, reject) => conn.forwardIn('127.0.0.1', 0, (e, p) => (e ? reject(new Error(`The machine refused the reverse forward (sshd AllowTcpForwarding?): ${e.message}`)) : resolve(p))));
    } catch (e) { conn.off('tcp connection', this.onTcp); this.conn = null; throw e; }
    // usb.env and bin/nexus-usb are 2.2.0's send-only helper, replaced by the mount.
    await this.machine.exec('umask 077; mkdir -p ~/.nexus && rm -f ~/.nexus/usb.env ~/.nexus/bin/nexus-usb && cat > ~/.nexus/usb_key', this.clientKey.private);
    await this.machine.exec('umask 077; cat > ~/.nexus/usb_known_hosts', `nexus-usb ${this.hostKey.public}\n`);
    this.lastError = null;
    if (fs.existsSync(this.dir)) await this.mount().catch(() => {}); // the error shows on the card; the timer retries
  }

  async mount() {
    if (!this.conn) return;
    this.mounting = true;
    try {
      const opts = ['IdentityFile=$HOME/.nexus/usb_key', 'IdentitiesOnly=yes', 'UserKnownHostsFile=$HOME/.nexus/usb_known_hosts', 'StrictHostKeyChecking=yes',
        'HostKeyAlias=nexus-usb', 'BatchMode=yes', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'idmap=user'].join(',');
      const r = await this.machine.exec(`command -v sshfs >/dev/null || { echo "sshfs is not installed on this machine (sudo apt install sshfs)"; exit 3; }; `
        + `mkdir -p ${MOUNT}; fusermount -uz ${MOUNT} 2>/dev/null || fusermount3 -uz ${MOUNT} 2>/dev/null; `
        + `sshfs -p ${this.port} -o "${opts}" nexus@127.0.0.1:/ ${MOUNT} 2>&1`, null, 30000);
      if (r.code) throw new Error(`Mounting on the machine failed: ${(r.stdout + r.stderr).trim().split('\n').pop()}`);
      this.mounted = true;
      this.lastError = null;
    } catch (e) { this.lastError = e.message; throw e; } finally { this.mounting = false; }
  }

  // Unmount on the machine; refuses (rather than lazily detaching) when something there still uses it.
  async unmount({ force = false } = {}) {
    if (!this.machine.conn) { this.mounted = false; return; }
    const r = await this.machine.exec(`mountpoint -q ${MOUNT} || exit 0; fusermount -u${force ? 'z' : ''} ${MOUNT} 2>&1 || fusermount3 -u${force ? 'z' : ''} ${MOUNT} 2>&1`);
    if (r.code) throw new Error(`~/nexus-usb is in use on the machine (a shell in it, or a file open): ${(r.stdout + r.stderr).trim().split('\n').pop()}`);
    this.mounted = false;
  }

  async stop() {
    clearInterval(this.timer);
    this.machine.off('status', this.onStatus);
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      await this.unmount({ force: true }).catch(() => {});
      conn.off('tcp connection', this.onTcp);
      try { conn.unforwardIn('127.0.0.1', this.port); } catch {}
      await this.machine.exec('rm -f ~/.nexus/usb_key ~/.nexus/usb_known_hosts').catch(() => {});
    }
    this.ssh.close();
  }

  async info() {
    const present = fs.existsSync(this.dir);
    const free = present ? await fs.promises.statfs(this.dir).then((s) => s.bavail * s.bsize, () => null) : null;
    return { dir: this.dir, mount: '~/nexus-usb', mounted: this.mounted, port: this.port, files: this.files, bytes: this.bytes, active: this.active, present, free, armed: !!this.conn && this.machine.conn === this.conn, error: this.lastError };
  }

  // Unmount on the machine, then eject here. `held` keeps the retry timer from remounting the stick mid-eject.
  async eject() {
    if (this.active) throw new Error(`${this.active} file${this.active > 1 ? 's are' : ' is'} still being written to the drive`);
    this.held = true;
    try {
      await this.unmount();
      try { await ejectDrive(this.dir); } catch (e) { if (fs.existsSync(this.dir)) await this.mount().catch(() => {}); throw e; }
    } finally { this.held = false; }
  }

  // ---- the SSH/SFTP server the machine's sshfs talks to ----
  serve(client) {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      const k = this.clientPub;
      const ok = ctx.method === 'publickey' && ctx.username === 'nexus' && ctx.key.algo === k.type && ctx.key.data.equals(k.getPublicSSH())
        && (!ctx.signature || k.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true);
      if (ok) ctx.accept(); else ctx.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', (accept) => {
      const session = accept();
      session.on('sftp', (acc) => this.sftp(acc()));
      session.on('exec', (_a, reject) => reject && reject());
      session.on('shell', (_a, reject) => reject && reject());
      session.on('pty', (_a, reject) => reject && reject());
    }));
  }

  sftp(s) {
    const handles = new Map();
    let next = 0;
    const newHandle = (h) => { const b = Buffer.alloc(4); b.writeUInt32BE(++next); handles.set(b.toString('hex'), h); return b; };
    const get = (b) => handles.get(Buffer.from(b).toString('hex'));
    // The real path inside the drive (a symlink on the stick can't point out of it); for a path that doesn't exist
    // yet, its parent must be inside.
    const where = async (p) => {
      const abs = resolveInside(this.dir, p);
      if (!abs) throw Object.assign(new Error('bad path'), { code: 'EACCES' });
      const root = await fs.promises.realpath(this.dir);
      let real;
      try { real = await fs.promises.realpath(abs); } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        real = path.join(await fs.promises.realpath(path.dirname(abs)), path.basename(abs));
      }
      if (real !== root && !real.startsWith(root + path.sep)) throw Object.assign(new Error('outside the drive'), { code: 'EACCES' });
      return real;
    };
    // One request at a time, in order, as OpenSSH's sftp-server does: sshfs sends OPEN and the LSTAT after it
    // without waiting, and expects the file to exist by then.
    let queue = Promise.resolve();
    // A reply to a connection that has gone throws (ssh2 2.x: "Not connected"); nobody is left to tell.
    const run = (reqid, fn) => { queue = queue.then(fn).catch((e) => { try { s.status(reqid, codeOf(e), e.message); } catch { /* gone */ } }); };
    const ok = (reqid) => s.status(reqid, STATUS_CODE.OK);
    const badHandle = (reqid) => s.status(reqid, STATUS_CODE.FAILURE, 'bad handle');
    const setattrs = async (a, { chmod, truncate, utimes }) => {
      if (a.size != null) await truncate(a.size);
      if (a.mode != null) await chmod(a.mode & 0o7777).catch(() => {}); // FAT/exFAT sticks have no modes
      if (a.mtime != null) await utimes(a.atime != null ? a.atime : a.mtime, a.mtime).catch(() => {});
    };
    const statOf = async (reqid, p) => s.attrs(reqid, attrsOf(await fs.promises.stat(await where(p))));

    s.on('REALPATH', (reqid, p) => run(reqid, async () => { const n = path.posix.normalize('/' + p); s.name(reqid, [{ filename: n, longname: n, attrs: {} }]); }));
    s.on('STAT', (reqid, p) => run(reqid, () => statOf(reqid, p)));
    s.on('LSTAT', (reqid, p) => run(reqid, () => statOf(reqid, p)));
    s.on('OPENDIR', (reqid, p) => run(reqid, async () => {
      const d = await where(p);
      s.handle(reqid, newHandle({ dir: d, names: await fs.promises.readdir(d) }));
    }));
    s.on('READDIR', (reqid, hb) => run(reqid, async () => {
      const h = get(hb);
      if (!h || !h.names) return badHandle(reqid);
      if (!h.names.length) return s.status(reqid, STATUS_CODE.EOF);
      const out = [];
      for (const n of h.names.splice(0, 100)) {
        const st = await fs.promises.stat(path.join(h.dir, n)).catch(() => null);
        if (st) out.push({ filename: n, longname: n, attrs: attrsOf(st) });
      }
      s.name(reqid, out);
    }));
    s.on('OPEN', (reqid, p, flags, attrs) => run(reqid, async () => {
      const fh = await fs.promises.open(await where(p), openFlags(flags), attrs && attrs.mode != null ? attrs.mode & 0o777 : 0o666);
      const write = !!(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND));
      if (write) this.active++;
      s.handle(reqid, newHandle({ fh, write, n: 0 }));
    }));
    s.on('READ', (reqid, hb, offset, len) => run(reqid, async () => {
      const h = get(hb);
      if (!h || !h.fh) return badHandle(reqid);
      const buf = Buffer.alloc(Math.min(len, 256 * 1024));
      const { bytesRead } = await h.fh.read(buf, 0, buf.length, offset);
      if (!bytesRead) return s.status(reqid, STATUS_CODE.EOF);
      s.data(reqid, buf.subarray(0, bytesRead));
    }));
    s.on('WRITE', (reqid, hb, offset, data) => run(reqid, async () => {
      const h = get(hb);
      if (!h || !h.fh) return badHandle(reqid);
      await h.fh.write(data, 0, data.length, offset);
      h.n += data.length;
      ok(reqid);
    }));
    s.on('FSTAT', (reqid, hb) => run(reqid, async () => {
      const h = get(hb);
      if (!h || !h.fh) return badHandle(reqid);
      s.attrs(reqid, attrsOf(await h.fh.stat()));
    }));
    s.on('FSETSTAT', (reqid, hb, a) => run(reqid, async () => {
      const h = get(hb);
      if (!h || !h.fh) return badHandle(reqid);
      await setattrs(a, { truncate: (n) => h.fh.truncate(n), chmod: (m) => h.fh.chmod(m), utimes: (at, mt) => h.fh.utimes(at, mt) });
      ok(reqid);
    }));
    s.on('SETSTAT', (reqid, p, a) => run(reqid, async () => {
      const f = await where(p);
      await setattrs(a, { truncate: (n) => fs.promises.truncate(f, n), chmod: (m) => fs.promises.chmod(f, m), utimes: (at, mt) => fs.promises.utimes(f, at, mt) });
      ok(reqid);
    }));
    s.on('CLOSE', (reqid, hb) => run(reqid, async () => {
      const key = Buffer.from(hb).toString('hex');
      const h = handles.get(key);
      if (!h) return badHandle(reqid);
      handles.delete(key);
      if (h.fh) {
        try { if (h.write) await h.fh.sync(); } finally { // on the stick before cp returns, not in the OS write cache
          await h.fh.close();
          if (h.write) { this.active--; this.files++; this.bytes += h.n; }
        }
      }
      ok(reqid);
    }));
    s.on('REMOVE', (reqid, p) => run(reqid, async () => { await fs.promises.unlink(await where(p)); ok(reqid); }));
    s.on('RMDIR', (reqid, p) => run(reqid, async () => { await fs.promises.rmdir(await where(p)); ok(reqid); }));
    s.on('MKDIR', (reqid, p) => run(reqid, async () => { await fs.promises.mkdir(await where(p)); ok(reqid); }));
    s.on('RENAME', (reqid, a, b) => run(reqid, async () => { await fs.promises.rename(await where(a), await where(b)); ok(reqid); }));
    s.on('READLINK', (reqid) => run(reqid, async () => s.status(reqid, STATUS_CODE.OP_UNSUPPORTED)));
    s.on('SYMLINK', (reqid) => run(reqid, async () => s.status(reqid, STATUS_CODE.OP_UNSUPPORTED)));
    // A dropped sshfs leaves handles open: close them so the drive can be ejected.
    s.on('close', () => {
      for (const h of handles.values()) if (h.fh) { h.fh.close().catch(() => {}); if (h.write) this.active--; }
      handles.clear();
    });
  }
}

module.exports = { UsbDrop, resolveInside, ejectPlan, openFlags };
