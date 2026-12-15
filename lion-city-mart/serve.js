#!/usr/bin/env node
'use strict';
// Zero-dependency dev server for this sample React site. No npm install needed:
// React and Babel are in ./vendor. JSX is compiled on the fly, the page live-reloads on save,
// and compile errors + browser runtime errors are printed here as file:line (so LocalPilot's
// "Fix error" can pick them up).
//
//   node serve.js            start on http://127.0.0.1:5173   (PORT=xxxx to change)
//   node serve.js --check    compile every file once, exit 1 on errors (a quick "build")

const http = require('http');
const fs = require('fs');
const path = require('path');
const Babel = require('./vendor/babel.min.js');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'src');
const PORT = +process.env.PORT || 5173;
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.jsx': 'text/javascript', '.ts': 'text/javascript', '.tsx': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
const cache = new Map();
const clients = new Set();
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function compile(file) {
  const st = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit;
  const src = fs.readFileSync(file, 'utf8');
  const ts = /\.tsx?$/.test(file);
  let out;
  try {
    const code = Babel.transform(src, {
      filename: file, retainLines: true, sourceType: 'module',
      presets: [['react', { runtime: 'automatic' }], ...(ts ? [['typescript', { isTSX: true, allExtensions: true }]] : [])],
    }).code;
    // give every relative import its real extension, so browser stack traces read src/x/File.jsx:line
    const fixed = code.replace(/((?:from|import)\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\2/g, (all, pre, q, spec) => {
      const hit = resolveFile(path.resolve(path.dirname(file), spec));
      if (!hit) return all;
      let r = path.relative(path.dirname(file), hit).split(path.sep).join('/');
      if (!r.startsWith('.')) r = './' + r;
      return pre + q + r + q;
    });
    out = { mtime: st.mtimeMs, code: fixed, error: null };
  } catch (e) {
    const loc = e.loc ? `:${e.loc.line}:${e.loc.column + 1}` : '';
    const msg = String(e.message).replace(/^.*?: /, '').split('\n')[0];
    out = { mtime: st.mtimeMs, code: null, error: `${rel(file)}${loc} error: ${msg}` };
  }
  cache.set(file, out);
  return out;
}

function allSrc(dir = SRC, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) allSrc(p, acc); else if (/\.(jsx?|tsx?)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

function checkAll() {
  const files = allSrc();
  const errs = files.map(compile).filter((r) => r.error).map((r) => r.error);
  for (const e of errs) console.log('✖ ' + e);
  // simple import check: relative imports must resolve to a file
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const re = /import\s+(?:[\w*{}\s,]+\s+from\s+)?['"](\.{1,2}\/[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      if (!resolveFile(path.resolve(path.dirname(f), m[1]))) {
        const line = text.slice(0, m.index).split('\n').length;
        const e = `${rel(f)}:${line} error: cannot find module '${m[1]}'`;
        console.log('✖ ' + e); errs.push(e);
      }
    }
  }
  if (!errs.length) console.log(`✔ compiled ${files.length} files, no errors`);
  return errs.length;
}

function resolveFile(p) {
  for (const s of ['', '.jsx', '.js', '.tsx', '.ts', '/index.jsx', '/index.js', '/index.tsx']) {
    try { if (fs.statSync(p + s).isFile()) return p + s; } catch { /* next */ }
  }
  return null;
}

const RELOAD = `<script>
(() => {
  const es = new EventSource('/__events');
  es.addEventListener('reload', () => location.reload());
  const report = (kind, msg, stack) => fetch('/__log', { method: 'POST', body: JSON.stringify({ kind, msg, stack, url: location.pathname }) }).catch(() => {});
  addEventListener('error', (e) => report('error', e.message, e.error && e.error.stack));
  addEventListener('unhandledrejection', (e) => report('unhandled promise', String(e.reason && e.reason.message || e.reason), e.reason && e.reason.stack));
  const ce = console.error; console.error = (...a) => { report('console.error', a.map(String).join(' ').slice(0, 800)); ce.apply(console, a); };
})();
</script>`;

function overlayModule(err) {
  return `const d=document.createElement('pre');d.style.cssText='position:fixed;inset:0;margin:0;padding:24px;background:#1e1e1e;color:#ff6b6b;font:14px Menlo,monospace;white-space:pre-wrap;z-index:99999';d.textContent=${JSON.stringify('Compile error\n\n' + err)};document.body.appendChild(d);throw new Error(${JSON.stringify(err)});`;
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/__events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': hi\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url === '/__log' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      try {
        const j = JSON.parse(b);
        // turn http://host/src/x.jsx:12:5 into src/x.jsx:12:5 so the error points at the file
        const clean = (s) => String(s || '').replace(/https?:\/\/[^/\s]+\//g, '');
        const msg = clean(j.msg).split('\n').filter((l) => !/^\s*at (?!.*src\/)/.test(l)).slice(0, 8).join('\n');
        console.log(`✖ browser ${j.kind} on ${j.url}: ${msg}`);
        if (j.stack) console.log(clean(j.stack).split('\n').filter((l) => !/vendor\//.test(l)).slice(0, 6).map((l) => '    ' + l.trim()).join('\n'));
      } catch { /* ignore */ }
      res.end('ok');
    });
    return;
  }
  let file = path.join(ROOT, url);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (url.startsWith('/src/')) {
    const f = resolveFile(file);
    if (!f) { res.writeHead(404, { 'Content-Type': 'text/javascript' }); return res.end(overlayModule(`cannot find ${url}`)); }
    if (/\.(jsx?|tsx?)$/.test(f)) {
      const r = compile(f);
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      return res.end(r.error ? overlayModule(r.error) : r.code);
    }
    file = f;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(url)) { res.writeHead(404); return res.end('not found'); }
    file = path.join(ROOT, 'index.html'); // client-side routes
  }
  const ext = path.extname(file);
  let body = fs.readFileSync(file);
  if (ext === '.html') body = body.toString().replace('</body>', RELOAD + '</body>');
  res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(body);
});

if (process.argv.includes('--check')) process.exit(checkAll() ? 1 : 0);

checkAll();
let timer = null;
const onChange = (f) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    console.log(`↻ ${f || 'files'} changed`);
    checkAll();
    for (const c of clients) c.write('event: reload\ndata: 1\n\n');
  }, 120);
};
try { fs.watch(SRC, { recursive: true }, (e, f) => onChange(f && 'src/' + f)); } catch { fs.watch(SRC, () => onChange()); }
fs.watch(path.join(ROOT, 'index.html'), () => onChange('index.html'));
server.listen(PORT, '127.0.0.1', () => console.log(`▶ Sample shop running at http://127.0.0.1:${PORT}  (Ctrl+C to stop)`));
