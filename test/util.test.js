const test = require('node:test');
const assert = require('node:assert');
const { fuzzy, mentions, isExeTitle } = require('../renderer/util');

test('palette fuzzy: words match in any order, letters within a word in order', () => {
  const item = 'Shell in folder… on Spark 1';
  assert.ok(fuzzy('in folder shell spark 1', item), 'Ctrl+Shift+N prefix followed by more words');
  assert.ok(fuzzy('spark 1 shell', item));
  assert.ok(fuzzy('shl', item));
  assert.strictEqual(fuzzy('lhs', 'Shell'), null, 'letters out of order within a word');
  assert.strictEqual(fuzzy('claude', item), null);
  assert.ok(fuzzy('', item), 'empty query matches everything');
});

test('palette fuzzy: tighter and word-start matches rank higher', () => {
  const a = fuzzy('spark', 'New Shell on Spark 2');
  const b = fuzzy('spark', 'Settings: please park sessions');
  assert.ok(a.score > b.score);
  // Highlights point at the best occurrence ("Spark", not the scattered s…p…a…r…k).
  const text = 'settings spark';
  const hits = [...fuzzy('spark', text).hits].sort((x, y) => x - y);
  assert.deepStrictEqual(hits, [9, 10, 11, 12, 13]);
});

test('@mentions: first name, case-insensitive, whole word', () => {
  assert.ok(mentions('@jed can you look?', 'Jed Smith'));
  assert.ok(mentions('thanks @JED', 'Jed'));
  assert.ok(mentions('(@jed) done', 'jed'));
  assert.ok(!mentions('@jedi council', 'Jed'));
  assert.ok(!mentions('email jed@example.com', 'Jed'));
  assert.ok(!mentions('no mention here', 'Jed'));
  assert.ok(!mentions('@a.b', ''), 'no name, never mentioned');
  assert.ok(mentions('hi @a.b', 'a.b'), 'regex characters in names are literal');
  assert.ok(!mentions('hi @axb', 'a.b'));
});

test('Windows shell exe-path titles are recognised', () => {
  assert.ok(isExeTitle('C:\\Program Files\\PowerShell\\7\\pwsh.exe'));
  assert.ok(isExeTitle('Administrator: C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
  assert.ok(isExeTitle('cmd.exe'));
  assert.ok(!isExeTitle('jcee@spark1: ~/ARES-J'));
  assert.ok(!isExeTitle('Claude Code'));
});

test('fleet: how a session looks, and sessions that are not open judged by their last report', () => {
  const { asks, lookOf, detachedLook, whyOf } = require('../renderer/util');
  assert.ok(asks('Claude needs your permission to use Bash') && asks('Claude is waiting for your input') && !asks('Finished: all tests pass') && !asks(null));
  const s = (o) => ({ status: 'running', activity: 'idle', ...o });
  assert.strictEqual(lookOf(s({ status: 'starting', activity: 'busy' })), 'starting');
  assert.strictEqual(lookOf(s({ status: 'disconnected' })), 'reconnecting');
  assert.strictEqual(lookOf(s({ status: 'exited', activity: 'done' })), 'exited');
  assert.strictEqual(lookOf(s({ activity: 'busy' })), 'working');
  assert.strictEqual(lookOf(s({})), 'idle');
  assert.strictEqual(lookOf(s({ activity: 'done' })), 'finished');
  assert.strictEqual(lookOf(s({ activity: 'done', agent: { event: 'Notification' } })), 'needs-you');
  assert.strictEqual(lookOf(s({ activity: 'done', why: 'Please confirm the deploy' })), 'needs-you');
  assert.strictEqual(lookOf(s({ activity: 'done', agent: { event: 'Stop' }, why: 'Finished: ok' })), 'finished');
  assert.strictEqual(whyOf({ agent: { event: 'Notification', message: 'May I?', summary: 'x' } }), 'May I?');
  assert.strictEqual(whyOf({ agent: { event: 'Stop', summary: 'All done' }, why: 'bell' }), 'All done');
  assert.strictEqual(whyOf({ why: 'bell' }), 'bell');
  assert.strictEqual(whyOf({}), '');

  const st = (event, ts) => ({ ts, event, message: 'Claude needs your permission to use Bash', summary: 'All tests pass.' });
  const now = 1000000;
  assert.deepStrictEqual(detachedLook(st('Notification', 900000), 901000, now), { look: 'needs-you', text: 'Claude needs your permission to use Bash' });
  assert.strictEqual(detachedLook(st('Stop', 900000), 899000, now).look, 'finished');
  // Output long after the report: it was answered and is working again (or idle since).
  assert.strictEqual(detachedLook(st('Notification', 500000), 990000, now).look, 'working');
  assert.strictEqual(detachedLook(st('Stop', 100000), 300000, now).look, 'idle');
  assert.deepStrictEqual(detachedLook(null, 999000, now), { look: 'working', text: '' });
});

test('accessibleName: a tooltip becomes a short name without the shortcut', () => {
  const { accessibleName } = require('../renderer/util');
  assert.strictEqual(accessibleName('Team chat (Ctrl+Shift+M)'), 'Team chat');
  assert.strictEqual(accessibleName('Fleet: every agent (Ctrl+Shift+A)'), 'Fleet');
  assert.strictEqual(accessibleName('Close (Esc)'), 'Close');
  assert.strictEqual(accessibleName('Upload files or a folder…'), 'Upload files or a folder');
  assert.strictEqual(accessibleName('Top folder. Type a path and press Enter'), 'Top folder');
  assert.strictEqual(accessibleName('~/path · Enter to open'), '~/path · Enter to open');
  assert.strictEqual(accessibleName(''), '');
});
