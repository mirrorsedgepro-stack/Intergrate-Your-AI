// Phone alerts: tell an ntfy topic (https://ntfy.sh/<topic> or your own server) that an agent finished or needs
// you while Nexus isn't in front. Best effort: an alert that can't be sent never interrupts anything.
const https = require('https');
const http = require('http');

// The address is the secret (anyone who knows the topic can read and post to it), so it is only ever a plain
// http(s) URL with nothing a header or a shell could misread.
function validUrl(url) {
  url = String(url || '').trim();
  if (!/^https?:\/\//.test(url) || /[\s\x00-\x1f\x7f]/.test(url)) return null;
  try { return new URL(url); } catch { return null; }
}
// Header values are ASCII: anything else in a session's name becomes "?".
const asciiTitle = (title) => Array.from(String(title || '')).map((c) => (c >= ' ' && c <= '~' ? c : '?')).slice(0, 120).join('');

function send(url, title, body, request) {
  return new Promise((resolve, reject) => {
    const u = validUrl(url);
    if (!u) return reject(new Error('The address should look like https://ntfy.sh/your-topic'));
    const data = Buffer.from(String(body || '').slice(0, 600), 'utf8');
    const req = (request || (u.protocol === 'https:' ? https : http).request)(u, {
      method: 'POST', timeout: 15000, agent: false,
      headers: { Title: asciiTitle(title), Tags: 'robot', 'User-Agent': 'Nexus', 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': data.length },
    }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error(`The server answered ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('No answer from the server')));
    req.on('error', reject);
    req.end(data);
  });
}

module.exports = { send, validUrl, asciiTitle };
