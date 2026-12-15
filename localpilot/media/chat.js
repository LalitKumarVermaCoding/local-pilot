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
    $('tabLearned').classList.toggle('on', name === 'learned');
    $('messages').hidden = name !== 'chat';
    $('history').hidden = name !== 'history';
    $('learned').hidden = name !== 'learned';
    if (name === 'history') send({ type: 'getHistory' });
    if (name === 'learned') { send({ type: 'getLessons' }); $('learnCount').hidden = true; newLessons = 0; }
  }
  let newLessons = 0;
  $('tabLearned').onclick = () => showTab('learned');
  $('tabChat').onclick = () => showTab('chat');
  $('tabHistory').onclick = () => showTab('history');

  // ---------- composer
  const input = $('input');
  function submit() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    if (mode === 'plan') send({ type: 'plan', text });
    else send({ type: 'ask', text, useEditor: $('useEditor').checked, batch: $('batch').checked, screen });
    showTab('chat');
  }
  $('btnSend').onclick = submit;
  let mode = (vscode.getState() || {}).mode || 'edit';
  function setMode(m) {
    mode = m;
    $('modeEdit').classList.toggle('on', m === 'edit'); $('modePlan').classList.toggle('on', m === 'plan');
    document.body.classList.toggle('plan-mode', m === 'plan');
    $('batch').parentElement.hidden = m === 'plan';
    input.placeholder = m === 'plan' ? 'Describe the feature to build. LocalPilot plans the steps first, you edit the plan, then it builds it step by step.'
      : ($('batch').checked ? 'One change per line — each is queued separately…' : 'Describe the change…  (Enter to send, Shift+Enter for a new line)');
    $('btnSend').textContent = m === 'plan' ? 'Plan it' : (st.busy ? 'Queue' : 'Send');
    vscode.setState({ ...(vscode.getState() || {}), mode: m });
  }
  $('modeEdit').onclick = () => setMode('edit');
  $('modePlan').onclick = () => setMode('plan');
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
  setTimeout(() => setMode(mode), 0);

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
    const tags = [m.plan && '🗺 ' + m.plan, m.screen && '📱 ' + m.screen.name, !m.plan && !m.screen && m.activeFile && 'with ' + m.activeFile, m.hasError && '+ last run errors'].filter(Boolean).join(' · ');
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
    t.ctx.appendChild(el('summary', null, `Sent ${m.reasons.length} file(s) · ~${m.usedTokens} of ${m.budgetTokens} tokens${m.skillTokens ? ` + rules ~${m.skillTokens}` : ''}`));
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


  // ---------- plan mode
  const plans = new Map(); // id -> { wrap, box, phase, ptxt, stream, card, plan }
  const STEP = { todo: '○ to do', running: '⚙ working', review: '● review below', checking: '⏳ checking', fixing: '🔧 fixing', applied: '✔ applied', skipped: '⤼ skipped', failed: '⚠ failed', rejected: '✕ rejected' };
  function planTurn(id, request) {
    $('empty').hidden = true;
    const wrap = el('div', 'msg turn');
    const u = el('div', 'user', request); u.appendChild(el('span', 'tag', '🗺 Plan request'));
    const box = el('div', 'bot');
    const phase = el('div', 'phase'); phase.append(el('span', 'dot'), el('span', null, 'Planning: reading the project overview…'));
    const sw = el('details', 'ctx'); sw.open = true; sw.hidden = true; sw.appendChild(el('summary', null, 'Model output'));
    const stream = el('pre', 'stream'); sw.appendChild(stream);
    box.append(phase, sw); wrap.append(u, box);
    $('messages').appendChild(wrap);
    const t = { wrap, box, phase, ptxt: phase.lastChild, sw, stream, chars: 0 };
    plans.set(id, t); startTimer(); scroll();
    return t;
  }
  const filesToText = (files) => files.map((f) => f.path + (f.action === 'create' ? ' (new)' : '')).join(', ');
  const textToFiles = (txt) => txt.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const isNew = /\((new|create)\)\s*$/i.test(x);
    return { path: x.replace(/\s*\((new|create|modify|edit)\)\s*$/i, '').trim(), action: isNew ? 'create' : 'modify' };
  });
  function renderPlan(p, running) {
    let t = plans.get(p.id) || planTurn(p.id, p.request || '');
    t.plan = p;
    if (t.phase) { t.phase.remove(); t.phase = null; stopTimer(); }
    t.sw.open = false; t.sw.querySelector('summary').textContent = 'Model output (planning)';
    const editable = !running && !['done', 'discarded'].includes(p.status);
    const card = el('div', 'plancard');
    let saveTimer = null;
    const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => send({ type: 'planSave', plan: { id: p.id, goal: p.goal, steps: p.steps } }), 300); };
    const goal = el('input', 'goal'); goal.type = 'text'; goal.value = p.goal || ''; goal.placeholder = 'Goal'; goal.disabled = !editable;
    goal.oninput = () => { p.goal = goal.value; save(); };
    card.append(el('div', 'muted small', `Plan · ${p.steps.filter((s) => s.enabled !== false).length} steps${p.ms ? ' · planned in ' + fmt(p.ms) : ''} · edit anything before running`), goal);
    if (p.notes) card.appendChild(el('div', 'notes', '⚠ ' + p.notes));
    const list = el('div');
    const draw = () => {
      list.innerHTML = '';
      let n = 0;
      p.steps.forEach((s, i) => {
        const on = s.enabled !== false; if (on) n++;
        const canEdit = editable && ['todo', 'failed', 'rejected', undefined].includes(s.status);
        const row = el('div', 'pstep' + (on ? '' : ' off'));
        const r1 = el('div', 'row1');
        const cb = el('input'); cb.type = 'checkbox'; cb.checked = on; cb.disabled = !canEdit; cb.title = 'Include this step';
        cb.onchange = () => { s.enabled = cb.checked; save(); draw(); };
        const title = el('input', 'title'); title.type = 'text'; title.value = s.title; title.disabled = !canEdit;
        title.oninput = () => { s.title = title.value; save(); };
        r1.append(cb, el('span', 'num', on ? n + '.' : '–'), title, el('span', 'st ' + (s.status || 'todo'), STEP[s.status || 'todo'] || s.status));
        if (canEdit) {
          const up = el('button', 'link mini', '↑'); up.title = 'Move up'; up.disabled = i === 0;
          up.onclick = () => { [p.steps[i - 1], p.steps[i]] = [p.steps[i], p.steps[i - 1]]; save(); draw(); };
          const dn = el('button', 'link mini', '↓'); dn.title = 'Move down'; dn.disabled = i === p.steps.length - 1;
          dn.onclick = () => { [p.steps[i + 1], p.steps[i]] = [p.steps[i], p.steps[i + 1]]; save(); draw(); };
          const rm = el('button', 'link mini', '✕'); rm.title = 'Delete step';
          rm.onclick = () => { p.steps.splice(i, 1); save(); draw(); };
          r1.append(up, dn, rm);
        }
        row.appendChild(r1);
        const det = el('textarea'); det.value = s.details || ''; det.disabled = !canEdit; det.rows = canEdit ? 2 : 1; det.placeholder = 'What exactly to do';
        det.oninput = () => { s.details = det.value; save(); };
        row.appendChild(det);
        const fr = el('div', 'files'); fr.appendChild(el('span', 'muted', 'files'));
        const fi = el('input'); fi.type = 'text'; fi.value = filesToText(s.files || []); fi.disabled = !canEdit; fi.placeholder = 'src/x.jsx (new), src/App.jsx';
        fi.onchange = () => { s.files = textToFiles(fi.value); save(); };
        fr.appendChild(fi);
        row.appendChild(fr);
        if (s.error && ['failed', 'rejected'].includes(s.status)) row.appendChild(el('div', 'serr', s.error));
        if (['failed', 'rejected'].includes(s.status) && !running) {
          const b = el('div', 'btns');
          const retry = el('button', null, 'Retry step'); retry.onclick = () => { retry.classList.add('busy'); send({ type: 'planRetry', planId: p.id, stepId: s.id }); };
          const skip = el('button', null, 'Skip'); skip.onclick = () => { skip.classList.add('busy'); send({ type: 'planSkip', planId: p.id, stepId: s.id }); };
          b.append(retry, skip); row.appendChild(b);
        }
        list.appendChild(row);
      });
      if (editable) {
        const add = el('button', 'link', '+ Add step');
        add.onclick = () => { p.steps.push({ id: 's' + Date.now().toString(36), title: '', details: '', files: [], enabled: true, status: 'todo' }); save(); draw(); list.querySelector('.pstep:last-child .title').focus(); };
        list.appendChild(add);
      }
    };
    draw();
    card.appendChild(list);
    const opts = el('div', 'opts');
    const mk = (label, key, tip) => { const l = el('label', 'chk'); const c = el('input'); c.type = 'checkbox'; c.checked = !!p[key]; c.disabled = running || p.status === 'done'; c.onchange = () => { p[key] = c.checked; }; l.title = tip; l.append(c, document.createTextNode(' ' + label)); opts.appendChild(l); return c; };
    const auto = mk('Apply each step automatically (you can still revert)', 'autoApply', 'Off: every step waits for your Apply / Reject');
    const chk = mk('Build check after each step, one auto-fix if it fails', 'check', 'Uses the "LocalPilot: Check Command" setting');
    card.appendChild(opts);
    const btns = el('div', 'btns');
    if (running) {
      const pause = el('button', null, '⏸ Pause after this step'); pause.onclick = () => { pause.classList.add('busy'); send({ type: 'planPause' }); };
      btns.appendChild(pause);
    } else if (!['done', 'discarded'].includes(p.status)) {
      const go = el('button', 'primary', p.status === 'paused' ? '▶ Resume plan' : '▶ Build it');
      go.onclick = () => { go.classList.add('busy'); go.disabled = true; clearTimeout(saveTimer); send({ type: 'planSave', plan: { id: p.id, goal: p.goal, steps: p.steps } }); setTimeout(() => send({ type: 'planRun', planId: p.id, autoApply: auto.checked, check: chk.checked }), 50); };
      const regen = el('button', null, 'Re-plan'); regen.onclick = () => { regen.classList.add('busy'); send({ type: 'plan', text: p.request }); };
      const disc = el('button', 'link', 'Discard'); disc.onclick = () => send({ type: 'planDiscard', planId: p.id });
      btns.append(go, regen, disc);
    }
    card.appendChild(btns);
    const done = p.steps.filter((s) => s.status === 'applied').length, total = p.steps.filter((s) => s.enabled !== false).length;
    const ps = { draft: 'Draft — review the steps, then Build it', running: `Building… ${done}/${total} steps applied`, paused: `Paused · ${done}/${total} applied${p.error ? ' · ' + p.error : ''}`, done: `✔ Done · ${done}/${total} steps applied — see History to revert any step`, discarded: 'Discarded' };
    card.appendChild(el('div', 'pstatus ' + (p.status === 'paused' ? 'warn' : 'muted'), ps[p.status] || p.status));
    if (t.card) t.card.replaceWith(card); else t.box.appendChild(card);
    t.card = card;
  }

  // ---------- learned tab
  const SRC = { habit: 'seen repeatedly', 'fixed-error': 'from a fixed error', rejected: 'from a rejected change', reverted: 'from a revert', corrected: 'from your correction', manual: 'added by you' };
  function renderLessons(m) {
    const c = m.card || {};
    const sc = $('scorecard'); sc.innerHTML = '';
    sc.appendChild(el('div', null, `📊 ${c.model || 'model'} · ${c.requests || 0} requests${c.avgSec ? ' · ~' + c.avgSec + 's per answer' : ''}${m.on ? '' : ' · learning OFF'}`));
    const big = el('div', 'big');
    const cell = (v, label) => { const d = el('div'); d.append(el('b', null, v), el('span', 'muted small', label)); big.appendChild(d); };
    cell((c.firstTry || 0) + '%', 'right first try'); cell(String(c.applied || 0), 'applied'); cell(String((c.rejected || 0) + (c.reverted || 0)), 'rejected / reverted');
    sc.appendChild(big);
    const habits = Object.entries(c.habits || {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ×${n}`).join(' · ');
    if (habits) sc.appendChild(el('div', 'muted small', 'Format slips seen: ' + habits));
    $('suggest').innerHTML = '';
    for (const t of c.suggestions || []) $('suggest').appendChild(el('div', 'tip', '💡 ' + t));
    const list = $('lessonList'); list.innerHTML = '';
    if (!m.items.length) { list.appendChild(el('div', 'muted pad', 'Nothing learned yet. Lessons appear here when a change is fixed, rejected, reverted or corrected by you, and when the model repeats a format slip.')); return; }
    for (const l of m.items) {
      const card = el('div', 'lesson' + (l.active === false ? ' off' : ''));
      const ta = el('textarea', 'lt'); ta.rows = Math.min(4, Math.max(1, Math.ceil(l.text.length / 58))); ta.value = l.text;
      ta.onchange = () => send({ type: 'lessonUpdate', id: l.id, patch: { text: ta.value.trim() } });
      card.appendChild(ta);
      const meta = el('div', 'meta');
      meta.append(el('span', 'tagp' + (l.scope === 'model' ? ' model' : ''), l.scope === 'model' ? '🤖 model habit · all projects' : '📁 this project'),
        el('span', null, SRC[l.source] || l.source), el('span', null, '×' + (l.count || 1)));
      if (l.promoted) meta.appendChild(el('span', 'add', '→ in rules file'));
      meta.appendChild(el('span', 'spacer'));
      const tog = el('label', 'chk'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = l.active !== false;
      cb.onchange = () => send({ type: 'lessonUpdate', id: l.id, patch: { active: cb.checked } });
      tog.append(cb, document.createTextNode(' use')); meta.appendChild(tog);
      if (l.scope !== 'model' && !l.promoted) { const pr = el('button', 'link', '→ rules'); pr.title = 'Move into localpilot-skill.md so the whole team gets it'; pr.onclick = () => { pr.classList.add('busy'); send({ type: 'lessonPromote', id: l.id }); }; meta.appendChild(pr); }
      const del = el('button', 'link', 'delete'); del.onclick = () => { card.remove(); send({ type: 'lessonDelete', id: l.id }); };
      meta.appendChild(del);
      card.appendChild(meta);
      if (l.example) { const ex = el('div', 'muted small', 'Seen in: ' + l.example.slice(0, 160)); card.appendChild(ex); }
      list.appendChild(card);
    }
  }
  $('lessonAddBtn').onclick = () => { const v = $('lessonInput').value.trim(); if (!v) return; $('lessonInput').value = ''; pressed($('lessonAddBtn'), 500); send({ type: 'lessonAdd', text: v }); };
  $('lessonInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('lessonAddBtn').click(); });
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
        const sk = !m.skill ? '' : m.skill.off ? ' · rules off' : ` · 📘 rules ${m.skill.builtin ? '(built-in)' : ''} ~${m.skill.tokens} tok${m.skill.truncated ? ' ⚠ too long' : ''}`;
        $('statusline').textContent = `${idx}${emb}${sk} · ${m.model} @ ${m.baseUrl}`;
        $('statusline').title = $('statusline').textContent + (m.runCommand ? '\nRun: ' + m.runCommand : '\nNo run command yet');
        $('gitTag').textContent = m.git ? '⎇ ' + m.git : '';
        $('gitTag').title = m.git ? 'Every applied change is committed to ' + m.git + ' (your branch is untouched)' : 'Git safety net off: ' + m.gitReason;
        $('btnRun').textContent = m.running ? '↻ Restart' : '▶ Run';
        $('btnRun').title = m.runCommand ? 'Run: ' + m.runCommand : 'Set a run command';
        $('btnStop').disabled = !m.running;
        $('btnUndo').disabled = !m.canUndo;
        $('btnSend').textContent = mode === 'plan' ? 'Plan it' : (m.busy ? 'Queue' : 'Send');
        $('btnCancel').title = m.planning ? 'Stop planning' : 'Stop the request that is running now';
        $('btnCancel').hidden = !m.busy && !m.planning;
        if (!m.busy && !m.planning) { $('btnCancel').classList.remove('busy'); stopTimer(); }
        const waiting = m.queued;
        $('queuebar').hidden = !waiting && !m.paused;
        $('queueText').textContent = m.paused ? `⏸ Queue paused · ${waiting} waiting` : `${waiting} waiting after the current request`;
        $('btnPause').textContent = m.paused ? 'Resume' : 'Pause';
        break;
      }
      case 'turnQueued': newTurn(m); break;
      case 'planStart': planTurn(m.id, m.request); break;
      case 'planToken': { const pt = plans.get(m.id); if (pt) { pt.sw.hidden = false; pt.stream.textContent += m.text; pt.chars += m.text.length; if (pt.phase) pt.ptxt.textContent = `Planning… ${pt.chars} chars`; pt.stream.scrollTop = pt.stream.scrollHeight; } break; }
      case 'planError': { const pt = plans.get(m.id); if (pt) { if (pt.phase) pt.phase.remove(); pt.phase = null; pt.box.appendChild(el('div', 'err', '✖ ' + m.text + (m.hint ? '\n' + m.hint : ''))); } stopTimer(); break; }
      case 'planState': renderPlan(m.plan, m.running); scroll(); break;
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
      case 'lessons': renderLessons(m); break;
      case 'lessonLearned': {
        const note = el('div', 'learnnote', `📚 Learned${m.lesson.scope === 'model' ? ' (model habit)' : ''}: ${m.lesson.text}`);
        const a = el('button', 'link', 'edit'); a.onclick = () => showTab('learned'); note.appendChild(a);
        if (t) t.box.appendChild(note); else $('messages').appendChild(note);
        if ($('learned').hidden) { newLessons++; $('learnCount').hidden = false; $('learnCount').textContent = newLessons; }
        scroll(); break;
      }
      case 'lessonsUsed': if (t) { const sm = t.ctx.querySelector('summary'); if (sm) sm.textContent += ` + ${m.count} lesson${m.count > 1 ? 's' : ''}`; const d = el('div', 'muted small', '📚 ' + m.texts.join(' · ')); t.ctx.appendChild(d); } break;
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
