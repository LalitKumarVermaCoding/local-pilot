'use strict';
// Demo harness: runs the REAL LocalPilot extension.js (+ core engine) against a minimal vscode API,
// serves its REAL chat panel (media/chat.html/js/css) in a browser, and a "stage" page that shows
// panel | editor view | running app side by side for recording. A scripted mock Qwen answers.
const Module = require('module');
const fs = require('fs');
const path = require('path');
const http = require('http');

const LP = require('path').resolve(__dirname, '../localpilot');
const REPO = path.join(__dirname, 'work', 'lion-city-mart');
const { unifiedDiff } = require(LP + '/core/edits');

// ------------------------------------------------------------ mock Qwen (OpenAI-compatible, streaming)
const RESPONSES = [
  { when: /favourites/i, text: JSON.stringify({ goal: 'Let customers save favourite dishes and see them on their own page', steps: [
    { title: 'Create FavouritesContext', details: 'Keep favourite product ids in state with toggle(id) and isFavourite(id). Export FavouritesProvider and useFavourites, same pattern as CartContext.', files: [{ path: 'src/context/FavouritesContext.jsx', action: 'create' }] },
    { title: 'Heart button on ProductCard', details: 'Add a ♡/♥ button in the card corner that calls toggle(product.id). aria-label "Add to favourites". Pressed state while toggling.', files: [{ path: 'src/components/ProductCard.jsx', action: 'modify' }, { path: 'src/styles.css', action: 'modify' }] },
    { title: 'FavouritesScreen', details: 'Grid of favourite dishes using ProductCard. Empty state with a link to the menu.', files: [{ path: 'src/screens/FavouritesScreen.jsx', action: 'create' }] },
    { title: 'Wire route and header link', details: 'Wrap the app in FavouritesProvider, add route /favourites, add a ♥ link with the count in Header.', files: [{ path: 'src/App.jsx', action: 'modify' }, { path: 'src/components/Header.jsx', action: 'modify' }] },
  ], notes: '' }, null, 1) },
  { when: /login button blue/i, text: "Changing the login button background to blue.\n\nsrc/screens/LoginScreen.jsx\n<<<<<<< SEARCH\n    backgroundColor: '#333333',\n=======\n    backgroundColor: '#1e66f5',\n>>>>>>> REPLACE" },
  { when: /hero title bigger/i, text: "Making the hero title larger.\n\nsrc/styles.css\n<<<<<<< SEARCH\n.hero h1 { font-size: 34px; }\n=======\n.hero h1 { font-size: 48px; letter-spacing: -0.5px; }\n>>>>>>> REPLACE" },
  { when: /primary .*green/i, text: "Switching the primary colour to green.\n\nsrc/theme.js\n<<<<<<< SEARCH\n  primary: '#e4002b',\n  primaryDark: '#b80023',\n=======\n  primary: '#0a7d32',\n  primaryDark: '#075c25',\n>>>>>>> REPLACE" },
  { when: /free delivery/i, text: "Adding a free-delivery line under the subtitle.\n\nsrc/screens/HomeScreen.jsx\n<<<<<<< SEARCH\n        <p>Order from the best stalls in town.</p>\n=======\n        <p>Order from the best stalls in town.</p>\n        <p style={{ fontWeight: 700 }}>🚚 Free delivery over $30</p>\n>>>>>>> REPLACE" },
  { when: /Fix the error/i, text: "`lenght` is a typo, and a count needs no toFixed.\n\nsrc/screens/ProductsScreen.jsx\n<<<<<<< SEARCH\n      <p className=\"muted\">{shown.lenght.toFixed(0)} dishes</p>\n=======\n      <p className=\"muted\">{shown.length} dishes</p>\n>>>>>>> REPLACE" },
  { when: /dish count/i, text: "Showing how many dishes match, under the title.\n\nsrc/screens/ProductsScreen.jsx\n<<<<<<< SEARCH\n      <h1>Menu</h1>\n=======\n      <h1>Menu</h1>\n      <p className=\"muted\">{shown.lenght.toFixed(0)} dishes</p>\n>>>>>>> REPLACE" },
];
const MODEL_DELAY = +process.env.MODEL_DELAY || 1800; // "thinking" before first token
const CPS = +process.env.CPS || 90; // streamed characters per second
function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      let body = ''; for await (const c of req) body += c;
      if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'qwen2.5-coder-14b' }] })); }
      const j = JSON.parse(body || '{}');
      const last = (j.messages || []).filter((m) => m.role === 'user').pop() || { content: '' };
      const reqLine = (last.content.match(/Request: ([^\n]*)/) || [, last.content])[1];
      const hit = RESPONSES.find((r) => r.when.test(reqLine)) || { text: 'No change needed.' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      await new Promise((r) => setTimeout(r, MODEL_DELAY));
      const pieces = hit.text.match(/[\s\S]{1,4}/g);
      for (const p of pieces) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`); await new Promise((r) => setTimeout(r, 4000 / CPS)); }
      res.write('data: [DONE]\n\n'); res.end();
    });
    srv.listen(8800, '127.0.0.1', () => resolve(srv));
  });
}

// ------------------------------------------------------------ stage events (SSE)
const stageClients = new Set();
const panelClients = new Set();
const panelBacklog = [];
function toStage(ev) { const s = `data: ${JSON.stringify(ev)}\n\n`; for (const c of stageClients) c.write(s); }
function toPanel(msg) { const s = `data: ${JSON.stringify(msg)}\n\n`; if (!panelClients.size) panelBacklog.push(s); for (const c of panelClients) c.write(s); }

// ------------------------------------------------------------ minimal vscode API
const settings = {
  baseUrl: 'http://127.0.0.1:8800/v1', model: 'qwen2.5-coder-14b', contextTokens: 5000, noThink: true, exclude: ['vendor/**'],
  autoApply: false, runAfterApply: false, temperature: 0.1, maxTokens: 1024, timeoutSec: 120, headers: {}, extraBody: {},
  apiStyle: 'auto', embeddingModel: '', runCwd: '', runCommand: './run.sh', apiKey: '', allowSelfSigned: false, contextWindow: 0,
};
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
  const d = {
    uri: Uri.file(p), isClosed: false,
    getText: () => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } },
    get lineCount() { return d.getText().split('\n').length; },
    positionAt: (off) => { const pre = d.getText().slice(0, off).split('\n'); return new Position(pre.length - 1, pre[pre.length - 1].length); },
    offsetAt: (pos) => { const ls = d.getText().split('\n'); let o = 0; for (let i = 0; i < pos.line; i++) o += ls[i].length + 1; return o + pos.character; },
    save: async () => true,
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
const relOf = (p) => path.relative(REPO, p).split(path.sep).join('/');
const vscode = {
  EventEmitter, Position, Range, Selection, Uri, WorkspaceEdit,
  StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1, Workspace: 2 }, TextEditorRevealType: { InCenter: 2 },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(REPO) }],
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
        const next = op.k === 'replace' ? t.slice(0, d.offsetAt(op.range.start)) + op.text + t.slice(d.offsetAt(op.range.end)) : t.slice(0, d.offsetAt(op.pos)) + op.text + t.slice(d.offsetAt(op.pos));
        fs.writeFileSync(p, next);
      }
      return true;
    },
    createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
    registerTextDocumentContentProvider: (s, p) => { vscode._provider = p; return { dispose() {} }; },
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidSaveTextDocument: () => ({ dispose() {} }),
  },
  window: {
    activeTextEditor: null,
    createOutputChannel: () => ({ appendLine() {}, append() {}, clear() {}, show() {}, dispose() {} }),
    createStatusBarItem: () => ({ show() {}, dispose() {} }),
    registerWebviewViewProvider: (id, p) => { vscode._chat = p; return { dispose() {} }; },
    showErrorMessage: async (m) => { toStage({ type: 'toast', text: m }); },
    showWarningMessage: async (m, opts, ...items) => { toStage({ type: 'toast', text: m }); return items[0]; },
    showInformationMessage: async (m) => { toStage({ type: 'toast', text: m }); return undefined; },
    showTextDocument: async (d) => {
      const ed = { document: d, selection: null, revealRange(r) { toStage({ type: 'editor', file: relOf(d.uri.fsPath), text: d.getText(), line: r.start.line + 1 }); } };
      toStage({ type: 'editor', file: relOf(d.uri.fsPath), text: d.getText(), line: 1 });
      return ed;
    },
    showQuickPick: async (items) => items[0],
    showInputBox: async (o) => o.value,
  },
  commands: {
    registerCommand: (id, f) => { commands[id] = f; return { dispose() {} }; },
    executeCommand: async (id, ...a) => {
      if (commands[id]) return commands[id](...a);
      if (id === 'vscode.diff') {
        const [l, r, title] = a;
        const L = vscode._provider.provideTextDocumentContent(l), R = vscode._provider.provideTextDocumentContent(r);
        const rel = r.path.replace(/^\/[^/]+\/(before|after)\//, '');
        toStage({ type: 'diff', title, file: rel, diff: unifiedDiff(rel, L, R) });
      }
    },
  },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'vscode' ? 'vscode' : origResolve.call(this, req, ...rest); };
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscode };

// ------------------------------------------------------------ boot extension + web server
(async () => {
  await startMock();
  const ext = require(LP + '/extension.js');
  ext.activate({ subscriptions: [], extensionUri: Uri.file(LP), extensionPath: LP });
  let handler = null;
  const view = {
    webview: { options: {}, cspSource: '', html: '', asWebviewUri: (u) => '/lp' + u.fsPath.slice(LP.length), postMessage: (m) => { toPanel(m); return true; }, onDidReceiveMessage: (h) => { handler = h; } },
    onDidDispose() {},
  };
  vscode._chat.resolveWebviewView(view);

  const BRIDGE = `<script>window.acquireVsCodeApi=()=>({postMessage:(m)=>fetch('/msg',{method:'POST',body:JSON.stringify(m)}),getState:()=>JSON.parse(sessionStorage.s||'null'),setState:(s)=>{sessionStorage.s=JSON.stringify(s)}});
  new EventSource('/panel-events').onmessage=(e)=>window.postMessage(JSON.parse(e.data),'*');</script>`;
  const THEME = fs.readFileSync(path.join(__dirname, 'theme.css'), 'utf8');

  http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url === '/panel') {
      let html = view.webview.html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace(/ nonce="[^"]*"/g, '');
      html = html.replace('<link rel="stylesheet"', `<style>${THEME}</style>${BRIDGE}<link rel="stylesheet"`);
      res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(html);
    }
    if (url.startsWith('/lp/')) { const f = path.join(LP, url.slice(3)); res.writeHead(200, { 'Content-Type': f.endsWith('.css') ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(f)); }
    if (url === '/panel-events' || url === '/stage-events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); res.write(': hi\n\n');
      const set = url === '/panel-events' ? panelClients : stageClients;
      set.add(res); req.on('close', () => set.delete(res));
      if (url === '/panel-events') { for (const s of panelBacklog.splice(0)) res.write(s); }
      return;
    }
    if (url === '/msg') { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { handler(JSON.parse(b)); res.end('ok'); }); return; }
    if (url === '/stage') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(fs.readFileSync(path.join(__dirname, 'stage.html'))); }
    if (url === '/open') { // driver opens a file in the "editor"
      const q = new URLSearchParams(req.url.split('?')[1]);
      const p = path.join(REPO, q.get('file'));
      const d = makeDoc(p);
      vscode.window.activeTextEditor = { document: d, selection: new Selection(new Position(0, 0), new Position(0, 0)) };
      toStage({ type: 'editor', file: q.get('file'), text: fs.readFileSync(p, 'utf8'), line: +(q.get('line') || 1) });
      return res.end('ok');
    }
    res.writeHead(404); res.end();
  }).listen(7000, '127.0.0.1', () => console.log('demo harness on http://127.0.0.1:7000/stage'));
})();
