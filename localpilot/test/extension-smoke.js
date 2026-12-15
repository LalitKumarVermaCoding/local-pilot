'use strict';
// Loads extension.js against a small fake `vscode` API and drives the chat panel like a user:
// ask -> stream -> diff -> Apply & Run -> run output -> Fix error -> Undo.
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMock } = require('./mock-llm');

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lpx-'));
fs.cpSync(path.join(__dirname, 'sample'), repo, { recursive: true });
{ const g = (...a) => require('child_process').execFileSync('git', a, { cwd: repo }); g('init', '-q', '-b', 'main'); g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'); }

const settings = { learning: false, askWhy: false, contextTokens: 3000, noThink: true, exclude: [], autoApply: false, runAfterApply: false, temperature: 0.1, maxTokens: 512, timeoutSec: 30, headers: {}, extraBody: {}, apiStyle: 'auto', embeddingModel: '', runCwd: '' };
const posted = [];
let msgHandler = null;
const commands = {};
const docs = [];

class EventEmitter { constructor() { this.l = []; this.event = (f) => { this.l.push(f); return { dispose() {} }; }; } fire(x) { this.l.forEach((f) => f(x)); } }
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range { constructor(a, b) { this.start = a; this.end = b; } }
class Selection extends Range { constructor(a, b) { super(a, b); this.isEmpty = a.line === b.line && a.character === b.character; } }
const Uri = {
  file: (p) => ({ scheme: 'file', fsPath: p, path: p, toString: () => 'file://' + p }),
  parse: (s) => { const [scheme, rest] = s.split(/:(.*)/); return { scheme, path: rest, fsPath: rest, toString: () => s }; },
  joinPath: (u, ...p) => Uri.file(path.join(u.fsPath, ...p)),
};
function makeDoc(p) {
  let text = fs.readFileSync(p, 'utf8');
  const d = {
    uri: Uri.file(p), isClosed: false,
    getText: () => text,
    get lineCount() { return text.split('\n').length; },
    positionAt: (off) => { const pre = text.slice(0, off).split('\n'); return new Position(pre.length - 1, pre[pre.length - 1].length); },
    offsetAt: (pos) => { const ls = text.split('\n'); let o = 0; for (let i = 0; i < pos.line; i++) o += ls[i].length + 1; return o + pos.character; },
    _set: (t) => { text = t; },
    save: async () => { fs.writeFileSync(p, text); return true; },
  };
  docs.push(d);
  return d;
}
class WorkspaceEdit {
  constructor() { this.ops = []; }
  replace(uri, range, text) { this.ops.push({ k: 'replace', uri, range, text }); }
  insert(uri, pos, text) { this.ops.push({ k: 'insert', uri, pos, text }); }
  createFile(uri) { this.ops.push({ k: 'create', uri }); }
  deleteFile(uri) { this.ops.push({ k: 'delete', uri }); }
}
const vscode = {
  EventEmitter, Position, Range, Selection, Uri, WorkspaceEdit,
  StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1, Workspace: 2 }, TextEditorRevealType: { InCenter: 2 },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(repo) }],
    getConfiguration: () => ({ get: (k) => settings[k], update: async (k, v) => { settings[k] = v; } }),
    saveAll: async () => true,
    get textDocuments() { return docs; },
    openTextDocument: async (p) => docs.find((d) => d.uri.fsPath === (p.fsPath || p)) || makeDoc(p.fsPath || p),
    applyEdit: async (e) => {
      for (const op of e.ops) {
        const p = op.uri.fsPath;
        if (op.k === 'create') { fs.mkdirSync(path.dirname(p), { recursive: true }); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); continue; }
        if (op.k === 'delete') { fs.rmSync(p, { force: true }); continue; }
        const d = await vscode.workspace.openTextDocument(p);
        const t = d.getText();
        if (op.k === 'replace') d._set(t.slice(0, d.offsetAt(op.range.start)) + op.text + t.slice(d.offsetAt(op.range.end)));
        else d._set(t.slice(0, d.offsetAt(op.pos)) + op.text + t.slice(d.offsetAt(op.pos)));
      }
      return true;
    },
    createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
    registerTextDocumentContentProvider: (s, p) => { vscode._provider = p; return { dispose() {} }; },
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidSaveTextDocument: (h) => { vscode._onSave = h; return { dispose() {} }; },
  },
  window: {
    activeTextEditor: null,
    createOutputChannel: () => ({ appendLine() {}, append() {}, clear() {}, show() {}, dispose() {} }),
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    registerWebviewViewProvider: (id, p) => { vscode._chat = p; return { dispose() {} }; },
    showErrorMessage: (m) => { console.log('    [error toast] ' + m); },
    showWarningMessage: async (m) => { console.log('    [warn toast] ' + m); return undefined; },
    showInformationMessage: async () => undefined,
    showTextDocument: async (d) => ({ document: d, revealRange() {}, selection: null }),
    showQuickPick: async (items) => items[0],
    showInputBox: async (o) => o.value,
  },
  commands: {
    registerCommand: (id, f) => { commands[id] = f; return { dispose() {} }; },
    executeCommand: async (id, ...a) => { if (commands[id]) return commands[id](...a); vscode._executed = [id, ...a]; },
  },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'vscode' ? 'vscode' : origResolve.call(this, req, ...rest); };
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscode };

const waitFor = async (pred, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const r = posted.find(pred); if (r) return r; await new Promise((x) => setTimeout(x, 20)); } throw new Error('timeout waiting for message'); };

(async () => {
  const mock = await createMock();
  settings.baseUrl = `http://127.0.0.1:${mock.port}/v1`;
  settings.model = 'qwen2.5-coder-7b';
  const ext = require('../extension');
  const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpg-'));
  const ctx = { subscriptions: [], extensionUri: Uri.file(path.join(__dirname, '..')), extensionPath: path.join(__dirname, '..'), globalStorageUri: Uri.file(globalDir) };
  ext.activate(ctx);
  const view = {
    webview: { options: {}, cspSource: 'vscode-resource:', html: '', asWebviewUri: (u) => u, postMessage: (m) => { posted.push(m); return true; }, onDidReceiveMessage: (h) => { msgHandler = h; } },
    onDidDispose() {},
  };
  vscode._chat.resolveWebviewView(view);
  assert.ok(view.webview.html.includes('nonce-') && !view.webview.html.includes('{{'), 'html template filled');
  await waitFor((m) => m.type === 'state' && m.files >= 8);
  console.log('  ✔ activates, renders panel, indexes workspace');

  // user has LoginScreen.kt open
  const kt = path.join(repo, 'android/app/src/main/java/com/demo/ui/LoginScreen.kt');
  const d = await vscode.workspace.openTextDocument(kt);
  vscode.window.activeTextEditor = { document: d, selection: new Selection(new Position(0, 0), new Position(0, 0)) };

  mock.state.queue.push('Making the login button blue.\n\nandroid/app/src/main/java/com/demo/ui/LoginScreen.kt\n<<<<<<< SEARCH\n            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF333333))\n=======\n            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E66F5))\n>>>>>>> REPLACE');
  await msgHandler({ type: 'ask', text: 'make the login button blue' });
  const q1 = await waitFor((m) => m.type === 'turnQueued');
  assert.strictEqual(q1.activeFile, 'android/app/src/main/java/com/demo/ui/LoginScreen.kt');
  await waitFor((m) => m.type === 'turnRunning' && m.id === q1.id);
  const ctxMsg = await waitFor((m) => m.type === 'context');
  assert.strictEqual(ctxMsg.reasons[0].file, 'android/app/src/main/java/com/demo/ui/LoginScreen.kt');
  const done = await waitFor((m) => m.type === 'turnDone');
  assert.strictEqual(done.files.length, 1);
  console.log('  ✔ ask → queued → running → proposal (+' + done.files[0].add + ' −' + done.files[0].del + ')');

  await msgHandler({ type: 'diff', id: done.id, file: done.files[0].rel });
  assert.strictEqual(vscode._executed[0], 'vscode.diff');
  assert.ok(vscode._provider.provideTextDocumentContent(vscode._executed[2]).includes('0xFF1E66F5'));
  console.log('  ✔ diff view shows proposed content');

  settings.runCommand = 'echo "BUILD OK"; echo "LoginScreen.kt:21: error: Unresolved reference: foo" >&2; exit 1';
  await msgHandler({ type: 'apply', id: done.id, run: true });
  assert.ok(fs.readFileSync(kt, 'utf8').includes('Color(0xFF1E66F5)'), 'file changed on disk');
  const applied = await waitFor((m) => m.type === 'applied');
  assert.ok(applied.commit && applied.branch === 'localpilot/main', JSON.stringify(applied));
  const g = (...a) => require('child_process').execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  assert.ok(g('log', '-1', '--format=%s', 'localpilot/main').includes('LocalPilot: make the login button blue'));
  assert.strictEqual(g('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  const exit = await waitFor((m) => m.type === 'runExit');
  assert.strictEqual(exit.code, 1); assert.ok(exit.hasErrors);
  console.log('  ✔ Apply & Run: file written, git step ' + applied.commit + ' on localpilot/main (main untouched), app ran');

  // ---- task queue: 3 changes in one go (one per line), they run one by one
  posted.length = 0;
  mock.state.queue.length = 0;
  mock.state.queue.push(
    'web/src/theme.js\n<<<<<<< SEARCH\n  primary: \'#6200ee\',\n=======\n  primary: \'#0057ff\',\n>>>>>>> REPLACE',
    'web/src/theme.js\n<<<<<<< SEARCH\n  text: \'#111111\',\n=======\n  text: \'#222222\',\n>>>>>>> REPLACE',
    'ios/Demo/ProfileView.swift\n<<<<<<< SEARCH\n        Text(name).font(.title)\n=======\n        Text(name).font(.title).bold()\n>>>>>>> REPLACE');
  await msgHandler({ type: 'ask', batch: true, text: '1. primary colour blue\n2. darker body text\n- bold profile name', useEditor: false });
  const queued = posted.filter((m) => m.type === 'turnQueued');
  assert.strictEqual(queued.length, 3);
  assert.deepStrictEqual(queued.map((q) => q.query), ['primary colour blue', 'darker body text', 'bold profile name']);
  const doneAll = [];
  for (const q of queued) doneAll.push(await waitFor((m) => m.type === 'turnDone' && m.id === q.id, 15000));
  const order = posted.filter((m) => m.type === 'turnRunning' || m.type === 'turnDone').map((m) => m.type[4]);
  assert.strictEqual(order.join(''), 'RDRDRD', 'one at a time: ' + order.join(''));
  console.log('  ✔ queue: 3 tasks from one message ran strictly one after another');

  // apply all three (two touch the same file: second is re-applied onto the new text)
  for (const dn of doneAll) { await msgHandler({ type: 'apply', id: dn.id }); }
  const theme = fs.readFileSync(path.join(repo, 'web/src/theme.js'), 'utf8');
  assert.ok(theme.includes('#0057ff') && theme.includes('#222222'), theme);
  console.log('  ✔ queued proposals on the same file all apply cleanly');

  // ---- history: list, revert an OLD step (primary colour) while later step stays
  posted.length = 0;
  await msgHandler({ type: 'getHistory' });
  const hist = await waitFor((m) => m.type === 'history');
  assert.ok(hist.items.length >= 4 && hist.items.every((h) => h.status === 'applied'), JSON.stringify(hist.items.map((h) => h.status)));
  await msgHandler({ type: 'revert', id: doneAll[0].id });
  const theme2 = fs.readFileSync(path.join(repo, 'web/src/theme.js'), 'utf8');
  assert.ok(theme2.includes('#6200ee') && theme2.includes('#222222'), theme2);
  assert.ok(g('log', '-1', '--format=%s', 'localpilot/main').startsWith('LocalPilot: Revert: primary colour blue'));
  console.log('  ✔ history: reverted step 2 of 4 only; later step kept; revert recorded in git');

  // history diff + re-run
  await msgHandler({ type: 'diff', id: doneAll[1].id, file: 'web/src/theme.js' });
  assert.ok(vscode._provider.provideTextDocumentContent(vscode._executed[2]).includes('#222222'));
  mock.state.queue.push('No change needed.');
  posted.length = 0;
  await msgHandler({ type: 'rerun', id: doneAll[2].id });
  const rq = await waitFor((m) => m.type === 'turnQueued');
  assert.strictEqual(rq.query, 'bold profile name');
  await waitFor((m) => m.type === 'turnDone');
  console.log('  ✔ history: diff of an old step, re-run');

  // ---- remove a queued task + pause
  posted.length = 0;
  await msgHandler({ type: 'queuePause' });
  await msgHandler({ type: 'ask', text: 'task A', useEditor: false });
  await msgHandler({ type: 'ask', text: 'task B', useEditor: false });
  const qa = posted.filter((m) => m.type === 'turnQueued');
  await msgHandler({ type: 'queueRemove', id: qa[0].id });
  assert.ok(posted.some((m) => m.type === 'turnRemoved' && m.id === qa[0].id));
  mock.state.queue.push('ok');
  await msgHandler({ type: 'queuePause' });
  await waitFor((m) => m.type === 'turnDone' && m.id === qa[1].id);
  assert.ok(!posted.some((m) => m.type === 'turnRunning' && m.id === qa[0].id));
  console.log('  ✔ queue: pause, remove a waiting task, resume');

  // ---- screen picker
  posted.length = 0;
  await msgHandler({ type: 'getScreens' });
  const sc = await waitFor((m) => m.type === 'screens');
  const settingsVc = sc.screens.find((x) => x.name === 'SettingsViewController');
  assert.ok(settingsVc && sc.screens.some((x) => x.name === 'MainActivity'));
  mock.state.queue.push('No change.');
  await msgHandler({ type: 'ask', text: 'make the title bigger', screen: settingsVc, useEditor: true });
  const sctx = await waitFor((m) => m.type === 'context');
  assert.strictEqual(sctx.reasons[0].file, 'ios/Demo/SettingsViewController.swift');
  await waitFor((m) => m.type === 'turnDone');
  console.log('  ✔ screen picker: ' + sc.screens.length + ' screens; picked screen drives the context');

  // ---- fix error + undo last
  mock.state.queue.push('Nothing to change.');
  posted.length = 0;
  await msgHandler({ type: 'fix' });
  const fixQ = await waitFor((m) => m.type === 'turnQueued');
  assert.ok(fixQ.hasError);
  const fixCtx = await waitFor((m) => m.type === 'context');
  assert.ok(fixCtx.reasons.some((r) => /error at/.test(r.why)), JSON.stringify(fixCtx.reasons));
  await waitFor((m) => m.type === 'turnDone');
  console.log('  ✔ Fix error: run errors + failing file go to the model');

  await msgHandler({ type: 'undo' }); // last applied = ProfileView bold
  assert.ok(!fs.readFileSync(path.join(repo, 'ios/Demo/ProfileView.swift'), 'utf8').includes('.bold()'));
  console.log('  ✔ ↶ reverts the last applied change');

  posted.length = 0;
  settings.baseUrl = 'http://127.0.0.1:1/v1';
  await msgHandler({ type: 'ask', text: 'anything' });
  const err = await waitFor((m) => m.type === 'turnError');
  assert.ok(/Nothing is listening/.test(err.hint), err.hint);
  console.log('  ✔ friendly error when the model server is down');

  settings.baseUrl = `http://127.0.0.1:${mock.port}/v1`;
  posted.length = 0;
  await msgHandler({ type: 'ping' });
  const info = await waitFor((m) => m.type === 'info');
  assert.ok(info.text.includes('qwen2.5-coder-7b'));
  console.log('  ✔ Test connection lists server models');

  // history survives a restart
  const { History } = require('../core/history');
  assert.ok(new History(repo).entries.length >= 9);
  console.log('  ✔ history persisted in .localpilot/');


  // ---- plan mode: manual review
  posted.length = 0; mock.state.queue.length = 0;
  mock.state.queue.push(
    '{"goal":"Favourite button on the home screen","steps":[' +
      '{"title":"Use the FavButton on HomeScreen","details":"import and render next to the greeting","files":[{"path":"web/src/screens/HomeScreen.jsx","action":"modify"},{"path":"web/src/components/FavButton.jsx","action":"modify"}]},' +
      '{"title":"Create FavButton component","details":"heart toggle button","files":[{"path":"web/src/components/FavButton.jsx","action":"create"}]}]}',
    'web/src/components/FavButton.jsx\n<<<<<<< SEARCH\n=======\nexport function FavButton({ on, onToggle }) {\n  return <button onClick={onToggle}>{on ? \'♥\' : \'♡\'}</button>;\n}\n>>>>>>> REPLACE',
    'web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\nimport { colors } from \'../theme\';\n=======\nimport { colors } from \'../theme\';\nimport { FavButton } from \'../components/FavButton\';\n>>>>>>> REPLACE\n\nweb/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <h2>Hello {user.name}</h2>\n=======\n      <h2>Hello {user.name} <FavButton on={false} onToggle={() => {}} /></h2>\n>>>>>>> REPLACE');
  await msgHandler({ type: 'plan', text: 'add a favourite heart button on the home screen' });
  const planMsg = await waitFor((m) => m.type === 'planState');
  const plan = planMsg.plan;
  assert.deepStrictEqual(plan.steps.map((x) => x.title), ['Create FavButton component', 'Use the FavButton on HomeScreen'], 'reordered: create before use');
  const planReq = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
  assert.ok(planReq[0].content.includes('## Guardrails'), 'rules attached to planner');
  // user edits step 2 in the panel
  plan.steps[1].details += ' (put it after the name)';
  await msgHandler({ type: 'planSave', plan: { id: plan.id, goal: plan.goal, steps: plan.steps } });
  await msgHandler({ type: 'planRun', planId: plan.id, autoApply: false, check: false });
  const s1 = await waitFor((m) => m.type === 'turnDone' && posted.some((q) => q.type === 'turnQueued' && q.id === m.id && /Plan step 1\/2/.test(q.plan)), 15000);
  const step1Req = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
  assert.ok(step1Req[step1Req.length - 1].content.includes('Do ONLY this step now: Create FavButton component'));
  assert.ok(step1Req[0].content.includes('Project rules'), 'rules attached to step');
  assert.ok(!posted.some((q) => q.type === 'turnQueued' && /Plan step 2\/2/.test(q.plan || '')), 'step 2 waits for review of step 1');
  await msgHandler({ type: 'apply', id: s1.id });
  const s2 = await waitFor((m) => m.type === 'turnDone' && posted.some((q) => q.type === 'turnQueued' && q.id === m.id && /Plan step 2\/2/.test(q.plan)), 15000);
  const step2Req = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
  assert.ok(step2Req[step2Req.length - 1].content.includes('### web/src/components/FavButton.jsx'), 'file created in step 1 is in step 2 context');
  assert.ok(step2Req[step2Req.length - 1].content.includes('(put it after the name)'), 'user edit used');
  await msgHandler({ type: 'apply', id: s2.id });
  const doneState = await waitFor((m) => m.type === 'planState' && m.plan.id === plan.id && m.plan.status === 'done');
  assert.ok(doneState.plan.steps.every((x) => x.status === 'applied'));
  assert.ok(fs.readFileSync(path.join(repo, 'web/src/screens/HomeScreen.jsx'), 'utf8').includes('<FavButton on={false}'));
  assert.ok(fs.existsSync(path.join(repo, 'web/src/components/FavButton.jsx')));
  console.log('  ✔ plan mode: plan → user edit → step 1 (new file) reviewed → step 2 sees it → done');

  // ---- plan mode: auto-apply + build check + automatic fix
  posted.length = 0; mock.state.queue.length = 0;
  settings.checkCommand = 'if grep -q BROKEN web/src/screens/HomeScreen.jsx; then echo "web/src/screens/HomeScreen.jsx:7: error: BROKEN marker"; exit 1; fi; echo check ok';
  mock.state.queue.push(
    '{"goal":"Better empty text","steps":[{"title":"Reword the orders text","details":"friendlier","files":[{"path":"web/src/screens/HomeScreen.jsx","action":"modify"}]}]}',
    'web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <p>Your orders will appear here.</p>\n=======\n      <p>Your orders will appear here. BROKEN</p>\n>>>>>>> REPLACE',
    'web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <p>Your orders will appear here. BROKEN</p>\n=======\n      <p>Your recent orders will show up here.</p>\n>>>>>>> REPLACE');
  await msgHandler({ type: 'plan', text: 'make the empty orders text friendlier' });
  const p2 = (await waitFor((m) => m.type === 'planState' && m.plan.status === 'draft')).plan;
  await msgHandler({ type: 'planRun', planId: p2.id, autoApply: true, check: true });
  const done2 = await waitFor((m) => m.type === 'planState' && m.plan.id === p2.id && m.plan.status === 'done', 20000);
  const home = fs.readFileSync(path.join(repo, 'web/src/screens/HomeScreen.jsx'), 'utf8');
  assert.ok(home.includes('Your recent orders will show up here.') && !home.includes('BROKEN'), home);
  assert.ok(posted.some((m) => m.type === 'turnQueued' && /fix/.test(m.plan || '')), 'fix task queued');
  assert.ok(posted.some((m) => m.type === 'runOutput' && m.text.includes('BROKEN marker')) && posted.some((m) => m.type === 'runOutput' && m.text.includes('check ok')));
  assert.strictEqual(done2.plan.steps[0].taskIds.length, 2);
  console.log('  ✔ plan mode: auto-apply → build check fails → automatic fix → check passes → done');

  // ---- coding rules file
  await commands['localpilot.editSkill']();
  assert.ok(fs.existsSync(path.join(repo, 'localpilot-skill.md')));
  fs.appendFileSync(path.join(repo, 'localpilot-skill.md'), '\n- TEAM RULE: prefix all test ids with qa-\n');
  mock.state.queue.push('No change.');
  posted.length = 0;
  await msgHandler({ type: 'ask', text: 'tweak the footer', useEditor: false });
  await waitFor((m) => m.type === 'turnDone');
  const sys = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages[0].content;
  assert.ok(sys.includes('TEAM RULE: prefix all test ids with qa-'), 'edited rules used immediately');
  console.log('  ✔ coding rules: file created from template, edits apply to the very next request');


  // ================= self-learning =================
  settings.learning = true; settings.askWhy = true;
  const lastSys = () => mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages[0].content;
  const idle = async () => { for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 30)); } };

  // 1. model habit: line numbers in SEARCH twice -> model lesson
  posted.length = 0; mock.state.queue.length = 0;
  const numbered = 'web/src/theme.js\n<<<<<<< SEARCH\n2:   primary: \'#0057ff\',\n3:   background: \'#ffffff\',\n=======\n  primary: \'#123456\',\n>>>>>>> REPLACE';
  mock.state.queue.push(numbered, numbered, numbered, numbered); // each ask = first answer + one repair round
  await msgHandler({ type: 'ask', text: 'tweak the primary colour', useEditor: false });
  await waitFor((m) => m.type === 'turnDone');
  posted.length = 0;
  await msgHandler({ type: 'ask', text: 'tweak the primary colour again', useEditor: false });
  const habitMsg = await waitFor((m) => m.type === 'lessonLearned');
  assert.ok(/line numbers/.test(habitMsg.lesson.text) && habitMsg.lesson.scope === 'model', JSON.stringify(habitMsg));
  await waitFor((m) => m.type === 'turnDone');
  mock.state.queue.push('No change.');
  await msgHandler({ type: 'ask', text: 'anything else on the theme', useEditor: false });
  await waitFor((m) => m.type === 'lessonsUsed');
  assert.ok(lastSys().includes('Never put line numbers in SEARCH'), 'habit lesson in next prompt');
  assert.ok(fs.existsSync(path.join(globalDir, 'models', 'qwen2.5-coder-7b.json')), 'model habits stored globally');
  console.log('  ✔ learning: repeated format slip → model habit lesson → sent with later requests (all projects)');
  await idle();

  // 2. reject + reason -> reflection -> project lesson
  posted.length = 0; mock.state.queue.length = 0;
  mock.state.queue.push(
    'web/src/screens/LoginScreen.jsx\n<<<<<<< SEARCH\n    backgroundColor: \'#333333\',\n=======\n    backgroundColor: \'#0000ff\',\n>>>>>>> REPLACE',
    'Use colors.primary from web/src/theme.js for button backgrounds; never hard-code hex colours in screens.');
  await msgHandler({ type: 'ask', text: 'make the web login button blue', useEditor: false });
  const rj = await waitFor((m) => m.type === 'turnDone' && m.files.length);
  await msgHandler({ type: 'reject', id: rj.id });
  const refl = await waitFor((m) => m.type === 'lessonLearned' && m.lesson.source === 'rejected');
  assert.ok(/colors\.primary/.test(refl.lesson.text));
  const reflReq = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
  assert.ok(reflReq[0].content.includes('write ONE rule') && reflReq[1].content.includes("User's reason: Wrong file or wrong place") && reflReq[1].content.includes("#0000ff"));
  mock.state.queue.push('No change.');
  posted.length = 0;
  await msgHandler({ type: 'ask', text: 'change the login button background colour', useEditor: false });
  await waitFor((m) => m.type === 'turnDone');
  assert.ok(lastSys().includes('Use colors.primary from web/src/theme.js'), 'project lesson used for a related request');
  console.log('  ✔ learning: Reject → "why?" → one reflection call → project lesson → used next time');
  await idle();

  // 3. error fixed -> lesson about the cause
  posted.length = 0; mock.state.queue.length = 0;
  mock.state.queue.push(
    'web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <h2>Hello {user.name}',
    'web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <p>Your recent orders will show up here.</p>\n=======\n      <p>{user.orders.lenght} orders</p>\n>>>>>>> REPLACE');
  mock.state.queue.length = 0;
  mock.state.queue.push('web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <p>Your recent orders will show up here.</p>\n=======\n      <p>{user.orders.lenght} orders</p>\n>>>>>>> REPLACE');
  await msgHandler({ type: 'ask', text: 'show the order count on home', useEditor: false });
  const bad = await waitFor((m) => m.type === 'turnDone' && m.files.length);
  settings.runCommand = 'echo "TypeError: Cannot read properties of undefined (reading \'lenght\') at HomeScreen (web/src/screens/HomeScreen.jsx:8:22)" >&2; exit 1';
  await msgHandler({ type: 'apply', id: bad.id, run: true });
  await waitFor((m) => m.type === 'runExit');
  posted.length = 0;
  mock.state.queue.push('web/src/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n      <p>{user.orders.lenght} orders</p>\n=======\n      <p>{user.orders.length} orders</p>\n>>>>>>> REPLACE',
    'Spell array length as .length; in HomeScreen read user.orders.length, never .lenght.');
  await msgHandler({ type: 'fix' });
  const fx = await waitFor((m) => m.type === 'turnDone' && m.files.length);
  await msgHandler({ type: 'apply', id: fx.id });
  const fl = await waitFor((m) => m.type === 'lessonLearned' && m.lesson.source === 'fixed-error');
  assert.ok(/length/.test(fl.lesson.text));
  const fReq = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages[1].content;
  assert.ok(fReq.includes('Error it caused') && fReq.includes('The fix that worked') && fReq.includes('show the order count on home'));
  console.log('  ✔ learning: error → Fix error → applied → lesson about the cause (with the error and both diffs)');
  await idle();

  // 4. user corrects the file right after Apply -> lesson
  posted.length = 0; mock.state.queue.length = 0;
  mock.state.queue.push('web/src/theme.js\n<<<<<<< SEARCH\n  text: \'#222222\',\n=======\n  text: \'#000000\',\n>>>>>>> REPLACE',
    'Body text colour in web/src/theme.js is #1d1d1f (Apple-style near-black); never pure #000000.');
  await msgHandler({ type: 'ask', text: 'make body text black', useEditor: false });
  const cr = await waitFor((m) => m.type === 'turnDone' && m.files.length);
  await msgHandler({ type: 'apply', id: cr.id });
  await new Promise((r) => setTimeout(r, 900)); // our own save is ignored
  const tp = path.join(repo, 'web/src/theme.js');
  const tdoc = await vscode.workspace.openTextDocument(tp);
  const corrected = tdoc.getText().replace("'#000000'", "'#1d1d1f'");
  assert.notStrictEqual(corrected, tdoc.getText());
  tdoc._set(corrected); fs.writeFileSync(tp, corrected);
  vscode._onSave(tdoc);
  const cl = await waitFor((m) => m.type === 'lessonLearned' && m.lesson.source === 'corrected');
  assert.ok(/#1d1d1f/.test(cl.lesson.text));
  assert.ok(mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages[1].content.includes("The user's own correction"));
  console.log("  ✔ learning: you fix the model's edit yourself after Apply → lesson from your correction");
  await idle();

  // 5. Learned tab: scorecard, edit, switch off, promote to rules, manual lesson
  posted.length = 0;
  await msgHandler({ type: 'getLessons' });
  const L = await waitFor((m) => m.type === 'lessons');
  assert.ok(L.items.length >= 4 && L.card.requests >= 5 && typeof L.card.firstTry === 'number', JSON.stringify(L.card));
  const proj = L.items.find((x) => x.source === 'rejected');
  await msgHandler({ type: 'lessonPromote', id: proj.id });
  assert.ok(fs.readFileSync(path.join(repo, 'localpilot-skill.md'), 'utf8').includes('## Learned rules\n- Use colors.primary'));
  const corr = L.items.find((x) => x.source === 'corrected');
  await msgHandler({ type: 'lessonUpdate', id: corr.id, patch: { active: false } });
  await msgHandler({ type: 'lessonAdd', text: 'Prices always use toFixed(2) with a $ sign' });
  mock.state.queue.push('No change.');
  posted.length = 0;
  await msgHandler({ type: 'ask', text: 'show a price on the theme preview', useEditor: false });
  await waitFor((m) => m.type === 'turnDone');
  const sys2 = lastSys();
  assert.ok(sys2.includes('Prices always use toFixed(2)') && !sys2.includes('#1d1d1f (Apple-style') && (sys2.match(/Use colors\.primary/g) || []).length === 1, 'manual on, disabled off, promoted only once (in rules)');
  console.log('  ✔ Learned tab: scorecard, switch off, promote to rules file, add your own lesson');
  await idle();

  await ext.deactivate();
  await mock.close();
  console.log('\nextension smoke test passed');
  process.exit(0);
})().catch((e) => { console.error('  ✘ ' + (e.stack || e)); process.exit(1); });
