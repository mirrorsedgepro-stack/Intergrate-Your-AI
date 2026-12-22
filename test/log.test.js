const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('../lib/log');

test('log: lines are dated, one line each, with the home folder shown as ~', () => {
  const l = log.line('warn', ['update:', new Error('net::ERR_FAILED')], new Date('2026-12-23T00:00:00Z'));
  assert.match(l, /^2026-12-23T00:00:00\.000Z WARN {2}update: Error: net::ERR_FAILED/);
  assert.strictEqual(l.trimEnd().includes('\n'), false);
  assert.strictEqual(log.clean('/home/jay/.ssh/id\x07 failed', '/home/jay'), '~/.ssh/id  failed');
  assert.strictEqual(log.clean('x'.repeat(5000)).length, 2000);
  assert.strictEqual(log.text({ a: 1 }), '{"a":1}');
});

test('log: writes to the file and starts a new one when it is full', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-log-'));
  const f = log.init(dir);
  log.info('first');
  log.error('second', new Error('boom'));
  const text = fs.readFileSync(f, 'utf8');
  assert.match(text, /INFO {2}first\n.*ERROR second Error: boom/s);
  fs.writeFileSync(f, 'x'.repeat(log.MAX_BYTES + 1));
  log.info('after rotation');
  assert.match(fs.readFileSync(f, 'utf8'), /^\S+ INFO {2}after rotation\n$/);
  assert.strictEqual(fs.statSync(`${f}.1`).size, log.MAX_BYTES + 1);
});
