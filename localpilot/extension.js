'use strict';
// LocalPilot — VS Code glue: chat panel, task queue, history, git safety net, screen picker,
// diff review, apply/revert, run & fix loop. All logic lives in ./core (plain Node, no dependencies).

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { CodeIndex } = require('./core/indexer');
const { LlmClient } = require('./core/llm');
const { Agent } = require('./core/agent');
const { computeEdits, parseEdits, unifiedDiff } = require('./core/edits');
const { Runner } = require('./core/runner');
const { suggestRunCommands } = require('./core/detect');
const { globToRegExp, DEFAULT_EXTS } = require('./core/walker');
const { History } = require('./core/history');
const { GitSafe } = require('./core/gitsafe');
const { findScreens } = require('./core/screens');
const { loadSkill, ensureSkillFile, FILE_NAME: SKILL_FILE } = require('./core/skill');
const { LessonStore, detectHabits, reflectionMessages, parseReflection } = require('./core/learning');
const { lessonsBlock } = require('./core/learning');

/** Project rules sent with every request (re-read each time, so edits apply immediately). */
function currentSkill() {
  try { return loadSkill(rootFolder(), { globalFile: cfg().get('globalSkillFile') }); } catch { return null; }
}

async function openSkill() {
  const root = rootFolder();
  if (!root) return;
  const created = !fs.existsSync(path.join(root, SKILL_FILE));
  const p = ensureSkillFile(root);
  const doc = await vscode.workspace.openTextDocument(p);
  await vscode.window.showTextDocument(doc);
  if (created) vscode.window.showInformationMessage(`Created ${SKILL_FILE} with best-practice defaults. Edit it: it is sent with every request. Commit it to share with your team.`);
  pushStatus();
}

const SCHEME = 'localpilot-proposed';

let state = null;

function cfg() { return vscode.workspace.getConfiguration('localPilot'); }

function rootFolder() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : null;
}

function makeLlm() {
  const c = cfg();
  return new LlmClient({
    baseUrl: c.get('baseUrl'), model: c.get('model'), apiKey: c.get('apiKey'), apiStyle: c.get('apiStyle'),
    temperature: c.get('temperature'), maxTokens: c.get('maxTokens'), timeoutSec: c.get('timeoutSec'),
    headers: c.get('headers'), extraBody: c.get('extraBody'), allowSelfSigned: c.get('allowSelfSigned'),
    embeddingModel: c.get('embeddingModel'), embeddingBaseUrl: c.get('embeddingBaseUrl') || undefined,
    contextWindow: c.get('contextWindow') || undefined,
  });
}

function makeAgent() {
  const c = cfg();
  const prevHistory = state.agent ? state.agent.history : [];
  state.agent = new Agent({
    index: state.index, llm: makeLlm(),
    settings: { budgetTokens: c.get('contextTokens'), noThink: c.get('noThink'), useEmbeddings: !!c.get('embeddingModel'), screens: () => getScreens(), skill: c.get('useSkill') === false ? null : currentSkill,
      lessons: learningOn() ? (q, files) => state.lessons.relevant(modelName(), q, files, c.get('lessonTokens') || 500) : null },
  });
  state.agent.history = prevHistory;
}

const diffStats = (rel, a, b) => {
  const d = unifiedDiff(rel, a || '', b || '');
  const lines = d.split('\n');
  return {
    add: lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length,
    del: lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length,
    diff: lines.slice(2, 80).join('\n'),
  };
};

// ---------------------------------------------------------------- virtual docs (for diffs)
class ProposedProvider {
  constructor() { this.map = new Map(); this._em = new vscode.EventEmitter(); this.onDidChange = this._em.event; }
  set(key, text) { this.map.set(key, text); this._em.fire(vscode.Uri.parse(`${SCHEME}:/${key}`)); }
  provideTextDocumentContent(uri) { return this.map.get(uri.path.replace(/^\//, '')) || ''; }
}

// ---------------------------------------------------------------- chat webview
class ChatView {
  constructor(ctx) { this.ctx = ctx; this.view = null; this.queue = []; }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = String(Math.random()).slice(2) + Date.now();
    view.webview.html = fs.readFileSync(path.join(this.ctx.extensionPath, 'media', 'chat.html'), 'utf8')
      .replace(/{{csp}}/g, view.webview.cspSource)
      .replace(/{{nonce}}/g, nonce)
      .replace('{{css}}', view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.css')).toString())
      .replace('{{js}}', view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat.js')).toString());
    view.webview.onDidReceiveMessage((m) => onMessage(m).catch((e) => this.post({ type: 'error', text: e.message })));
    view.onDidDispose(() => { this.view = null; });
    for (const m of this.queue.splice(0)) view.webview.postMessage(m);
    pushStatus();
  }

  post(msg) { if (this.view) this.view.webview.postMessage(msg); else this.queue.push(msg); }
}

// ---------------------------------------------------------------- index lifecycle
function excluded(rel) {
  return (cfg().get('exclude') || []).map(globToRegExp).some((r) => r.test(rel));
}

async function buildIndex(force) {
  if (!state.index) return;
  state.indexing = true; pushStatus();
  await new Promise((r) => setTimeout(r, 10));
  try {
    if (force) { state.index.files = {}; state.index.chunks = {}; state.index._rebuildStats(); }
    state.index.opts.walk = { exclude: cfg().get('exclude') || [] };
    const t = Date.now();
    const r = state.index.build();
    state.index.save();
    state.screens = null;
    state.log.appendLine(`[index] ${r.files} files, ${r.chunks} chunks, ${r.changed} changed in ${Date.now() - t} ms`);
  } catch (e) {
    vscode.window.showErrorMessage('LocalPilot indexing failed: ' + e.message);
  } finally { state.indexing = false; pushStatus(); }
  if (cfg().get('embeddingModel')) embedInBackground();
}

async function embedInBackground() {
  if (state.embedding) return;
  state.embedding = { cancelled: false };
  const llm = makeLlm();
  try {
    const n = await state.index.embedMissing((t) => llm.embed(t), {
      batch: 16, token: state.embedding,
      onProgress: (a, b) => { state.embedProgress = `${a}/${b}`; pushStatus(); if (a % 160 === 0) state.index.save(); },
    });
    if (n) state.index.save();
  } catch (e) {
    state.log.appendLine('[embeddings] ' + e.message + ' — falling back to keyword search');
  } finally { state.embedding = null; state.embedProgress = null; pushStatus(); }
}

const pendingFiles = new Set();
let reindexTimer = null;
function scheduleReindex(uri) {
  const root = rootFolder();
  if (!root || !state.index || uri.scheme !== 'file') return;
  const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
  if (rel.startsWith('..') || rel.startsWith('.localpilot') || /(^|\/)(node_modules|\.git|build|Pods|DerivedData|\.gradle)\//.test(rel) || excluded(rel)) return;
  pendingFiles.add(rel);
  clearTimeout(reindexTimer);
  reindexTimer = setTimeout(flushReindex, 800);
}
function flushReindex() {
  const root = rootFolder();
  for (const f of pendingFiles) {
    if (!DEFAULT_EXTS.has(path.extname(f).toLowerCase())) continue;
    if (fs.existsSync(path.join(root, f))) state.index.indexFile(f, fs.statSync(path.join(root, f)));
    else state.index._removeFile(f);
  }
  pendingFiles.clear();
  state.screens = null;
  try { state.index.save(); } catch { /* ignore */ }
  pushStatus();
  if (cfg().get('embeddingModel')) embedInBackground();
}

function lastApplied() {
  return state.history ? [...state.history.entries].reverse().find((e) => e.status === 'applied') : null;
}

function pushStatus() {
  if (!state) return;
  const s = state.index ? state.index.stats() : { files: 0, chunks: 0, embedded: 0 };
  const c = cfg();
  state.chat.post({
    type: 'state',
    indexing: !!state.indexing, files: s.files, chunks: s.chunks, embedded: s.embedded, embedProgress: state.embedProgress,
    model: c.get('model'), baseUrl: c.get('baseUrl'), runCommand: c.get('runCommand'),
    running: state.runner.running, busy: !!state.current, canUndo: !!lastApplied(), planning: !!state.planning,
    skill: (() => { if (c.get('useSkill') === false) return { off: true }; const k = currentSkill(); return k ? { tokens: k.tokens, builtin: k.builtin, truncated: k.truncated, files: k.sources.map((x) => path.basename(x.file)) } : null; })(),
    queued: state.queue.length, paused: state.paused,
    git: state.git && state.git.ok ? state.git.shadowName() : null, gitReason: state.git ? state.git.reason : 'no folder',
  });
  state.statusItem.text = state.indexing ? '$(sync~spin) LocalPilot'
    : state.current ? `$(loading~spin) LocalPilot${state.queue.length ? ' +' + state.queue.length : ''}`
    : `$(hubot) LocalPilot${state.queue.length ? ' · ' + state.queue.length + ' queued' : ''}`;
  state.statusItem.tooltip = `${s.files} files indexed · model ${c.get('model')}`;
}

// ---------------------------------------------------------------- task queue
function editorContext() {
  const ed = vscode.window.activeTextEditor;
  const root = rootFolder();
  if (!ed || !root || ed.document.uri.scheme !== 'file') return {};
  const rel = path.relative(root, ed.document.uri.fsPath).split(path.sep).join('/');
  if (rel.startsWith('..')) return {};
  const sel = ed.selection;
  return {
    activeFile: rel,
    selection: sel && !sel.isEmpty ? { startLine: sel.start.line + 1, endLine: sel.end.line + 1, text: ed.document.getText(sel) } : null,
  };
}

let idSeq = 0;
/** Add a request to the queue. The editor context is captured now, so you can keep working. */
function enqueue(query, opts = {}) {
  if (!state.index) { vscode.window.showWarningMessage('Open a folder first.'); return null; }
  const ec = opts.useEditor === false ? {} : (opts.activeFile ? { activeFile: opts.activeFile } : editorContext());
  const task = {
    id: 't' + Date.now().toString(36) + (idSeq++).toString(36),
    query, ...ec, screen: opts.screen || null, errorText: opts.errorText || null,
    pinned: opts.pinned || null, extraInstructions: opts.extraInstructions || null, plan: opts.plan || null,
  };
  state.queue.push(task);
  state.history.add({ id: task.id, query, activeFile: task.activeFile || null, screen: task.screen, hasError: !!task.errorText, status: 'queued' });
  state.chat.post({ type: 'turnQueued', id: task.id, query, activeFile: task.activeFile, screen: task.screen, hasError: !!task.errorText, plan: task.plan ? planLabel(task.plan) : null, position: state.queue.length + (state.current ? 1 : 0) });
  pushStatus();
  setTimeout(processQueue, 0);
  return task.id;
}

async function processQueue() {
  if (state.current || state.paused || !state.queue.length) return;
  const task = state.queue.shift();
  state.current = { task, abort: new AbortController() };
  state.history.update(task.id, { status: 'running', startedAt: Date.now() });
  state.chat.post({ type: 'turnRunning', id: task.id });
  state.queue.forEach((t, i) => state.chat.post({ type: 'queuePos', id: t.id, position: i + 2 }));
  pushStatus();
  try {
    await vscode.workspace.saveAll(false);
    if (pendingFiles.size) { clearTimeout(reindexTimer); flushReindex(); }
    makeAgent();
    const res = await state.agent.run(
      { query: task.query, activeFile: task.activeFile, selection: task.selection, screen: task.screen, errorText: task.errorText, pinned: task.pinned || undefined, extraInstructions: task.extraInstructions || undefined },
      (e) => state.chat.post({ ...e, id: task.id }),
      state.current.abort.signal,
    );
    const changed = res.files.filter((f) => f.proposed !== f.original);
    learnFromRun(task, res, changed.length);
    state.history.saveSnapshot(task.id, changed.map((f) => ({ rel: f.rel, before: f.isNew ? null : f.original, after: f.proposed })), { answer: res.answer });
    const files = changed.map((f) => ({ rel: f.rel, isNew: f.isNew, ...diffStats(f.rel, f.original, f.proposed) }));
    state.history.update(task.id, {
      status: files.length ? 'ready' : res.failures.length ? 'failed' : 'nochange',
      prose: res.prose, files: files.map(({ rel, isNew, add, del }) => ({ rel, isNew, add, del })),
      failures: res.failures.length, ms: res.ms, modelMs: res.modelMs,
    });
    state.chat.post({ type: 'turnDone', id: task.id, prose: res.prose, files, failures: res.failures, ms: res.ms, modelMs: res.modelMs });
    if (task.plan) setTimeout(() => planTaskDone(task, files.length > 0, res.failures.length ? res.failures[0].error : ''), 0);
    else if (files.length && cfg().get('autoApply')) await applyProposal(task.id, cfg().get('runAfterApply'));
  } catch (e) {
    const cancelled = /Cancelled|aborted/i.test(e.message);
    if (/timed out/i.test(e.message)) state.lessons && state.lessons.stat(modelName(), 'timeouts');
    state.history.update(task.id, { status: cancelled ? 'cancelled' : 'failed', error: e.message });
    state.chat.post({ type: 'turnError', id: task.id, text: cancelled ? 'Cancelled' : e.message, hint: cancelled ? '' : hintFor(e) });
    if (task.plan) setTimeout(() => planTaskDone(task, false, e.message), 0);
  } finally {
    state.current = null;
    pushStatus();
    postHistory();
    if (!state.queue.length && state.queueStartedAt) notifyQueueDone();
    setTimeout(processQueue, 0);
    setTimeout(runReflections, 50);
  }
}

function notifyQueueDone() {
  const ready = state.history.entries.filter((e) => e.status === 'ready' && e.time >= state.queueStartedAt).length;
  state.queueStartedAt = null;
  if (ready > 1) vscode.window.showInformationMessage(`LocalPilot: ${ready} changes are ready to review.`, 'Open').then((a) => { if (a) vscode.commands.executeCommand('localpilot.chat.focus'); });
}

function removeQueued(id) {
  const i = state.queue.findIndex((t) => t.id === id);
  if (i < 0) return;
  state.queue.splice(i, 1);
  state.history.update(id, { status: 'cancelled' });
  state.chat.post({ type: 'turnRemoved', id });
  state.queue.forEach((t, k) => state.chat.post({ type: 'queuePos', id: t.id, position: k + (state.current ? 2 : 1) }));
  pushStatus();
}

function hintFor(e) {
  const m = String(e.message);
  if (/ECONNREFUSED/.test(m)) return `Nothing is listening at ${cfg().get('baseUrl')}. Check the URL in settings (LocalPilot: Base Url) and that the model server is up.`;
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return 'The model server host name could not be resolved. Are you on the company network / VPN?';
  if (/certificate|self.signed|UNABLE_TO_VERIFY/i.test(m)) return 'TLS certificate problem. If this is your internal endpoint, turn on "LocalPilot: Allow Self Signed".';
  if (/HTTP 401|HTTP 403/.test(m)) return 'The server rejected the request. Set LocalPilot: Api Key (or Headers) for your endpoint.';
  if (/HTTP 404/.test(m)) return 'Wrong path or model name. Run "LocalPilot: Test Model Connection" to see the models the server offers.';
  if (/timed out/.test(m)) return 'The model took too long. Lower "Context Tokens" / "Max Tokens", or raise "Timeout Sec".';
  if (/context length|maximum context|too long/i.test(m)) return 'Prompt too big for the model. Lower "LocalPilot: Context Tokens".';
  return '';
}

// ---------------------------------------------------------------- writing files
async function readCurrent(abs) {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs && !d.isClosed);
  if (open) return open.getText();
  try { return fs.readFileSync(abs, 'utf8'); } catch { return null; }
}

/** Write [{rel, text|null}] as one undoable workspace edit and save. */
async function writeFiles(changes) {
  state.selfWrites = (state.selfWrites || 0) + 1;
  try { return await writeFilesInner(changes); } finally { setTimeout(() => { state.selfWrites--; }, 800); }
}
async function writeFilesInner(changes) {
  const root = rootFolder();
  const edit = new vscode.WorkspaceEdit();
  for (const c of changes) {
    const uri = vscode.Uri.file(path.join(root, c.rel));
    const exists = fs.existsSync(uri.fsPath);
    if (c.text === null) { if (exists) edit.deleteFile(uri, { ignoreIfNotExists: true }); continue; }
    if (!exists) { edit.createFile(uri, { ignoreIfExists: true }); edit.insert(uri, new vscode.Position(0, 0), c.text); continue; }
    const doc = await vscode.workspace.openTextDocument(uri);
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), c.text);
  }
  if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code refused the edit');
  for (const c of changes) {
    if (c.text === null) continue;
    const d = vscode.workspace.textDocuments.find((x) => x.uri.fsPath === path.join(root, c.rel));
    if (d && !d.isClosed) await d.save();
  }
  for (const c of changes) {
    const abs = path.join(root, c.rel);
    try { if (fs.existsSync(abs)) state.index.indexFile(c.rel, fs.statSync(abs)); else state.index._removeFile(c.rel); } catch { /* ignore */ }
  }
  state.index.save();
  state.screens = null;
}

// ---------------------------------------------------------------- apply / revert
async function applyProposal(id, thenRun) {
  const root = rootFolder();
  const entry = state.history.get(id);
  const snap = state.history.snapshot(id);
  if (!entry || !snap) { vscode.window.showWarningMessage('That proposal is no longer available.'); return; }
  if (entry.status === 'applied') { vscode.window.showInformationMessage('Already applied.'); return; }
  const actual = [];
  const skipped = [];
  for (const f of snap.files) {
    const current = await readCurrent(path.join(root, f.rel));
    let after = f.after;
    const expected = f.before === null ? null : f.before;
    if (current !== expected) {
      // the file changed since the model read it (another queued change, or your own edit):
      // re-apply this request's edit blocks onto the current text
      const blocks = parseEdits(snap.answer || '').blocks.filter((b) => state.index.resolvePath(b.file) === f.rel || b.file === f.rel);
      const again = computeEdits(root, blocks, (p) => state.index.resolvePath(p)).files.find((x) => x.rel === f.rel);
      if (!again || again.failed.length) { skipped.push(f.rel); continue; }
      after = again.proposed;
    }
    actual.push({ rel: f.rel, before: current, after });
  }
  if (!actual.length) {
    vscode.window.showWarningMessage(`Could not apply: ${skipped.join(', ')} changed too much since the model read it. Use Re-run.`);
    return;
  }
  await writeFiles(actual.map((a) => ({ rel: a.rel, text: a.after })));
  state.history.saveSnapshot(id, actual, { answer: snap.answer });
  const git = state.git.ok ? state.git.recordStep(entry.query, actual) : null;
  state.history.update(id, { status: 'applied', appliedAt: Date.now(), commit: git && git.commit, branch: git && git.branch, skipped });
  if (git && git.error) state.log.appendLine('[git] ' + git.error);
  state.chat.post({ type: 'applied', id, files: actual.map((a) => a.rel), skipped, commit: git && git.commit ? git.commit.slice(0, 7) : null, branch: git && git.branch });
  if (skipped.length) vscode.window.showWarningMessage(`Applied, but skipped ${skipped.join(', ')} (changed since). Re-run for those.`);
  const first = actual[0];
  revealChange(path.join(root, first.rel), first.before || '', first.after);
  pushStatus();
  postHistory();
  onAppliedLearn(id, entry, actual);
  const entryPlan = state.planTasks.get(id);
  if (entryPlan) await planStepApplied(id, entryPlan);
  if (thenRun) await runApp();
}

async function revealChange(abs, before, after) {
  try {
    const a = before.split('\n'), b = after.split('\n');
    let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
    const doc = await vscode.workspace.openTextDocument(abs);
    const ed = await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
    const pos = new vscode.Position(Math.min(i, doc.lineCount - 1), 0);
    ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    ed.selection = new vscode.Selection(pos, pos);
  } catch { /* the file may be gone */ }
}

/** Roll back one applied request, even if later requests changed the same files (3-way). */
async function revertEntry(id) {
  const entry = state.history.get(id);
  if (!entry || entry.status !== 'applied') { vscode.window.showInformationMessage('Only applied changes can be reverted.'); return; }
  const plan = state.history.revertPlan(id);
  const clean = plan.filter((p) => p.ok && !p.already);
  const conflicts = plan.filter((p) => p.conflict);
  if (conflicts.length) {
    const msg = `Later edits overlap this change in ${conflicts.map((c) => c.rel).join(', ')}. ` +
      (clean.length ? `Revert the other ${clean.length} file(s) only?` : 'Nothing can be reverted automatically.');
    const choice = clean.length ? await vscode.window.showWarningMessage(msg, { modal: true }, 'Revert clean files') : (vscode.window.showWarningMessage(msg), null);
    if (choice !== 'Revert clean files') return;
  }
  if (!clean.length) {
    state.history.update(id, { status: 'reverted', revertedAt: Date.now() });
    state.chat.post({ type: 'reverted', id, files: [] }); postHistory(); pushStatus();
    return;
  }
  const root = rootFolder();
  const befores = [];
  for (const c of clean) befores.push({ rel: c.rel, before: await readCurrent(path.join(root, c.rel)), after: c.text });
  await writeFiles(clean.map((c) => ({ rel: c.rel, text: c.text })));
  const git = state.git.ok ? state.git.recordStep('Revert: ' + entry.query, befores) : null;
  state.history.update(id, { status: conflicts.length ? 'partly reverted' : 'reverted', revertedAt: Date.now(), revertCommit: git && git.commit });
  if (state.lessons) state.lessons.stat(modelName(), 'reverted');
  askWhy(id, 'reverted');
  state.chat.post({ type: 'reverted', id, files: clean.map((c) => c.rel) });
  pushStatus();
  postHistory();
}

async function undoLast() {
  const last = lastApplied();
  if (!last) { vscode.window.showInformationMessage('Nothing to undo.'); return; }
  await revertEntry(last.id);
}

async function showDiff(id, rel) {
  const snap = state.history.snapshot(id);
  const f = snap && snap.files.find((x) => x.rel === rel);
  if (!f) return;
  const entry = state.history.get(id) || {};
  const kb = `${id}/before/${rel}`, ka = `${id}/after/${rel}`;
  state.provider.set(kb, f.before || '');
  state.provider.set(ka, f.after || '');
  const label = entry.status === 'applied' || entry.status === 'reverted' ? 'before ↔ after' : 'now ↔ proposal';
  await vscode.commands.executeCommand('vscode.diff', vscode.Uri.parse(`${SCHEME}:/${kb}`), vscode.Uri.parse(`${SCHEME}:/${ka}`), `${path.basename(rel)} · ${label}`, { preview: true });
}

function postHistory() {
  if (!state.history) return;
  state.chat.post({ type: 'history', items: state.history.list(150).map((e) => ({
    id: e.id, time: e.time, query: e.query, status: e.status, files: e.files || [], screen: e.screen ? e.screen.name : null,
    activeFile: e.activeFile, commit: e.commit ? e.commit.slice(0, 7) : null, branch: e.branch, ms: e.ms, error: e.error,
  })) });
}

// ---------------------------------------------------------------- screens
function getScreens() {
  if (!state.screens) state.screens = state.index ? findScreens(state.index) : [];
  return state.screens;
}

async function pickScreenQuick() {
  const screens = getScreens();
  if (!screens.length) { vscode.window.showInformationMessage('No screens found yet. Is the index built?'); return; }
  const pick = await vscode.window.showQuickPick(screens.map((s) => ({
    label: s.name, description: `${s.platform} · ${s.kind}${s.route ? ' · ' + s.route : ''}`, detail: s.file, s,
  })), { placeHolder: 'Which screen are you working on?', matchOnDescription: true, matchOnDetail: true });
  if (pick) { state.chat.post({ type: 'screenPicked', screen: pick.s }); vscode.commands.executeCommand('localpilot.chat.focus'); }
}



// ---------------------------------------------------------------- self-learning
// Signals -> lessons. See core/learning.js for what is stored where.
function modelName() { return cfg().get('model') || 'default'; }
function learningOn() { return !!state.lessons && cfg().get('learning') !== false; }

function learnFromRun(task, res, changedCount) {
  if (!state.lessons) return;
  const model = modelName(), L = state.lessons;
  const sig = res.signals || {};
  L.stat(model, 'requests');
  if (res.modelMs) { L.stat(model, 'modelMs', res.modelMs); L.stat(model, 'modelMsCount'); }
  if (sig.needRounds) L.stat(model, 'needRounds');
  if (sig.repaired) L.stat(model, 'repairs');
  if (!changedCount) L.stat(model, 'noChange');
  if (changedCount && !res.failures.length && !sig.repaired && !sig.needRounds) L.stat(model, 'cleanFirstTry');
  state.taskInfo.set(task.id, { query: task.query, errorText: task.errorText || null });
  if (!learningOn()) return;
  for (const key of detectHabits(res)) {
    const r = L.habit(model, key, (res.answer || '').slice(0, 400));
    if (r && r.isNew) announceLesson(r.lesson, task.id);
  }
}

function announceLesson(lesson, id) {
  state.chat.post({ type: 'lessonLearned', id, lesson });
  postLessons();
}

function diffOf(rel, a, b) { return unifiedDiff(rel, a || '', b || '').split('\n').slice(2).join('\n'); }

function onAppliedLearn(id, entry, actual) {
  if (!state.lessons) return;
  state.lessons.stat(modelName(), 'applied');
  const info = state.taskInfo.get(id) || {};
  // watch these files: if you correct them yourself soon after, that's a lesson
  for (const a of actual) state.watch.set(a.rel, { taskId: id, query: entry.query, before: a.before, after: a.after, time: Date.now() });
  // an error that got fixed: learn what caused it
  if (info.errorText && learningOn()) {
    state.lessons.stat(modelName(), 'fixed');
    const prev = [...state.history.entries].reverse().find((e) => e.id !== id && e.status === 'applied' && e.appliedAt <= (entry.appliedAt || Date.now()));
    const prevSnap = prev && state.history.snapshot(prev.id);
    state.reflectQueue.push({
      type: 'fixed-error', request: prev ? prev.query : entry.query, error: info.errorText,
      modelDiff: prevSnap ? prevSnap.files.map((f) => diffOf(f.rel, f.before, f.after)).join('\n') : '',
      fixDiff: actual.map((a) => diffOf(a.rel, a.before, a.after)).join('\n'), id,
    });
    setTimeout(runReflections, 50);
  }
}

const WHY = ['Wrong file or wrong place', 'Changed too much', "Doesn't match our code style", 'Would break something', 'Misunderstood the request'];
async function askWhy(id, type) {
  if (!learningOn() || cfg().get('askWhy') === false) return;
  const items = [...WHY.map((label) => ({ label })), { label: '$(edit) Other — type a reason…', other: true }, { label: "$(close) Skip — don't learn from this", skip: true }];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: `Why was this ${type}? LocalPilot learns from it so it won't happen again.` });
  if (!pick || pick.skip) return;
  let reason = pick.label;
  if (pick.other) { reason = await vscode.window.showInputBox({ prompt: 'What was wrong? (one line — becomes a lesson)' }); if (!reason) return; }
  const entry = state.history.get(id) || {};
  const snap = state.history.snapshot(id);
  state.reflectQueue.push({ type, request: entry.query || '', reason, modelDiff: snap ? snap.files.map((f) => diffOf(f.rel, f.before, f.after)).join('\n') : '', id });
  setTimeout(runReflections, 50);
}

function onSavedLearn(doc) {
  if (!state || !state.watch || state.selfWrites > 0 || !learningOn()) return;
  const root = rootFolder();
  const rel = path.relative(root, doc.uri.fsPath).split(path.sep).join('/');
  const w = state.watch.get(rel);
  if (!w) return;
  const now = doc.getText();
  if (Date.now() - w.time > 20 * 60 * 1000) { state.watch.delete(rel); return; }
  if (now === w.after) return;
  const userDiff = diffOf(rel, w.after, now);
  const changedLines = userDiff.split('\n').filter((l) => /^[+-]/.test(l)).length;
  state.watch.delete(rel);
  if (!changedLines || changedLines > 40) return; // a rewrite, not a correction
  state.reflectQueue.push({ type: 'corrected', request: w.query, modelDiff: diffOf(rel, w.before, w.after), userDiff, id: w.taskId });
  setTimeout(runReflections, 50);
}

/** One background model call per incident, only while nothing else is waiting for the model. */
async function runReflections() {
  if (state.reflecting || state.current || state.queue.length || state.planning || !state.reflectQueue.length) return;
  const inc = state.reflectQueue.shift();
  state.reflecting = true;
  try {
    const r = await makeLlm().chat(reflectionMessages(inc, cfg().get('noThink')), {});
    const rule = parseReflection(r.text);
    if (rule) {
      const res = state.lessons.add({ text: rule, scope: 'project', model: modelName(), kind: 'code', source: inc.type, example: [inc.reason, inc.error && inc.error.slice(-300)].filter(Boolean).join(' | ') });
      if (res) announceLesson(res.lesson, inc.id);
    } else state.log.appendLine('[learning] nothing specific to learn from ' + inc.type);
  } catch (e) { state.log.appendLine('[learning] reflection failed: ' + e.message); }
  finally { state.reflecting = false; setTimeout(runReflections, 50); setTimeout(processQueue, 0); }
}

function postLessons() {
  if (!state.lessons) return;
  const model = modelName();
  state.chat.post({ type: 'lessons', items: state.lessons.list(model).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)), card: state.lessons.scorecard(model), on: learningOn() });
}

async function promoteLesson(id) {
  const l = state.lessons.list(modelName()).find((x) => x.id === id);
  if (!l) return;
  const p = ensureSkillFile(rootFolder());
  let txt = fs.readFileSync(p, 'utf8');
  if (!/^## Learned rules/m.test(txt)) txt = txt.replace(/\s*$/, '\n\n## Learned rules\n');
  txt = txt.replace(/\s*$/, `\n- ${l.text}\n`);
  fs.writeFileSync(p, txt);
  state.lessons.update(id, { active: false, promoted: true }, modelName()); // now in the rules file, don't send twice
  postLessons(); pushStatus();
  vscode.window.showInformationMessage(`Moved to ${SKILL_FILE} (Learned rules). Commit it to share with your team.`);
}

// ---------------------------------------------------------------- plan mode
// "Build a favourites screen" -> the model writes an editable plan of small steps; each step is then
// queued as a normal task (with the plan + earlier steps' files as context). Steps run one at a time:
// a step waits for your Apply (or is applied automatically), optionally followed by a build check
// that gets one automatic fix attempt. Plans live in .localpilot/plans/<id>.json.
const { buildPlanMessages, parsePlan, stepInstructions } = require('./core/planner');

function plansDir() { return path.join(rootFolder(), '.localpilot', 'plans'); }
function savePlan(p) { fs.mkdirSync(plansDir(), { recursive: true }); p.updatedAt = Date.now(); fs.writeFileSync(path.join(plansDir(), p.id + '.json'), JSON.stringify(p, null, 1)); }
function loadPlan(id) { try { return JSON.parse(fs.readFileSync(path.join(plansDir(), id.replace(/[^\w-]/g, '') + '.json'), 'utf8')); } catch { return null; } }
function postPlan(p) { state.chat.post({ type: 'planState', plan: p, running: !!(state.planRun && state.planRun.planId === p.id) }); }
function planLabel(ref) {
  const p = loadPlan(ref.planId);
  if (!p) return 'plan';
  const live = p.steps.filter((s) => s.enabled !== false);
  const n = live.findIndex((s) => s.id === ref.stepId) + 1;
  return `Plan step ${n}/${live.length}${ref.fix ? ' · fix' : ''}`;
}

async function makePlan(text) {
  if (!state.index) return;
  const id = 'plan' + Date.now().toString(36);
  state.chat.post({ type: 'planStart', id, request: text });
  await vscode.workspace.saveAll(false);
  if (pendingFiles.size) { clearTimeout(reindexTimer); flushReindex(); }
  const llm = makeLlm();
  const messages = buildPlanMessages(state.index, text, { screens: getScreens(), noThink: cfg().get('noThink'), skill: cfg().get('useSkill') === false ? null : currentSkill() });
  if (learningOn()) messages[0].content += lessonsBlock(state.lessons.relevant(modelName(), text, [], cfg().get('lessonTokens') || 500));
  const abort = new AbortController();
  state.planning = abort; pushStatus();
  try {
    const t0 = Date.now();
    const r = await llm.chat(messages, { onToken: (t) => state.chat.post({ type: 'planToken', id, text: t }), signal: abort.signal });
    const plan = parsePlan(r.text, state.index);
    if (!plan) throw new Error('The model did not return a plan I could read. Try again, or describe the feature in a bit more detail.');
    Object.assign(plan, { id, request: text, createdAt: Date.now(), status: 'draft', ms: Date.now() - t0 });
    plan.steps.forEach((s) => { s.status = 'todo'; });
    savePlan(plan);
    postPlan(plan);
  } catch (e) {
    state.chat.post({ type: 'planError', id, text: e.message, hint: hintFor(e) });
  } finally { state.planning = null; pushStatus(); }
}

function filesFromAppliedSteps(plan) {
  const out = [];
  for (const s of plan.steps) {
    if (s.status !== 'applied' || !s.taskIds) continue;
    for (const tid of s.taskIds) { const snap = state.history.snapshot(tid); if (snap) for (const f of snap.files) if (!out.includes(f.rel)) out.push(f.rel); }
  }
  return out;
}

function startPlan(planId, opts) {
  const plan = loadPlan(planId);
  if (!plan) return;
  if (state.planRun && state.planRun.planId !== planId) { vscode.window.showWarningMessage('Another plan is running. Pause it first.'); return; }
  const checkCommand = cfg().get('checkCommand');
  if (opts.check && !checkCommand) vscode.window.showInformationMessage('No "LocalPilot: Check Command" set — running without a build check. Example: npx tsc --noEmit, ./gradlew compileDebugKotlin, ./run.sh --check');
  state.planRun = { planId, autoApply: opts.autoApply, check: opts.check && !!checkCommand, checkCommand };
  plan.status = 'running'; plan.autoApply = opts.autoApply; plan.check = state.planRun.check; plan.error = '';
  savePlan(plan);
  postPlan(plan);
  runNextStep();
}

function pausePlan(reason) {
  const run = state.planRun;
  if (!run) return;
  const plan = loadPlan(run.planId);
  state.planRun = null;
  if (plan) { plan.status = 'paused'; plan.error = reason || ''; savePlan(plan); postPlan(plan); }
  if (reason && reason !== 'Paused by you') vscode.window.showWarningMessage('LocalPilot plan paused: ' + reason);
}

function runNextStep() {
  const run = state.planRun;
  if (!run) return;
  const plan = loadPlan(run.planId);
  if (!plan) { state.planRun = null; return; }
  const step = plan.steps.find((s) => s.enabled !== false && !['applied', 'skipped'].includes(s.status));
  if (!step) {
    plan.status = 'done'; savePlan(plan); state.planRun = null; postPlan(plan);
    vscode.window.showInformationMessage(`LocalPilot: plan finished — ${plan.steps.filter((s) => s.status === 'applied').length} steps applied.`);
    return;
  }
  queueStep(plan, step, null);
}

function queueStep(plan, step, errorText) {
  const done = new Set(plan.steps.filter((s) => s.status === 'applied').map((s) => s.id));
  const existing = step.files.map((f) => state.index.resolvePath(f.path)).filter(Boolean);
  const pinned = [...new Set([...existing, ...filesFromAppliedSteps(plan)])].slice(0, 6);
  const extra = stepInstructions(plan, step, done) + (errorText ? '\n\nThe build check failed after this step. Fix the errors shown in the run output.' : '');
  const id = enqueue(errorText ? `Fix build errors after: ${step.title}` : step.title, {
    useEditor: false, pinned, extraInstructions: extra, errorText: errorText || null,
    plan: { planId: plan.id, stepId: step.id, fix: !!errorText },
  });
  if (!id) return;
  state.planTasks.set(id, { planId: plan.id, stepId: step.id, fix: !!errorText });
  step.status = 'running'; step.taskIds = [...(step.taskIds || []), id];
  savePlan(plan); postPlan(plan);
}

function setStep(planId, stepId, patch) {
  const plan = loadPlan(planId);
  if (!plan) return null;
  const step = plan.steps.find((s) => s.id === stepId);
  if (step) Object.assign(step, patch);
  savePlan(plan); postPlan(plan);
  return { plan, step };
}

async function planTaskDone(task, hasChanges, error) {
  const ref = state.planTasks.get(task.id);
  if (!ref) return;
  if (!hasChanges) {
    setStep(ref.planId, ref.stepId, { status: 'failed', error: error || 'No change proposed' });
    if (state.planRun && state.planRun.planId === ref.planId) pausePlan(`step "${task.query}" produced no usable change — edit it, then Retry or Skip`);
    return;
  }
  setStep(ref.planId, ref.stepId, { status: 'review' });
  if (state.planRun && state.planRun.planId === ref.planId && state.planRun.autoApply) await applyProposal(task.id, false);
}

function runCheck(cmd) {
  return new Promise((resolve) => {
    const { exec } = require('child_process');
    state.chat.post({ type: 'runStart', command: '[check] ' + cmd });
    exec(cmd, { cwd: path.join(rootFolder(), cfg().get('runCwd') || ''), timeout: 300000, maxBuffer: 8 * 1024 * 1024, shell: process.env.SHELL || (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh') }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      state.chat.post({ type: 'runOutput', text: out.slice(-6000) });
      state.chat.post({ type: 'runExit', code: err ? (err.code || 1) : 0, hasErrors: !!err });
      resolve({ ok: !err, output: out });
    });
  });
}

async function planStepApplied(taskId, ref) {
  const run = state.planRun;
  const r = setStep(ref.planId, ref.stepId, { status: 'checking' });
  if (!r) return;
  if (!run || run.planId !== ref.planId) { setStep(ref.planId, ref.stepId, { status: 'applied' }); return; }
  if (run.check) {
    const c = await runCheck(run.checkCommand);
    if (!c.ok) {
      const fixes = (r.step.taskIds || []).filter((t) => state.planTasks.get(t) && state.planTasks.get(t).fix).length;
      if (fixes >= 1) { setStep(ref.planId, ref.stepId, { status: 'failed', error: 'Build check still failing' }); pausePlan('build check still fails after one automatic fix — look at the run log'); return; }
      setStep(ref.planId, ref.stepId, { status: 'fixing' });
      queueStep(r.plan, r.step, c.output.slice(-3000));
      return;
    }
  }
  setStep(ref.planId, ref.stepId, { status: 'applied' });
  runNextStep();
}

function planStepRejected(taskId) {
  const ref = state.planTasks.get(taskId);
  setStep(ref.planId, ref.stepId, { status: 'rejected' });
  if (state.planRun && state.planRun.planId === ref.planId) pausePlan('you rejected a step — edit it and Retry, or Skip it');
}

function skipStep(planId, stepId) {
  setStep(planId, stepId, { status: 'skipped' });
  if (state.planRun && state.planRun.planId === planId) runNextStep();
}

function retryStep(planId, stepId) {
  const r = setStep(planId, stepId, { status: 'todo', error: '' });
  if (!r) return;
  if (!state.planRun) startPlan(planId, { autoApply: !!r.plan.autoApply, check: !!r.plan.check });
}

// ---------------------------------------------------------------- run loop
async function ensureRunCommand() { return cfg().get('runCommand') || setRunCommand(); }

async function setRunCommand() {
  const root = rootFolder();
  const sugg = root ? suggestRunCommands(root) : [];
  const items = [...sugg.map((s) => ({ label: s.label, detail: s.command })), { label: '$(edit) Type a command…', detail: '' }];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'How do you build & run this app?' });
  if (!pick) return null;
  const cmd = await vscode.window.showInputBox({ prompt: 'Run command (runs in a login shell in the workspace folder)', value: pick.detail || cfg().get('runCommand') || '' });
  if (!cmd) return null;
  await cfg().update('runCommand', cmd, vscode.ConfigurationTarget.Workspace);
  pushStatus();
  return cmd;
}

async function runApp() {
  const cmd = await ensureRunCommand();
  if (!cmd) return;
  const cwd = path.join(rootFolder(), cfg().get('runCwd') || '');
  state.runOut.clear();
  state.runOut.appendLine(`$ ${cmd}\n`);
  state.chat.post({ type: 'runStart', command: cmd });
  await state.runner.start(cmd, cwd);
  pushStatus();
}

function setupRunner() {
  let buf = '', timer = null;
  state.runner.on('output', (t) => {
    state.runOut.append(t);
    buf += t;
    if (!timer) timer = setTimeout(() => { state.chat.post({ type: 'runOutput', text: buf }); buf = ''; timer = null; }, 200);
  });
  state.runner.on('exit', (code, sig) => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (buf) { state.chat.post({ type: 'runOutput', text: buf }); buf = ''; }
    state.chat.post({ type: 'runExit', code, signal: sig, hasErrors: state.runner.hasErrors() });
    pushStatus();
  });
}

function fixLastError() {
  const text = state.runner.errorExcerpt();
  if (!text.trim()) { vscode.window.showInformationMessage('No run output yet. Run the app first.'); return; }
  enqueue('Fix the error shown in the run output.', { errorText: text, useEditor: false });
}

// ---------------------------------------------------------------- messages from the panel
async function onMessage(m) {
  switch (m.type) {
    case 'ask':
      if (!state.queue.length && !state.current) state.queueStartedAt = Date.now();
      else if (!state.queueStartedAt) state.queueStartedAt = Date.now();
      for (const q of (m.batch ? m.text.split(/\n+/).map((x) => x.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()).filter(Boolean) : [m.text])) {
        enqueue(q, { useEditor: m.useEditor !== false, screen: m.screen || null });
      }
      return;
    case 'cancel': if (state.current) state.current.abort.abort(); if (state.planning) state.planning.abort(); return;
    case 'queueRemove': return removeQueued(m.id);
    case 'queuePause': state.paused = !state.paused; pushStatus(); if (!state.paused) processQueue(); return;
    case 'queueClear': for (const t of [...state.queue]) removeQueued(t.id); return;
    case 'apply': return applyProposal(m.id, !!m.run);
    case 'reject':
      state.history.update(m.id, { status: 'rejected' }); state.chat.post({ type: 'rejected', id: m.id }); postHistory();
      if (state.lessons) state.lessons.stat(modelName(), 'rejected');
      askWhy(m.id, 'rejected');
      if (state.planTasks.has(m.id)) planStepRejected(m.id);
      return;
    case 'plan': return makePlan(m.text);
    case 'planSave': { const p = loadPlan(m.plan.id); if (p) { p.goal = m.plan.goal; p.steps = m.plan.steps.map((st) => ({ ...(p.steps.find((x) => x.id === st.id) || {}), ...st })); savePlan(p); } return; } // no echo: keeps focus in the editor fields
    case 'planRun': return startPlan(m.planId, { autoApply: !!m.autoApply, check: !!m.check });
    case 'planPause': return pausePlan('Paused by you');
    case 'planSkip': return skipStep(m.planId, m.stepId);
    case 'planRetry': return retryStep(m.planId, m.stepId);
    case 'planDiscard': { const p = loadPlan(m.planId); if (p) { p.status = 'discarded'; savePlan(p); postPlan(p); } if (state.planRun && state.planRun.planId === m.planId) state.planRun = null; return; }
    case 'diff': return showDiff(m.id, m.file);
    case 'revert': return revertEntry(m.id);
    case 'rerun': {
      const e = state.history.get(m.id);
      if (e) enqueue(e.query, { activeFile: e.activeFile || undefined, useEditor: !!e.activeFile, screen: e.screen || null });
      return;
    }
    case 'historyDelete': state.history.remove(m.id); postHistory(); return;
    case 'getHistory': return postHistory();
    case 'getScreens': state.chat.post({ type: 'screens', screens: getScreens() }); return;
    case 'open': {
      const doc = await vscode.workspace.openTextDocument(path.join(rootFolder(), m.file));
      const ed = await vscode.window.showTextDocument(doc);
      if (m.line) { const p = new vscode.Position(m.line - 1, 0); ed.selection = new vscode.Selection(p, p); ed.revealRange(new vscode.Range(p, p), vscode.TextEditorRevealType.InCenter); }
      return;
    }
    case 'run': return runApp();
    case 'stop': await state.runner.stop(); pushStatus(); return;
    case 'fix': return fixLastError();
    case 'reindex': return buildIndex(true);
    case 'undo': return undoLast();
    case 'newChat': if (state.agent) state.agent.resetHistory(); return;
    case 'setRun': return setRunCommand();
    case 'ping': return testConnection();
    case 'showRunLog': state.runOut.show(true); return;
    case 'gitLog': return showGitLog();
    case 'settings': return vscode.commands.executeCommand('workbench.action.openSettings', 'localPilot');
    case 'skill': return openSkill();
    case 'getLessons': return postLessons();
    case 'lessonUpdate': state.lessons.update(m.id, m.patch, modelName()); return postLessons();
    case 'lessonDelete': state.lessons.remove(m.id, modelName()); return postLessons();
    case 'lessonAdd': { const r = state.lessons.add({ text: m.text, scope: m.scope || 'project', model: modelName(), source: 'manual' }); if (r) state.lessons.update(r.lesson.id, { pinned: true }, modelName()); return postLessons(); }
    case 'lessonPromote': return promoteLesson(m.id);
    case 'ready': pushStatus(); postHistory(); postLessons(); return;
  }
}

async function showGitLog() {
  if (!state.git.ok) { vscode.window.showInformationMessage('Git safety net is off: ' + state.git.reason + '. History-panel revert still works.'); return; }
  const steps = state.git.log(30);
  state.log.clear();
  state.log.appendLine(`Steps on ${state.git.shadowName()} (your branch is untouched):\n`);
  for (const s of steps) state.log.appendLine(`${s.sha.slice(0, 7)}  ${new Date(s.time).toLocaleString()}  ${s.subject}`);
  state.log.appendLine(`\nInspect:  git log -p ${state.git.shadowName()}\nRestore a file from a step:  git checkout <sha> -- path/to/File`);
  state.log.show(true);
}

async function testConnection() {
  const llm = makeLlm();
  try {
    const r = await llm.ping();
    const model = cfg().get('model');
    const found = !r.models.length || r.models.includes(model);
    state.chat.post({ type: 'info', text: `Connected (${r.style} API). Models: ${r.models.join(', ') || '(server did not list)'}${found ? '' : `\n⚠ "${model}" is not in that list — set LocalPilot: Model to one of them.`}` });
    if (!found && r.models.length) {
      const pick = await vscode.window.showQuickPick(r.models, { placeHolder: `"${model}" not found on the server. Pick the model to use:` });
      if (pick) { await cfg().update('model', pick, vscode.ConfigurationTarget.Global); pushStatus(); }
    }
  } catch (e) {
    state.chat.post({ type: 'error', text: 'Connection failed: ' + e.message, hint: hintFor(e) });
  }
}

// ---------------------------------------------------------------- activate
function activate(context) {
  const root = rootFolder();
  state = {
    index: root ? new CodeIndex(root, { walk: { exclude: cfg().get('exclude') || [] } }) : null,
    history: root ? new History(root) : null,
    git: root ? new GitSafe(root) : { ok: false, reason: 'no folder' },
    agent: null, current: null, queue: [], paused: false, planTasks: new Map(), planRun: null, planning: null,
    lessons: root ? new LessonStore(root, (context.globalStorageUri && context.globalStorageUri.fsPath) || path.join(require('os').homedir(), '.localpilot')) : null,
    taskInfo: new Map(), watch: new Map(), reflectQueue: [], reflecting: false, selfWrites: 0, indexing: false, embedding: null, screens: null,
    runner: new Runner(),
    log: vscode.window.createOutputChannel('LocalPilot'),
    runOut: vscode.window.createOutputChannel('LocalPilot Run'),
    provider: new ProposedProvider(),
    statusItem: vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50),
  };
  state.chat = new ChatView(context);
  state.statusItem.command = 'localpilot.focus';
  state.statusItem.show();
  setupRunner();

  const ask = (q) => enqueue(q);
  context.subscriptions.push(
    state.log, state.runOut, state.statusItem,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, state.provider),
    vscode.window.registerWebviewViewProvider('localpilot.chat', state.chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('localpilot.focus', () => vscode.commands.executeCommand('localpilot.chat.focus')),
    vscode.commands.registerCommand('localpilot.askSelection', async () => {
      await vscode.commands.executeCommand('localpilot.chat.focus');
      const q = await vscode.window.showInputBox({ prompt: 'What should LocalPilot do with the selected code?' });
      if (q) ask(q);
    }),
    vscode.commands.registerCommand('localpilot.pickScreen', pickScreenQuick),
    vscode.commands.registerCommand('localpilot.reindex', () => buildIndex(true)),
    vscode.commands.registerCommand('localpilot.run', runApp),
    vscode.commands.registerCommand('localpilot.stop', async () => { await state.runner.stop(); pushStatus(); }),
    vscode.commands.registerCommand('localpilot.fix', fixLastError),
    vscode.commands.registerCommand('localpilot.setRunCommand', setRunCommand),
    vscode.commands.registerCommand('localpilot.testConnection', async () => { await vscode.commands.executeCommand('localpilot.chat.focus'); testConnection(); }),
    vscode.commands.registerCommand('localpilot.undoLast', undoLast),
    vscode.commands.registerCommand('localpilot.showSteps', showGitLog),
    vscode.commands.registerCommand('localpilot.editSkill', openSkill),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('localPilot')) pushStatus(); }),
    vscode.workspace.onDidSaveTextDocument((d) => { if (path.basename(d.uri.fsPath) === SKILL_FILE) pushStatus(); onSavedLearn(d); }),
    { dispose: () => { state.runner.stop(); if (state.embedding) state.embedding.cancelled = true; } },
  );

  if (state.index) {
    const w = vscode.workspace.createFileSystemWatcher('**/*');
    w.onDidChange(scheduleReindex); w.onDidCreate(scheduleReindex); w.onDidDelete(scheduleReindex);
    context.subscriptions.push(w);
    state.index.load();
    setTimeout(() => buildIndex(false), 300);
  }
}

function deactivate() { if (state) return state.runner.stop(); }

module.exports = { activate, deactivate };
