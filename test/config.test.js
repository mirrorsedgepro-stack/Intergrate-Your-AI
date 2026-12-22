const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFrom, writeTo, replace, DEFAULTS } = require('../lib/config');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cfg-')), 'config.json');
const mine = () => ({ ...JSON.parse(JSON.stringify(DEFAULTS)), machines: [{ id: 'spark', name: 'Spark', type: 'ssh', host: '10.0.0.5' }] });

test('config: a missing file gives the defaults and nothing is set aside', () => {
  const f = tmp();
  const r = readFrom(f);
  assert.strictEqual(r.recovered, null);
  assert.deepStrictEqual(r.cfg.presets.map((p) => p.id), DEFAULTS.presets.map((p) => p.id));
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), []);
});

test('config: saving goes through a temporary file and keeps the previous good copy', () => {
  const f = tmp();
  writeTo(f, mine());
  assert.ok(!fs.existsSync(`${f}.tmp`), 'no temporary file is left');
  assert.ok(!fs.existsSync(`${f}.bak`), 'nothing to back up on the first save');
  const second = mine(); second.offline = true;
  writeTo(f, second);
  assert.strictEqual(JSON.parse(fs.readFileSync(`${f}.bak`, 'utf8')).offline, false);
  assert.strictEqual(readFrom(f).cfg.offline, true);
  assert.strictEqual(readFrom(f).cfg.machines[0].host, '10.0.0.5');
});

test('config: a damaged file is kept and the last good copy is used', () => {
  const f = tmp();
  writeTo(f, mine());
  writeTo(f, mine());                       // config.json.bak now holds the machines
  fs.writeFileSync(f, '{"machines": [{"id": "spa');   // cut off mid-write
  const r = readFrom(f);
  assert.strictEqual(r.recovered.from, 'backup');
  assert.strictEqual(r.cfg.machines[0].host, '10.0.0.5');
  assert.strictEqual(fs.readFileSync(r.recovered.kept, 'utf8'), '{"machines": [{"id": "spa');
  // Saving the recovered settings must not replace the good backup with the damaged file.
  writeTo(f, r.cfg);
  assert.strictEqual(JSON.parse(fs.readFileSync(`${f}.bak`, 'utf8')).machines[0].host, '10.0.0.5');
});

test('config: a damaged file with no backup falls back to defaults but is still kept', () => {
  const f = tmp();
  fs.writeFileSync(f, 'not json at all');
  const r = readFrom(f);
  assert.strictEqual(r.recovered.from, 'defaults');
  assert.strictEqual(fs.readFileSync(r.recovered.kept, 'utf8'), 'not json at all');
  for (const bad of ['[]', 'null', '42', '']) { fs.writeFileSync(f, bad); assert.ok(readFrom(f).recovered, `"${bad}" is not a settings file`); }
});

test('config: a rename refused while another program holds the file is retried, then copied over', () => {
  const f = tmp();
  fs.writeFileSync(f, 'old'); fs.writeFileSync(`${f}.tmp`, 'new');
  let calls = 0;
  const busy = (n) => (a, b) => { if (++calls <= n) throw Object.assign(new Error('busy'), { code: 'EPERM' }); fs.renameSync(a, b); };
  replace(`${f}.tmp`, f, busy(2));
  assert.strictEqual(calls, 3);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'new');
  fs.writeFileSync(`${f}.tmp`, 'newer'); calls = 0;
  replace(`${f}.tmp`, f, busy(99));
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'newer');
  assert.ok(!fs.existsSync(`${f}.tmp`));
  assert.throws(() => replace(`${f}.missing`, f), { code: 'ENOENT' });
});
