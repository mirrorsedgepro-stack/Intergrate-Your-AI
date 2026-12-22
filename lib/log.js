// A small diagnostics log: <app data>/logs/nexus.log (the previous one kept as nexus.log.1). It records what would
// otherwise vanish: update failures, connection errors, crashes of the main process or the window. No terminal
// output, no keystrokes, no key material: only short messages, with the home folder shown as ~.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_BYTES = 1024 * 1024;
let file = null;

function init(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); file = path.join(dir, 'nexus.log'); } catch { file = null; }
  return file;
}

// One line of text for anything thrown or passed: errors keep the top of their stack.
function text(v) {
  if (v instanceof Error) return (v.stack || `${v.name}: ${v.message}`).split('\n').slice(0, 6).map((l) => l.trim()).join(' | ');
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}
function clean(s, home = os.homedir()) {
  s = String(s);
  if (home && home.length > 1) s = s.split(home).join('~');
  return s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').slice(0, 2000);
}
function line(level, parts, now = new Date()) {
  return `${now.toISOString()} ${level.toUpperCase().padEnd(5)} ${clean(parts.map(text).join(' '))}\n`;
}

function write(level, ...parts) {
  if (!file) return;
  try {
    try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* no log yet */ }
    fs.appendFileSync(file, line(level, parts), { mode: 0o600 });
  } catch { /* logging never gets in the way */ }
}

module.exports = {
  init, line, clean, text, MAX_BYTES,
  path: () => file,
  info: (...a) => write('info', ...a),
  warn: (...a) => write('warn', ...a),
  error: (...a) => write('error', ...a),
};
