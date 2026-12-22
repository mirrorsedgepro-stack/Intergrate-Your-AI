// Persistent settings: machines, presets, appearance. Stored as config.json in the app data folder (%APPDATA%\Nexus,~/Library/Application Support/Nexus, ~/.config/Nexus).
const fs = require('fs');
const path = require('path');
const { platformOs } = require('./platform');
// Electron is required lazily so the pure helpers (merge, migrate) can be unit-tested in plain Node.

const DEFAULTS = {
  version: 1,
  appearance: {
    fontSize: 14,
    fontFamily: '"JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace',
    lineHeight: 1.15,
    copyOnSelect: false,
    notifyWhenDone: true,
    restoreSession: true,
    recordSessions: false,
  },
  offline: false,
  mcp: { enabled: false },
  presets: [
    { id: 'claude', name: 'Claude', color: '#E08A62', cmd: { windows: 'claude', linux: 'claude' } },
    { id: 'antigravity', name: 'Antigravity', color: '#7BA7FF', cmd: { windows: 'agy', linux: 'agy' } },
    { id: 'openclaw', name: 'OpenClaw', color: '#FF5C5C', cmd: { windows: 'openclaw tui', linux: 'openclaw tui' } },
    { id: 'shell',  name: 'Shell',  color: '#73DACA', cmd: { windows: '', linux: '' } },
    { id: 'gitbash', name: 'Git Bash', color: '#E0AF68', only: 'windows', cmd: { windows: '__gitbash__' } },
  ],
  machines: [
    { id: 'local', name: platformOs() === 'mac' ? 'This Mac' : 'This PC', type: 'local', os: platformOs(), color: '#7AA2F7' },
    { id: 'linux', name: 'Linux box', type: 'ssh', os: 'linux', host: '', port: 22, user: '', keyPath: '', color: '#BB9AF7' },
  ],
  knownHosts: {},
  workspaces: [],
  recentDirs: {},
  lastSession: null,
};

function file() {
  return path.join(require('electron').app.getPath('userData'), 'config.json');
}

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = merge(base[k], over[k]);
  return out;
}

let cache = null;

// Built-in presets added after the first release. Each is added to existing configs once (recorded in
// presetsAdded), so deleting one in the config file sticks.
const ADDED_PRESETS = ['openclaw'];

// Bring an older config up to date in place. Returns true if anything changed.
function migrate(cfg) {
  let changed = false;
  // Gemini CLI became the Antigravity CLI (`agy`): swap the old default preset in place.
  const i = cfg.presets.findIndex((p) => p.id === 'gemini' && (p.cmd || {}).linux === 'gemini');
  if (i >= 0 && !cfg.presets.some((p) => p.id === 'antigravity')) {
    cfg.presets[i] = { ...DEFAULTS.presets.find((p) => p.id === 'antigravity') };
    changed = true;
  }
  const added = Array.isArray(cfg.presetsAdded) ? cfg.presetsAdded : [];
  for (const id of ADDED_PRESETS) {
    if (added.includes(id)) continue;
    added.push(id);
    changed = true;
    if (cfg.presets.some((p) => p.id === id)) continue;
    // Agents go before the shells, after the last built-in agent the user still has.
    const at = cfg.presets.findIndex((p) => p.id === 'shell');
    cfg.presets.splice(at < 0 ? cfg.presets.length : at, 0, { ...DEFAULTS.presets.find((p) => p.id === id) });
  }
  cfg.presetsAdded = added;
  return changed;
}

// config.json is written to a temporary file and renamed over the old one, so a crash or power cut mid-write can't
// leave half a file. The previous good copy is kept as config.json.bak.
function writeTo(f, cfg) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(cfg, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (parse(f)) fs.copyFileSync(f, `${f}.bak`); } catch { /* no backup this time */ }
  replace(tmp, f);
}

// Rename over the old file. On Windows that can fail for a moment while a virus scanner or backup tool holds the
// file open: try again briefly, and as a last resort copy over it (still from a complete temporary file).
function replace(tmp, f, rename = fs.renameSync) {
  for (let i = 0; ; i++) {
    try { return rename(tmp, f); } catch (e) {
      if (i >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        if (i < 4) throw e;
        fs.copyFileSync(tmp, f);
        try { fs.unlinkSync(tmp); } catch { /* left behind, overwritten next time */ }
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1));
    }
  }
}

// The settings object in a file, or null if the file is missing or isn't one.
function parse(f) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { return null; }
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

// Read the settings at f. A file that exists but can't be read as settings is never overwritten: it is set aside
// as config.bad-<time>.json and the last good copy (config.json.bak) is used; only without one do the defaults
// apply. Returns { cfg, recovered } where recovered is null, or { kept, from: 'backup' | 'defaults' }.
function readFrom(f) {
  const own = parse(f);
  if (own) return { cfg: merge(DEFAULTS, own), recovered: null };
  if (!fs.existsSync(f)) return { cfg: JSON.parse(JSON.stringify(DEFAULTS)), recovered: null };
  const kept = path.join(path.dirname(f), `config.bad-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  try { fs.copyFileSync(f, kept); } catch { /* still don't lose the backup below */ }
  const bak = parse(`${f}.bak`);
  return bak
    ? { cfg: merge(DEFAULTS, bak), recovered: { kept, from: 'backup' } }
    : { cfg: JSON.parse(JSON.stringify(DEFAULTS)), recovered: { kept, from: 'defaults' } };
}

let recovered = null; // set when this run started from a damaged config.json (main.js tells the user once)

function load() {
  if (cache) return cache;
  const r = readFrom(file());
  cache = r.cfg;
  recovered = r.recovered;
  const first = !fs.existsSync(file());
  if (migrate(cache) || first || recovered) save(cache);
  // The local machine is always this computer, whatever OS the config was written on.
  for (const m of cache.machines) if (m.type === 'local') m.os = platformOs();
  return cache;
}

function save(cfg) {
  cache = cfg;
  writeTo(file(), cfg);
  return cfg;
}

module.exports = { load, save, file, merge, migrate, readFrom, writeTo, replace, wasRecovered: () => recovered, DEFAULTS, ADDED_PRESETS };
