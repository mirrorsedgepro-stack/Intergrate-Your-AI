'use strict';
// The Files panel's side of an SSH machine: browse its folders over SFTP and upload files and whole folders dropped
// from this computer (Explorer, Finder) into any folder there. Browsing shares one SFTP channel per connection;
// each upload gets its own channel, so the tree stays responsive and a cancel can cut the transfer mid-file.
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 5000;   // per folder listing; the rest are reported as truncated
const MAX_FILES = 20000;    // per drop
const MAX_DEPTH = 64;       // folders deep, per download
const STAT_BATCH = 32;      // symlinks resolved at once when listing

// ---- remote (POSIX) path helpers ----
const posixJoin = (dir, name) => (dir === '/' ? `/${name}` : `${String(dir).replace(/\/+$/, '')}/${name}`);
const posixParent = (p) => { const s = String(p).replace(/\/+$/, ''); const i = s.lastIndexOf('/'); return i <= 0 ? '/' : s.slice(0, i); };
// A file or folder name that can be created inside a folder as-is.
const validName = (n) => typeof n === 'string' && n.length > 0 && n.length <= 255 && n !== '.' && n !== '..' && !/[/\0]/.test(n);
// "~", "~/x", "/x" -> absolute; anything else is taken relative to home.
function expandRemote(p, home) {
  let s = String(p == null ? '' : p).trim().replace(/\\/g, '/');
  if (s.includes('\0')) throw new Error('Bad path');
  if (!s || s === '~') s = home;
  else if (s.startsWith('~/')) s = home + s.slice(1);
  else if (!s.startsWith('/')) s = `${home}/${s}`;
  const n = path.posix.normalize(s);
  return n.length > 1 ? n.replace(/\/+$/, '') : n;
}
// "report.pdf" -> "report (1).pdf", "data" -> "data (1)", ".env" -> ".env (1)": the first name not in `taken`.
function uniqueName(name, taken) {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 1; ; i++) { const n = `${stem} (${i})${ext}`; if (!taken.has(n)) return n; }
}

// Local files and folders -> what to create on the machine. roots: [{ local, name }] (name = the name it gets in
// `remoteDir`). Folders are walked depth-first, parents before children. Symlinks, junctions and devices are skipped
// (a link could loop, or point at something the drop didn't mean to send).
function planUpload(roots, remoteDir) {
  const plan = { dirs: [], files: [], skipped: [], bytes: 0 };
  const add = (local, remote, st) => {
    if (plan.files.length >= MAX_FILES) throw new Error(`More than ${MAX_FILES} files in one drop`);
    plan.files.push({ local, remote, size: st.size, mtime: st.mtimeMs / 1000 });
    plan.bytes += st.size;
  };
  const walk = (local, remote) => {
    const st = fs.lstatSync(local);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) { plan.skipped.push(local); return; }
    if (st.isFile()) { add(local, remote, st); return; }
    plan.dirs.push(remote);
    let names;
    try { names = fs.readdirSync(local); } catch { plan.skipped.push(local); return; }
    for (const n of names.sort()) {
      if (!validName(n)) { plan.skipped.push(path.join(local, n)); continue; }
      walk(path.join(local, n), posixJoin(remote, n));
    }
  };
  for (const r of roots) {
    if (!validName(r.name)) throw new Error(`Can't upload a file named ${JSON.stringify(r.name)}`);
    walk(r.local, posixJoin(remoteDir, r.name));
  }
  return plan;
}

// A name from the machine -> a name this computer can create, or null when it can't be one (".", "..", has a slash).
// Windows forbids some characters, trailing dots/spaces and device names (CON, NUL, COM1…).
function localName(name, platform = process.platform) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\0]/.test(name)) return null;
  if (platform !== 'win32') return name;
  let n = name.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (!n) n = '_';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = `_${n}`;
  return n.slice(0, 240);
}
// Windows and macOS folders can't hold "a.txt" and "A.TXT" side by side.
const foldFor = (platform) => (platform === 'win32' || platform === 'darwin' ? (n) => n.toLowerCase() : (n) => n);

const p = (fn) => new Promise((resolve, reject) => fn((e, v) => (e ? reject(e) : resolve(v))));
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000;
const isReg = (mode) => (mode & S_IFMT) === S_IFREG;
const kindOf = (mode) => ((mode & S_IFMT) === S_IFDIR ? 'dir' : (mode & S_IFMT) === S_IFLNK ? 'link' : 'file');
const byName = (a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

// Files and folders on the machine -> what to create here. roots: [{ remote, local, attrs }]. Folders are walked
// parents-first. Links inside a folder, devices and sockets are skipped (a link could loop); names this computer
// can't hold are adjusted (localName) and kept apart when they would collide.
async function planDownload(sftp, roots, platform = process.platform) {
  const plan = { dirs: [], files: [], skipped: [], bytes: 0 };
  const fold = foldFor(platform);
  const walk = async (remote, local, attrs, depth) => {
    if (kindOf(attrs.mode) === 'dir') {
      let list;
      if (depth > MAX_DEPTH) { plan.skipped.push(remote); return; } // a server that hides links could loop
      try { list = await p((cb) => sftp.readdir(remote, cb)); } catch { plan.skipped.push(remote); return; }
      plan.dirs.push(local);
      const taken = new Set();
      const names = { has: (n) => taken.has(fold(n)) };
      for (const e of list.sort((a, b) => (a.filename < b.filename ? -1 : 1))) {
        if (e.filename === '.' || e.filename === '..') continue;
        const r = posixJoin(remote, e.filename);
        const base = localName(e.filename, platform);
        if (!base || kindOf(e.attrs.mode) === 'link') { plan.skipped.push(r); continue; }
        const n = uniqueName(base, names);
        taken.add(fold(n));
        await walk(r, path.join(local, n), e.attrs, depth + 1);
      }
    } else if (isReg(attrs.mode)) {
      if (plan.files.length >= MAX_FILES) throw new Error(`More than ${MAX_FILES} files in one download`);
      plan.files.push({ remote, local, size: attrs.size || 0, mtime: attrs.mtime || 0 });
      plan.bytes += attrs.size || 0;
    } else plan.skipped.push(remote);
  };
  for (const r of roots) await walk(r.remote, r.local, r.attrs, 0);
  return plan;
}

class RemoteFs {
  constructor(machine) {
    this.machine = machine;
    this.chan = null;     // { conn, sftp } shared by browsing
    this.jobs = new Map(); // jobId -> { cancel() }
  }

  openSftp() {
    const conn = this.machine.conn;
    if (!conn) return Promise.reject(new Error('Not connected'));
    return new Promise((resolve, reject) => conn.sftp((e, s) => (e ? reject(e) : resolve(s))));
  }

  // The browsing channel, reopened after a reconnect or when the server closed it.
  async sftp() {
    await this.machine.connect();
    const conn = this.machine.conn;
    if (this.chan && this.chan.conn === conn && !this.chan.closed) return this.chan.sftp;
    const sftp = await this.openSftp();
    const chan = { conn, sftp, closed: false };
    const gone = () => { chan.closed = true; };
    sftp.on('close', gone); sftp.on('error', gone);
    this.chan = chan;
    return sftp;
  }

  async resolve(dir) { await this.machine.connect(); return expandRemote(dir, await this.machine.home()); }

  // One folder: { path, home, entries: [{ name, dir, link, size, mtime }], truncated }. Symlinks are followed to tell
  // folders from files (a broken one shows as a file).
  async list(dir) {
    const abs = await this.resolve(dir);
    const sftp = await this.sftp();
    const raw = await p((cb) => sftp.readdir(abs, cb));
    const truncated = raw.length > MAX_ENTRIES;
    const entries = raw.slice(0, MAX_ENTRIES).filter((e) => e.filename !== '.' && e.filename !== '..').map((e) => {
      const k = kindOf(e.attrs.mode || 0);
      return { name: e.filename, dir: k === 'dir', link: k === 'link', size: e.attrs.size || 0, mtime: (e.attrs.mtime || 0) * 1000 };
    });
    const links = entries.filter((e) => e.link);
    for (let i = 0; i < links.length; i += STAT_BATCH) {
      await Promise.all(links.slice(i, i + STAT_BATCH).map(async (e) => {
        try { const st = await p((cb) => sftp.stat(posixJoin(abs, e.name), cb)); e.dir = kindOf(st.mode) === 'dir'; e.size = st.size || 0; } catch { /* broken link */ }
      }));
    }
    return { path: abs, home: await this.machine.home(), entries: entries.sort(byName), truncated };
  }

  async mkdir(dir, name) {
    if (!validName(name)) throw new Error('Not a valid folder name');
    const abs = posixJoin(await this.resolve(dir), name);
    const sftp = await this.sftp();
    await p((cb) => sftp.mkdir(abs, cb));
    return { path: abs };
  }

  // Upload local files/folders into remoteDir.
  // conflict: 'ask' (default: upload nothing, return { conflicts } when a name is taken), 'replace' (files are
  // overwritten, folders merged), 'rename' (keep both: "name (1)"), 'skip' (leave the existing ones alone).
  // onProgress({ done, total, bytes, totalBytes, file }) is called as data goes out. cancel via cancel(jobId).
  async upload(jobId, localPaths, remoteDir, { conflict = 'ask', onProgress = () => {} } = {}) {
    if (!Array.isArray(localPaths) || !localPaths.length) throw new Error('Nothing to upload');
    for (const l of localPaths) {
      if (!path.isAbsolute(l)) throw new Error('Bad local path');
      if (!fs.existsSync(l)) throw new Error(`${path.basename(l)} no longer exists`);
    }
    const dir = await this.resolve(remoteDir);
    const sftp = await this.sftp();
    const st = await p((cb) => sftp.stat(dir, cb)).catch(() => null);
    if (!st || kindOf(st.mode) !== 'dir') throw new Error(`${dir} is not a folder on the machine`);
    const taken = new Set((await p((cb) => sftp.readdir(dir, cb))).map((e) => e.filename));

    const roots = [], conflicts = [], skippedRoots = [], renamed = {};
    for (const l of localPaths) {
      const name = path.basename(l);
      if (!taken.has(name)) { roots.push({ local: l, name }); taken.add(name); continue; }
      if (conflict === 'ask') conflicts.push(name);
      else if (conflict === 'skip') skippedRoots.push(name);
      else if (conflict === 'rename') { const n = uniqueName(name, taken); taken.add(n); renamed[name] = n; roots.push({ local: l, name: n }); }
      else roots.push({ local: l, name });
    }
    if (conflicts.length) return { conflicts, path: dir };

    const plan = planUpload(roots, dir);
    const total = plan.files.length;
    let done = 0, sent = 0, cancelled = false, last = 0;
    const tick = (file, force) => {
      const t = Date.now();
      if (!force && t - last < 150) return;
      last = t;
      onProgress({ done, total, bytes: sent, totalBytes: plan.bytes, file });
    };

    // Its own channel: closing it is how a cancel stops a file mid-transfer.
    const up = await this.openSftp();
    // fastPut never calls back once its channel is closed under it: every step races this instead.
    let stop;
    const stopped = new Promise((_r, reject) => { stop = reject; });
    stopped.catch(() => {});
    const job = { cancel: () => { if (cancelled) return; cancelled = true; stop(new Error('cancelled')); up.end(); } };
    const step = (fn) => Promise.race([p(fn), stopped]);
    this.jobs.set(jobId, job);
    let current = null;
    try {
      tick('', true);
      for (const d of plan.dirs) {
        if (cancelled) break;
        try { await step((cb) => up.mkdir(d, cb)); } catch (e) {
          if (cancelled) break;
          const s2 = await step((cb) => up.stat(d, cb)).catch(() => null);
          if (!s2 || kindOf(s2.mode) !== 'dir') throw new Error(`Couldn't create ${d}: ${e.message}`);
        }
      }
      for (const f of plan.files) {
        if (cancelled) break;
        current = f.remote;
        const base = sent;
        await step((cb) => up.fastPut(f.local, f.remote, { step: (x) => { sent = base + x; tick(f.remote); } }, cb));
        sent = base + f.size;
        await step((cb) => up.utimes(f.remote, f.mtime, f.mtime, cb)).catch(() => {}); // keep the file's own date
        current = null;
        done++;
        tick(f.remote);
      }
    } catch (e) {
      if (!cancelled) throw e;
    } finally {
      this.jobs.delete(jobId);
      up.end();
    }
    if (cancelled) {
      if (current) { const s3 = await this.sftp().catch(() => null); if (s3) await p((cb) => s3.unlink(current, cb)).catch(() => {}); } // no half files
      return { cancelled: true, files: done, total, path: dir };
    }
    tick('', true);
    return { files: done, dirs: plan.dirs.length, bytes: plan.bytes, skipped: plan.skipped.length + skippedRoots.length, renamed, path: dir };
  }

  // Download files/folders from the machine into localDir (an existing folder here). Same `conflict` choices and
  // progress as upload. Each file is written as "<name>.nexus-part" and renamed when complete, so a cancelled or
  // failed transfer never leaves something that looks whole (and never half-replaces an existing file).
  // maxBytes / filesOnly: limits for the drag-out copy.
  async download(jobId, remotePaths, localDir, { conflict = 'ask', onProgress = () => {}, platform = process.platform, maxBytes = Infinity, filesOnly = false } = {}) {
    if (!Array.isArray(remotePaths) || !remotePaths.length) throw new Error('Nothing to download');
    if (!path.isAbsolute(localDir) || !fs.existsSync(localDir) || !fs.statSync(localDir).isDirectory()) throw new Error('The destination is not a folder');
    await this.machine.connect();
    const home = await this.machine.home();
    const sftp = await this.sftp();
    const fold = foldFor(platform);
    const here = new Set(fs.readdirSync(localDir).map(fold));
    const taken = { has: (n) => here.has(fold(n)) };

    const roots = [], conflicts = [], skippedRoots = [], renamed = {};
    for (const rp of [...new Set(remotePaths.map((x) => expandRemote(x, home)))]) {
      const attrs = await p((cb) => sftp.stat(rp, cb)).catch(() => null); // follows a link to what it points at
      if (!attrs) throw new Error(`${rp} is not there any more`);
      if (filesOnly && !isReg(attrs.mode)) throw new Error('Only single files can be dragged out; use Download for folders');
      const name = localName(path.posix.basename(rp), platform) || 'root';
      const add = (n) => { here.add(fold(n)); roots.push({ remote: rp, local: path.join(localDir, n), attrs }); };
      if (!taken.has(name)) { add(name); continue; }
      if (conflict === 'ask') conflicts.push(name);
      else if (conflict === 'skip') skippedRoots.push(name);
      else if (conflict === 'rename') { const n = uniqueName(name, taken); renamed[name] = n; add(n); }
      else add(name);
    }
    if (conflicts.length) return { conflicts, path: localDir };

    const plan = await planDownload(sftp, roots, platform);
    if (plan.bytes > maxBytes) throw new Error('Too big to drag out; use Download instead');
    const total = plan.files.length;
    let done = 0, got = 0, cancelled = false, last = 0;
    const tick = (file, force) => {
      const t = Date.now();
      if (!force && t - last < 150) return;
      last = t;
      onProgress({ done, total, bytes: got, totalBytes: plan.bytes, file });
    };
    const down = await this.openSftp();
    let stop;
    const stopped = new Promise((_r, reject) => { stop = reject; });
    stopped.catch(() => {});
    const job = { cancel: () => { if (cancelled) return; cancelled = true; stop(new Error('cancelled')); down.end(); } };
    const step = (fn) => Promise.race([p(fn), stopped]);
    this.jobs.set(jobId, job);
    let part = null;
    try {
      tick('', true);
      for (const d of plan.dirs) {
        if (fs.existsSync(d) && !fs.statSync(d).isDirectory()) fs.rmSync(d); // replacing a file with a folder
        fs.mkdirSync(d, { recursive: true });
      }
      for (const f of plan.files) {
        if (cancelled) break;
        part = `${f.local}.nexus-part`;
        const base = got;
        await step((cb) => down.fastGet(f.remote, part, { step: (x) => { got = base + x; tick(f.remote); } }, cb));
        got = base + f.size;
        if (f.mtime) { try { fs.utimesSync(part, f.mtime, f.mtime); } catch { /* keep going */ } }
        if (fs.existsSync(f.local) && fs.statSync(f.local).isDirectory()) fs.rmSync(f.local, { recursive: true });
        fs.renameSync(part, f.local);
        part = null;
        done++;
        tick(f.remote);
      }
    } catch (e) {
      if (!cancelled) throw e;
    } finally {
      this.jobs.delete(jobId);
      down.end();
      if (part) { try { fs.rmSync(part, { force: true }); } catch { /* still open: it is named as a partial */ } }
    }
    const first = roots.length ? roots[0].local : null;
    if (cancelled) return { cancelled: true, files: done, total, path: localDir };
    tick('', true);
    return { files: done, dirs: plan.dirs.length, bytes: plan.bytes, skipped: plan.skipped.length + skippedRoots.length, renamed, path: localDir, first };
  }

  cancel(jobId) { const j = this.jobs.get(jobId); if (j) j.cancel(); return !!j; }
}

module.exports = { RemoteFs, planUpload, planDownload, localName, uniqueName, expandRemote, posixJoin, posixParent, validName, MAX_FILES };
