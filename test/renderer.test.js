// The real window, end to end: start Nexus (unpackaged) with an empty profile, and drive its page over the Chrome
// DevTools protocol. Catches what unit tests can't: a script error on load, a button that stopped opening its
// panel, controls a screen reader can't name. Needs a display: skipped on Linux without one (use xvfb-run).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
let electron = null;
try { electron = require('electron'); } catch { /* not installed */ }
const skip = typeof electron !== 'string' || !fs.existsSync(electron) ? 'Electron is not installed'
  : process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'no display (run under xvfb-run)'
    : typeof WebSocket !== 'function' ? 'needs Node 22' : false;

function launch(home) {
  const args = [ROOT, '--remote-debugging-port=0', `--user-data-dir=${path.join(home, 'profile')}`, '--disable-gpu'];
  if (process.platform === 'linux' && process.getuid && process.getuid() === 0) args.push('--no-sandbox');
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), XDG_CONFIG_HOME: path.join(home, 'xdg') };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const port = new Promise((resolve, reject) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d; const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(err); if (m) resolve(Number(m[1])); });
    child.on('exit', (code) => reject(new Error(`Nexus exited (${code}) before it was ready:\n${err.slice(-1500)}`)));
  });
  return { child, port };
}

async function attach(port) {
  let target = null;
  for (let i = 0; i < 150 && !target; i++) {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => []);
    target = list.find((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url));
    if (!target) await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(target, 'the Nexus window opened');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('could not attach to the window')); });
  let id = 0;
  const waiting = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  };
  const cmd = (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => {
    const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (expression, what) => {
    for (let i = 0; i < 100; i++) { if (await js(expression)) return; await new Promise((r) => setTimeout(r, 100)); }
    assert.fail(`timed out waiting for: ${what}`);
  };
  // Windows/Linux shortcuts use Ctrl (modifier 2), macOS uses Cmd (4); Shift is 8.
  const mod = process.platform === 'darwin' ? 4 : 2;
  const key = async (k, code, vk, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) await cmd('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, modifiers });
  };
  await cmd('Runtime.enable');
  return { ws, js, until, key, mod, errors };
}

test('window: loads without errors, panels open and close, every control has a name', { skip, timeout: 90000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ui-'));
  const { child, port } = launch(home);
  try {
    const page = await attach(await port);
    const { js, until, key, mod } = page;
    await until('document.querySelectorAll("#machines > *").length > 0', 'the machine cards');
    assert.strictEqual(await js('document.title'), 'Nexus');
    assert.strictEqual(await js('typeof window.require'), 'undefined', 'the page has no Node access');

    // Command palette: Ctrl+Shift+P opens it with rows to pick from, Escape closes it.
    await key('P', 'KeyP', 80, mod | 8);
    await until('!document.querySelector("#palette").hidden', 'the palette to open');
    assert.ok(await js('document.querySelectorAll("#palette-list .p-item").length') > 3);
    assert.strictEqual(await js('document.querySelectorAll("#palette-list .p-item[aria-selected=true]").length'), 1);
    assert.strictEqual(await js('document.querySelector("#palette-list .p-item").getAttribute("role")'), 'option');
    await key('Escape', 'Escape', 27);
    await until('document.querySelector("#palette").hidden', 'the palette to close');

    // Settings: opens from its button, lists the machines, closes on Escape.
    await js('document.querySelector("#btn-settings").click()');
    await until('!document.querySelector("#settings").hidden && document.querySelector("#settings-body").children.length > 0', 'Settings to open');
    assert.ok(await js('!!document.querySelector("#settings-open-log")'));
    const unnamed = await js(`[...document.querySelectorAll('button, input, select, textarea, [role=button]')]
      .filter((el) => el.offsetParent !== null && el.type !== 'hidden')
      .filter((el) => !(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (el.tagName === 'BUTTON' && el.textContent.trim()) || el.closest('label') || (el.id && document.querySelector('label[for="' + el.id + '"]'))))
      .map((el) => el.outerHTML.slice(0, 160))`);
    assert.deepStrictEqual(unnamed, [], 'controls without an accessible name');
    await key('Escape', 'Escape', 27);
    await until('document.querySelector("#settings").hidden', 'Settings to close');

    // Fleet and the Files panel open from the title bar.
    await js('document.querySelector("#btn-fleet").click()');
    await until('!document.querySelector("#fleet").hidden', 'Fleet to open');
    await key('Escape', 'Escape', 27);
    await until('document.querySelector("#fleet").hidden', 'Fleet to close');

    assert.strictEqual(await js('document.querySelector("#btn-team").getAttribute("aria-label")'), 'Team chat');
    assert.strictEqual(await js('[...document.querySelectorAll("svg")].every((s) => s.getAttribute("aria-hidden") === "true")'), true);
    assert.deepStrictEqual(await js('[...document.querySelectorAll(".overlay")].filter((o) => o.getAttribute("role") !== "dialog").map((o) => o.id)'), []);

    // The first run wrote its settings, and the log exists.
    assert.deepStrictEqual(page.errors, [], 'errors in the window');
    const files = fs.readdirSync(home, { recursive: true }).map(String);
    assert.ok(files.some((f) => /config\.json$/.test(f)), 'config.json was written');
    assert.ok(files.some((f) => /logs[\\/]nexus\.log$/.test(f)), 'the log was started');
    page.ws.close();
  } finally {
    child.kill();
    await new Promise((r) => { child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
