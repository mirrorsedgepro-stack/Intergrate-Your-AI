// Pure helpers shared by the renderer (window.NexusUtil) and the unit tests (require).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NexusUtil = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  // Palette matching. Each space-separated word must appear in order as a subsequence of the text, but the words
  // themselves may come in any order: "spark 1 shell" finds "Shell in folder… on Spark 1". Returns null for no match,
  // else { score, hits } where hits are the matched character positions (for highlighting).
  function fuzzy(q, text) {
    const t = String(text).toLowerCase();
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    const hits = new Set();
    let score = 0;
    for (const w of words) {
      const m = bestWord(w, t);
      if (!m) return null;
      score += m.score;
      m.hits.forEach((h) => hits.add(h));
    }
    return { score: score - t.length * 0.02, hits };
  }

  // Best placement of one word: try each occurrence of its first letter and keep the highest-scoring subsequence.
  function bestWord(w, t) {
    let best = null;
    for (let start = t.indexOf(w[0]); start >= 0; start = t.indexOf(w[0], start + 1)) {
      let ti = start, score = 0, last = -2;
      const hits = [];
      let ok = true;
      for (const ch of w) {
        const j = t.indexOf(ch, ti);
        if (j < 0) { ok = false; break; }
        score += j === last + 1 ? 6 : 1;
        if (j === 0 || ' -·@(/'.includes(t[j - 1])) score += 4;
        hits.push(j);
        last = j;
        ti = j + 1;
      }
      if (!ok) break; // later starts can't match either
      if (!best || score > best.score) best = { score, hits };
    }
    return best;
  }

  // Does a chat message @mention this person? Matches @first-name (case-insensitive), whole word only.
  function mentions(text, name) {
    const first = String(name || '').trim().split(/\s+/)[0].toLowerCase();
    if (!first) return false;
    const re = new RegExp(`(^|[^\\w@])@${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i');
    return re.test(String(text || ''));
  }

  // Windows shells under ConPTY title themselves with their executable's path ("C:\...\pwsh.exe"): not a useful title.
  function isExeTitle(title) {
    return /^(administrator:\s*)?([a-z]:\\|\\\\).*\.exe$/i.test(title) || /^[\w.-]+\.exe$/i.test(title);
  }

  // Parse "/claim <host> <duration> [note]" where duration is like 2h, 45m, 1h30m, or a clock time 15:00.
  function parseClaim(text, now = Date.now()) {
    const m = /^\/claim\s+(\S+)\s+(\S+)\s*(.*)$/s.exec(String(text || ''));
    if (!m) return null;
    const [, host, dur, note] = m;
    let until = null;
    let d;
    if ((d = /^(\d{1,2}):(\d{2})$/.exec(dur))) {
      const t = new Date(now); t.setHours(Number(d[1]), Number(d[2]), 0, 0);
      if (t.getTime() <= now) t.setDate(t.getDate() + 1);
      until = t.getTime();
    } else if ((d = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(dur)) && (d[1] || d[2])) {
      until = now + (Number(d[1] || 0) * 60 + Number(d[2] || 0)) * 60000;
    }
    if (!until) return null;
    return { host: host.slice(0, 64), until, note: note.trim().slice(0, 120) };
  }

  // Who currently claims `host` (presence entries other than `client`, claims not yet expired).
  function claimsOn(presence, host, client = null, now = Date.now()) {
    const out = [];
    for (const p of presence || []) {
      if (!p || (client && p.client === client)) continue;
      for (const c of p.claims || []) if (c.host === host && c.until > now) out.push({ person: p.name, ...c });
    }
    return out;
  }

  // ---- fleet view: how a session looks from the outside ----
  // Does a notification's text say the agent is asking for something (rather than done)?
  function asks(why) {
    const l = String(why || '').toLowerCase();
    return ['permission', 'needs your', 'waiting for', 'approve', 'confirm'].some((k) => l.includes(k));
  }
  // One of: needs-you, finished, working, idle, starting, reconnecting, exited.
  function lookOf(s) {
    if (s.status === 'starting') return 'starting';
    if (s.status === 'disconnected') return 'reconnecting';
    if (s.status === 'exited') return 'exited';
    if (s.activity === 'busy') return 'working';
    if (s.activity !== 'done') return 'idle';
    return (s.agent && s.agent.event === 'Notification') || asks(s.why) ? 'needs-you' : 'finished';
  }
  // A session that isn't open in Nexus, judged by its last hook report and when tmux last saw output from it
  // (both in ms). Output well after the report means it has been set to work again since.
  function detachedLook(st, activityMs, now = Date.now()) {
    if (st && activityMs <= st.ts + 8000) return st.event === 'Notification' ? { look: 'needs-you', text: st.message || '' } : { look: 'finished', text: st.summary || '' };
    return { look: now - activityMs < 90000 ? 'working' : 'idle', text: '' };
  }
  const LOOK_LABEL = { 'needs-you': 'needs you', finished: 'finished', working: 'working', idle: 'idle', starting: 'starting', reconnecting: 'reconnecting', exited: 'exited' };
  // What the agent said when it stopped: its question, else its last reply, else the notification text.
  function whyOf(s) {
    if (s.agent && s.agent.event === 'Notification' && s.agent.message) return s.agent.message;
    if (s.agent && s.agent.summary) return s.agent.summary;
    return s.why || '';
  }

  // The name a screen reader says for a control that only shows an icon, from its tooltip: the first sentence,
  // without the shortcut in brackets. "Team chat (Ctrl+Shift+M)" -> "Team chat".
  function accessibleName(title) {
    let t = String(title || '').replace(/\s*\((?:Ctrl|Cmd|Alt|Shift|Esc|Enter|F\d|⌘|⌥)[^)]*\)/g, '').trim();
    const cut = t.search(/[:.](\s|$)/);
    if (cut > 2) t = t.slice(0, cut);
    return t.replace(/[\s….]+$/, '').trim();
  }

  // Roles and names for what the app draws after load (menus, tabs, palette rows, icon buttons). `root` is an element
  // that was just added; only attributes that are missing are set, so markup that names itself wins.
  const A11Y_ROLES = [['.ci', 'menuitem'], ['.p-item', 'option'], ['#tabs .tab', 'tab'], ['.toast', 'status'], ['.overlay', 'dialog']];
  function annotate(root) {
    if (!root || !root.querySelectorAll) return;
    const all = (sel) => [...(root.matches && root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
    for (const svg of all('svg')) if (!svg.hasAttribute('aria-hidden') && !svg.hasAttribute('aria-label')) { svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false'); }
    for (const [sel, role] of A11Y_ROLES) for (const el of all(sel)) if (!el.hasAttribute('role')) el.setAttribute('role', role);
    for (const el of all('.overlay')) if (!el.hasAttribute('aria-modal')) el.setAttribute('aria-modal', 'true');
    for (const el of all('.p-item, #tabs .tab')) el.setAttribute('aria-selected', el.classList.contains('sel') || el.classList.contains('active') ? 'true' : 'false');
    for (const el of all('button, [role="button"], input, select, textarea')) {
      if (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')) continue;
      const tag = el.tagName;
      if ((tag === 'BUTTON' || el.getAttribute('role') === 'button') && (el.textContent || '').trim()) continue; // its text is its name
      if (tag !== 'BUTTON' && el.closest && el.closest('label')) continue;                                       // named by its label
      // Settings rows are <div class="field"><label>Port</label><input></div>: the label beside a field names it.
      const beside = el.parentElement && [...el.parentElement.children].find((c) => c.tagName === 'LABEL' && c !== el);
      const name = (beside && beside.textContent.trim()) || accessibleName(el.getAttribute('title')) || accessibleName(el.getAttribute('placeholder')) || (el.dataset && accessibleName(el.dataset.tip));
      if (name) el.setAttribute('aria-label', name);
    }
  }

  return { fuzzy, mentions, isExeTitle, parseClaim, claimsOn, asks, lookOf, detachedLook, LOOK_LABEL, whyOf, accessibleName, annotate };
});
