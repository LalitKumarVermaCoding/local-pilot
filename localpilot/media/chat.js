// LocalPilot chat panel (runs inside the VS Code webview).
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const send = (m) => vscode.postMessage(m);
  const turns = new Map();
  let st = {};
  let started = 0, tick = null;
  let screens = [];
  let screen = (vscode.getState() || {}).screen || null;
  let history = [];

  // ---------- tabs
  function showTab(name) {
    $('tabChat').classList.toggle('on', name === 'chat');
    $('tabHistory').classList.toggle('on', name === 'history');
    $('messages').hidden = name !== 'chat';
    $('history').hidden = name !== 'history';
    if (name === 'history') send({ type: 'getHistory' });
  }
  $('tabChat').onclick = () => showTab('chat');
  $('tabHistory').onclick = () => showTab('history');

  // ---------- composer
  const input = $('input');
  function submit() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    send({ type: 'ask', text, useEditor: $('useEditor').checked, batch: $('batch').checked, screen });
    showTab('chat');
  }
  $('btnSend').onclick = submit;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
  $('batch').onchange = () => { input.placeholder = $('batch').checked ? 'One change per line — each is queued separately…' : 'Describe the change…  (Enter to send, Shift+Enter for a new line)'; };
  $('btnCancel').onclick = () => { $('btnCancel').classList.add('busy'); send({ type: 'cancel' }); };

  // ---------- screen picker
  function renderChip() {
    $('screenChip').textContent = screen ? `📱 ${screen.name}` : '📱 Screen: any ▾';
    $('screenChip').title = screen ? `${screen.platform} · ${screen.kind} · ${screen.file}` : 'Pick the screen you are working on';
    $('screenChip').classList.toggle('set', !!screen);
    $('screenClear').hidden = !screen;
    vscode.setState({ ...(vscode.getState() || {}), screen });
  }
  function renderScreens() {
    const q = $('screenFilter').value.trim().toLowerCase();
    const list = $('screenList');
    list.innerHTML = '';
    const hits = screens.filter((s) => !q || [s.name, s.kind, s.platform, s.route || '', s.file, ...(s.aliases || [])].join(' ').toLowerCase().includes(q));
    if (!hits.length) { list.appendChild(el('div', 'muted pad', screens.length ? 'No match.' : 'No screens found yet — is the index built?')); return; }
    let plat = null;
    for (const s of hits.slice(0, 200)) {
      if (s.platform !== plat) { plat = s.platform; list.appendChild(el('div', 'group', plat)); }
      const row = el('div', 'srow');
      const name = el('span', 'sname', s.name);
      const meta = el('span', 'muted', ` ${s.kind}${s.route ? ' · ' + s.route : ''}${s.aliases ? ' · “' + s.aliases.join('”, “') + '”' : ''}`);
      const open = el('button', 'link', 'open');
      open.title = s.file + ':' + s.line;
      open.onclick = (e) => { e.stopPropagation(); send({ type: 'open', file: s.file, line: s.line }); };
      row.append(name, meta, el('span', 'spacer'), open);
      row.title = s.file;
      row.onclick = () => { screen = s; renderChip(); $('screenPanel').hidden = true; input.focus(); };
      list.appendChild(row);
    }
  }
  $('screenChip').onclick = () => {
    const p = $('screenPanel');
    p.hidden = !p.hidden;
    if (!p.hidden) { $('screenList').innerHTML = '<div class="muted pad">Finding screens…</div>'; send({ type: 'getScreens' }); $('screenFilter').focus(); }
  };
  $('screenClear').onclick = () => { screen = null; renderChip(); };
  $('screenFilter').oninput = renderScreens;
  renderChip();

  // ---------- toolbar
  const pressed = (btn, ms = 1500) => { btn.classList.add('busy'); setTimeout(() => btn.classList.remove('busy'), ms); };
  $('btnRun').onclick = () => { pressed($('btnRun')); send({ type: 'run' }); };
  $('btnStop').onclick = () => { pressed($('btnStop')); send({ type: 'stop' }); };
  $('btnFix').onclick = () => { pressed($('btnFix')); send({ type: 'fix' }); };
  $('btnUndo').onclick = () => { pressed($('btnUndo')); send({ type: 'undo' }); };
  $('btnNew').onclick = () => { send({ type: 'newChat' }); $('messages').querySelectorAll('.msg:not(.queued):not(.running)').forEach((m) => m.remove()); $('empty').hidden = $('messages').querySelectorAll('.msg').length > 0; };
  $('btnMore').onclick = (e) => { e.stopPropagation(); $('menu').hidden = !$('menu').hidden; };
  document.addEventListener('click', () => { $('menu').hidden = true; });
  $('menu').querySelectorAll('button').forEach((b) => { b.onclick = () => { $('menu').hidden = true; send({ type: b.dataset.cmd }); }; });
  $('btnRunToggle').onclick = () => { const t = $('runtext'); t.hidden = !t.hidden; $('btnRunToggle').textContent = t.hidden ? 'show' : 'hide'; };
  $('btnPause').onclick = () => { pressed($('btnPause'), 400); send({ type: 'queuePause' }); };
  $('btnClear').onclick = () => send({ type: 'queueClear' });

  function scroll() { const m = $('messages'); m.scrollTop = m.scrollHeight; }
  function fmt(ms) { const s = Math.round((ms || 0) / 1000); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'; }
  function ago(t) { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + 'm ago' : s < 86400 ? Math.floor(s / 3600) + 'h ago' : new Date(t).toLocaleDateString(); }
  function startTimer() { started = Date.now(); clearInterval(tick); tick = setInterval(() => { $('timer').textContent = 'waiting ' + fmt(Date.now() - started); }, 1000); }
  function stopTimer() { clearInterval(tick); $('timer').textContent = ''; }

  // ---------- turns
  function newTurn(m) {
    $('empty').hidden = true;
    const wrap = el('div', 'msg turn queued');
    const u = el('div', 'user', m.query);
    const tags = [m.screen && '📱 ' + m.screen.name, !m.screen && m.activeFile && 'with ' + m.activeFile, m.hasError && '+ last run errors'].filter(Boolean).join(' · ');
    if (tags) u.appendChild(el('span', 'tag', tags));
    const box = el('div', 'bot');
    const phase = el('div', 'phase');
    const qicon = el('span', 'qicon', '⏳');
    const ptxt = el('span', null, `Queued · #${m.position}`);
    const rm = el('button', 'link', 'remove');
    rm.onclick = () => send({ type: 'queueRemove', id: m.id });
    phase.append(qicon, ptxt, el('span', 'spacer'), rm);
    const ctx = el('details', 'ctx'); ctx.hidden = true;
    const streamWrap = el('details', 'ctx'); streamWrap.open = true; streamWrap.hidden = true;
    streamWrap.appendChild(el('summary', null, 'Model output'));
    const stream = el('pre', 'stream'); streamWrap.appendChild(stream);
    box.append(phase, ctx, streamWrap);
    wrap.append(u, box);
    $('messages').appendChild(wrap);
    const t = { wrap, box, phase, qicon, ptxt, rm, ctx, streamWrap, stream, chars: 0 };
    turns.set(m.id, t);
    scroll();
    return t;
  }

  function renderContext(t, m) {
    t.ctx.hidden = false;
    t.ctx.innerHTML = '';
    t.ctx.appendChild(el('summary', null, `Sent ${m.reasons.length} file(s) · ~${m.usedTokens} of ${m.budgetTokens} tokens`));
    for (const r of m.reasons) {
      const row = el('div');
      const a = el('a', null, r.file);
      a.onclick = () => send({ type: 'open', file: r.file, line: r.ranges[0][0] });
      row.append(a, document.createTextNode(` · ${r.ranges.map((x) => x[0] + '–' + x[1]).join(', ')} · ${r.why}`));
      t.ctx.appendChild(row);
    }
  }

  function diffPre(text) {
    const pre = el('pre', 'diff');
    for (const l of text.split('\n')) pre.appendChild(el('span', l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'h' : null, l + '\n'));
    return pre;
  }

  function actionRow(id) {
    const btns = el('div', 'btns');
    const apply = el('button', 'primary', 'Apply');
    const applyRun = el('button', null, 'Apply & Run');
    const reject = el('button', null, 'Reject');
    const all = [apply, applyRun, reject];
    apply.onclick = () => { apply.classList.add('busy'); all.forEach((b) => (b.disabled = true)); send({ type: 'apply', id }); };
    applyRun.onclick = () => { applyRun.classList.add('busy'); all.forEach((b) => (b.disabled = true)); send({ type: 'apply', id, run: true }); };
    reject.onclick = () => { all.forEach((b) => (b.disabled = true)); send({ type: 'reject', id }); };
    btns.append(apply, applyRun, reject);
    return btns;
  }

  function renderResult(t, m) {
    t.phase.remove();
    t.wrap.classList.remove('running');
    t.streamWrap.open = false;
    t.streamWrap.querySelector('summary').textContent = `Model output (${fmt(m.modelMs)})`;
    if (m.prose) t.box.appendChild(el('div', 'prose', m.prose));
    if (!m.files.length) {
      if (!m.failures.length) t.box.appendChild(el('div', 'muted', 'No code change proposed. Try picking the screen, or @mention the file.'));
    } else {
      const card = el('div', 'card'); t.card = card;
      for (const f of m.files) {
        const row = el('div', 'file');
        const name = el('span', 'name', (f.isNew ? '🆕 ' : '') + f.rel);
        name.title = 'Open side-by-side diff';
        name.onclick = () => send({ type: 'diff', id: m.id, file: f.rel });
        const diffBtn = el('button', 'link', 'diff'); diffBtn.onclick = () => send({ type: 'diff', id: m.id, file: f.rel });
        row.append(name, el('span', 'add', '+' + f.add), el('span', 'del', '−' + f.del), diffBtn);
        card.appendChild(row);
        const d = el('details'); d.appendChild(el('summary', 'muted', 'preview')); d.appendChild(diffPre(f.diff));
        if (m.files.length === 1) d.open = true;
        card.appendChild(d);
      }
      t.btns = actionRow(m.id);
      card.appendChild(t.btns);
      t.box.appendChild(card);
    }
    for (const f of m.failures) t.box.appendChild(el('div', 'warn', `⚠ Could not place one edit in ${f.file}: ${f.error}. Re-run, pick the screen, or @mention the file.`));
    t.box.appendChild(el('div', 'muted', `Done in ${fmt(m.ms)}`));
  }

  // ---------- history tab
  const STATUS = { queued: '⏳ queued', running: '⚙ running', ready: '● ready to review', applied: '✔ applied', rejected: '✕ rejected', reverted: '↶ reverted', 'partly reverted': '↶ partly reverted', failed: '⚠ failed', nochange: '– no change', cancelled: '– cancelled' };
  function renderHistory() {
    const q = $('histFilter').value.trim().toLowerCase();
    const list = $('histList');
    list.innerHTML = '';
    const items = history.filter((h) => !q || (h.query + ' ' + (h.files || []).map((f) => f.rel).join(' ') + ' ' + (h.screen || '')).toLowerCase().includes(q));
    if (!items.length) { list.appendChild(el('div', 'muted pad', history.length ? 'No match.' : 'No requests yet.')); return; }
    for (const h of items) {
      const card = el('div', 'hitem s-' + h.status.replace(/\s/g, '-'));
      const top = el('div', 'htop');
      top.append(el('span', 'hstatus', STATUS[h.status] || h.status), el('span', 'spacer'), el('span', 'muted', ago(h.time)));
      card.appendChild(top);
      card.appendChild(el('div', 'hquery', h.query));
      const tags = [h.screen && '📱 ' + h.screen, !h.screen && h.activeFile, h.commit && `⎇ ${h.commit}`, h.ms && fmt(h.ms)].filter(Boolean);
      if (tags.length) card.appendChild(el('div', 'muted small', tags.join(' · ')));
      for (const f of h.files || []) {
        const row = el('div', 'file');
        const name = el('span', 'name', f.rel); name.title = 'Show diff';
        name.onclick = () => send({ type: 'diff', id: h.id, file: f.rel });
        row.append(name, el('span', 'add', '+' + f.add), el('span', 'del', '−' + f.del));
        card.appendChild(row);
      }
      if (h.error) card.appendChild(el('div', 'warn', h.error));
      const btns = el('div', 'btns');
      const b = (label, msg, cls) => { const x = el('button', cls || null, label); x.onclick = () => { x.classList.add('busy'); x.disabled = true; send({ ...msg, id: h.id }); }; btns.appendChild(x); };
      if (h.status === 'ready') { b('Apply', { type: 'apply' }, 'primary'); b('Apply & Run', { type: 'apply', run: true }); }
      if (h.status === 'applied') b('Revert', { type: 'revert' });
      if (!['queued', 'running'].includes(h.status)) b('Re-run', { type: 'rerun' });
      if (!['queued', 'running', 'applied'].includes(h.status)) b('Delete', { type: 'historyDelete' }, 'link');
      card.appendChild(btns);
      list.appendChild(card);
    }
  }
  $('histFilter').oninput = renderHistory;

  // ---------- run log
  const ERR = /\b(error|exception|failed|fatal|unresolved reference|cannot find)\b/i;
  function runAppend(text) {
    $('runlog').hidden = false;
    const pre = $('runtext');
    for (const line of text.split(/(?<=\n)/)) { const bad = ERR.test(line); if (bad) $('btnFix').disabled = false; pre.appendChild(el('span', bad ? 'e' : null, line)); }
    while (pre.childNodes.length > 800) pre.removeChild(pre.firstChild);
    pre.scrollTop = pre.scrollHeight;
  }

  // ---------- messages from the extension
  window.addEventListener('message', ({ data: m }) => {
    const t = m.id ? turns.get(m.id) : null;
    switch (m.type) {
      case 'state': {
        st = m;
        const idx = m.indexing ? 'indexing…' : `${m.files} files indexed`;
        const emb = m.embedProgress ? ` · embedding ${m.embedProgress}` : m.embedded ? ` · ${m.embedded} embedded` : '';
        $('statusline').textContent = `${idx}${emb} · ${m.model} @ ${m.baseUrl}`;
        $('statusline').title = $('statusline').textContent + (m.runCommand ? '\nRun: ' + m.runCommand : '\nNo run command yet');
        $('gitTag').textContent = m.git ? '⎇ ' + m.git : '';
        $('gitTag').title = m.git ? 'Every applied change is committed to ' + m.git + ' (your branch is untouched)' : 'Git safety net off: ' + m.gitReason;
        $('btnRun').textContent = m.running ? '↻ Restart' : '▶ Run';
        $('btnRun').title = m.runCommand ? 'Run: ' + m.runCommand : 'Set a run command';
        $('btnStop').disabled = !m.running;
        $('btnUndo').disabled = !m.canUndo;
        $('btnSend').textContent = m.busy ? 'Queue' : 'Send';
        $('btnCancel').hidden = !m.busy;
        if (!m.busy) { $('btnCancel').classList.remove('busy'); stopTimer(); }
        const waiting = m.queued;
        $('queuebar').hidden = !waiting && !m.paused;
        $('queueText').textContent = m.paused ? `⏸ Queue paused · ${waiting} waiting` : `${waiting} waiting after the current request`;
        $('btnPause').textContent = m.paused ? 'Resume' : 'Pause';
        break;
      }
      case 'turnQueued': newTurn(m); break;
      case 'queuePos': if (t && t.wrap.classList.contains('queued')) t.ptxt.textContent = `Queued · #${m.position}`; break;
      case 'turnRunning':
        if (t) {
          t.wrap.classList.remove('queued'); t.wrap.classList.add('running');
          t.rm.remove(); t.qicon.className = 'dot'; t.qicon.textContent = ''; t.ptxt.textContent = 'Starting…';
        }
        startTimer(); scroll();
        break;
      case 'turnRemoved': if (t) { t.wrap.remove(); turns.delete(m.id); } break;
      case 'status': if (t) t.ptxt.textContent = m.text; break;
      case 'context': if (t) renderContext(t, m); break;
      case 'screenGuess': if (t) { const tag = t.wrap.querySelector('.tag') || t.wrap.querySelector('.user').appendChild(el('span', 'tag')); tag.textContent = '📱 ' + m.screen.name + ' (auto)'; } break;
      case 'needFiles': if (t) t.ptxt.textContent = 'Model asked for ' + m.files.join(', '); break;
      case 'repair': if (t) t.ptxt.textContent = `Fixing ${m.count} edit(s) that did not match…`; break;
      case 'token':
        if (t) {
          t.streamWrap.hidden = false;
          t.stream.textContent += m.text;
          t.chars += m.text.length;
          t.ptxt.textContent = `Model is writing… ${t.chars} chars`;
          t.stream.scrollTop = t.stream.scrollHeight;
        }
        break;
      case 'turnDone': if (t) renderResult(t, m); stopTimer(); scroll(); break;
      case 'turnError':
        if (t) { t.wrap.classList.remove('running'); t.phase.remove(); t.box.appendChild(el('div', 'err', '✖ ' + m.text + (m.hint ? '\n' + m.hint : ''))); }
        stopTimer(); scroll();
        break;
      case 'applied':
        if (t && t.btns) {
          t.btns.replaceWith(el('div', 'add', `✔ Applied to ${m.files.join(', ')}${m.commit ? ` · ⎇ ${m.commit}` : ''}${m.skipped && m.skipped.length ? ` · skipped ${m.skipped.join(', ')}` : ''}`));
          t.card.classList.add('done'); t.btns = null;
        }
        break;
      case 'rejected': if (t && t.btns) { t.btns.replaceWith(el('div', 'muted', 'Rejected')); t.card.classList.add('done'); t.btns = null; } break;
      case 'reverted': if (t) t.box.appendChild(el('div', 'muted', '↶ Reverted' + (m.files.length ? ': ' + m.files.join(', ') : ''))); break;
      case 'history':
        history = m.items;
        $('histCount').hidden = !history.some((h) => h.status === 'ready');
        $('histCount').textContent = history.filter((h) => h.status === 'ready').length;
        if (!$('history').hidden) renderHistory();
        break;
      case 'screens': screens = m.screens; renderScreens(); break;
      case 'screenPicked': screen = m.screen; renderChip(); input.focus(); break;
      case 'runStart': $('runtext').textContent = ''; runAppend('$ ' + m.command + '\n'); $('runstate').textContent = 'Running…'; $('btnFix').disabled = true; break;
      case 'runOutput': runAppend(m.text); break;
      case 'runExit':
        $('runstate').textContent = m.code === 0 ? '✔ Finished' : m.signal ? 'Stopped' : `✖ Exited with code ${m.code}`;
        $('btnFix').disabled = !m.hasErrors;
        if (m.hasErrors) runAppend('\n— errors found: press "Fix error" to send them to the model —\n');
        break;
      case 'info': { $('empty').hidden = true; $('messages').appendChild(el('div', 'msg info', m.text)); scroll(); break; }
      case 'error': { $('empty').hidden = true; $('messages').appendChild(el('div', 'msg err', '✖ ' + m.text + (m.hint ? '\n' + m.hint : ''))); scroll(); break; }
    }
  });
  send({ type: 'ready' });
})();
