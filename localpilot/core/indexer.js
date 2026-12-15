'use strict';
// Local RAG index: BM25 over structure-aware chunks + symbol table, optional embeddings.
// Persists to <root>/.localpilot/index.json. Incremental: only changed files are re-chunked.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { walk } = require('./walker');
const { chunkFile } = require('./chunker');
const { tokenize, queryTerms } = require('./tokenize');

const INDEX_VERSION = 3;
const K1 = 1.2, B = 0.75;

function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16); }

class CodeIndex {
  constructor(root, opts = {}) {
    this.root = path.resolve(root);
    this.opts = opts;
    this.dir = path.join(this.root, '.localpilot');
    this.file = path.join(this.dir, 'index.json');
    this.files = {};   // rel -> { mtimeMs, size, hash, lang, symbols, chunkIds }
    this.chunks = {};  // id -> { file, startLine, endLine, tf, len, symbols, hash, vec }
    this.df = new Map();
    this.totalLen = 0;
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.version !== INDEX_VERSION) return false;
      this.files = data.files || {};
      this.chunks = data.chunks || {};
      this._rebuildStats();
      return true;
    } catch { return false; }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const gi = path.join(this.dir, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n');
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: INDEX_VERSION, files: this.files, chunks: this.chunks }));
    fs.renameSync(tmp, this.file);
  }

  _rebuildStats() {
    this.df = new Map();
    this.totalLen = 0;
    for (const c of Object.values(this.chunks)) {
      this.totalLen += c.len;
      for (const t of Object.keys(c.tf)) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
  }

  _removeFile(rel) {
    const f = this.files[rel];
    if (!f) return;
    for (const id of f.chunkIds) {
      const c = this.chunks[id];
      if (!c) continue;
      this.totalLen -= c.len;
      for (const t of Object.keys(c.tf)) {
        const n = (this.df.get(t) || 1) - 1;
        if (n <= 0) this.df.delete(t); else this.df.set(t, n);
      }
      delete this.chunks[id];
    }
    delete this.files[rel];
  }

  /** (Re)index one file. Returns true if it changed. */
  indexFile(rel, stat) {
    const abs = path.join(this.root, rel);
    let content;
    try { content = fs.readFileSync(abs, 'utf8'); } catch { this._removeFile(rel); return true; }
    if (content.indexOf('\u0000') !== -1) { this._removeFile(rel); return false; }
    const hash = sha1(content);
    const prev = this.files[rel];
    if (prev && prev.hash === hash) { prev.mtimeMs = stat ? stat.mtimeMs : prev.mtimeMs; return false; }
    const oldVecs = {};
    if (prev) for (const id of prev.chunkIds) { const c = this.chunks[id]; if (c && c.vec) oldVecs[c.hash] = c.vec; }
    this._removeFile(rel);

    const { lang, symbols, chunks } = chunkFile(rel, content, this.opts.chunk);
    const pathTokens = tokenize(rel.replace(/\.[^.]+$/, ''));
    const ids = [];
    chunks.forEach((ch, i) => {
      const id = rel + '#' + i;
      const tf = {};
      const add = (t, w) => { tf[t] = (tf[t] || 0) + w; };
      const body = tokenize(ch.text);
      for (const t of body) add(t, 1);
      for (const t of pathTokens) add(t, 3);
      for (const s of ch.symbols) for (const t of tokenize(s)) add(t, 2);
      const len = body.length + pathTokens.length * 3;
      const chash = sha1(ch.text);
      this.chunks[id] = { file: rel, startLine: ch.startLine, endLine: ch.endLine, tf, len, symbols: ch.symbols, hash: chash, vec: oldVecs[chash] || null };
      this.totalLen += len;
      for (const t of Object.keys(tf)) this.df.set(t, (this.df.get(t) || 0) + 1);
      ids.push(id);
    });
    this.files[rel] = {
      mtimeMs: stat ? stat.mtimeMs : Date.now(), size: content.length, hash, lang,
      symbols: symbols.map((s) => ({ name: s.name, line: s.line })), chunkIds: ids,
    };
    return true;
  }

  /** Full scan; only changed files are re-chunked. */
  build(onProgress) {
    const list = walk(this.root, this.opts.walk);
    const seen = new Set();
    let changed = 0;
    list.forEach((f, i) => {
      seen.add(f.rel);
      const prev = this.files[f.rel];
      if (prev && prev.mtimeMs === f.mtimeMs) return;
      if (this.indexFile(f.rel, f)) changed++;
      if (onProgress && i % 50 === 0) onProgress(i, list.length);
    });
    for (const rel of Object.keys(this.files)) if (!seen.has(rel)) { this._removeFile(rel); changed++; }
    return { files: list.length, chunks: Object.keys(this.chunks).length, changed };
  }

  /** Embed chunks that have no vector yet. embedFn(texts[]) -> Promise<number[][]> */
  async embedMissing(embedFn, { batch = 16, onProgress, token } = {}) {
    const todo = Object.entries(this.chunks).filter(([, c]) => !c.vec);
    for (let i = 0; i < todo.length; i += batch) {
      if (token && token.cancelled) break;
      const slice = todo.slice(i, i + batch);
      const texts = slice.map(([, c]) => this.chunkText(c).slice(0, 2000));
      const vecs = await embedFn(texts);
      slice.forEach(([, c], j) => { c.vec = normalize(vecs[j]); });
      if (onProgress) onProgress(Math.min(i + batch, todo.length), todo.length);
    }
    return todo.length;
  }

  chunkText(c) {
    try {
      const lines = fs.readFileSync(path.join(this.root, c.file), 'utf8').split(/\r?\n/);
      return lines.slice(c.startLine - 1, c.endLine).join('\n');
    } catch { return ''; }
  }

  /** BM25 search. Returns [{id, score}] sorted. */
  bm25(query, limit = 30) {
    const terms = queryTerms(query);
    const N = Object.keys(this.chunks).length || 1;
    const avg = this.totalLen / N || 1;
    const scores = new Map();
    for (const [t, w] of terms) {
      const df = this.df.get(t);
      if (!df) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [id, c] of Object.entries(this.chunks)) {
        const f = c.tf[t];
        if (!f) continue;
        const s = idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * c.len / avg));
        scores.set(id, (scores.get(id) || 0) + w * s);
      }
    }
    return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score).slice(0, limit);
  }

  vectorSearch(qvec, limit = 30) {
    const q = normalize(qvec);
    const res = [];
    for (const [id, c] of Object.entries(this.chunks)) {
      if (!c.vec) continue;
      let dot = 0;
      for (let i = 0; i < q.length; i++) dot += q[i] * c.vec[i];
      res.push({ id, score: dot });
    }
    return res.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Symbols whose name matches any query identifier (exact or contains). */
  findSymbols(query) {
    // plain English verbs/nouns ("add", "change", "show", "page") are not symbol references
    const COMMON = new Set(['add', 'adds', 'change', 'changes', 'show', 'hide', 'make', 'remove', 'move', 'sort', 'option', 'options',
      'page', 'screen', 'button', 'text', 'color', 'colour', 'title', 'header', 'footer', 'list', 'item', 'items', 'icon', 'image', 'view',
      'when', 'with', 'into', 'from', 'this', 'that', 'there', 'where', 'should', 'would', 'could', 'please', 'want', 'need', 'like',
      'bigger', 'smaller', 'red', 'blue', 'green', 'black', 'white', 'value', 'name', 'price', 'error', 'fix', 'use', 'set', 'get',
      'new', 'old', 'all', 'more', 'less', 'big', 'small', 'top', 'bottom', 'left', 'right', 'first', 'last', 'menu', 'badge', 'link']);
    const raw = query.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || [];
    const words = raw.filter((w) => /[A-Z_]/.test(w.slice(1)) || /^[A-Z]/.test(w) || !COMMON.has(w.toLowerCase())).map((w) => w.toLowerCase())
      .filter((w) => !COMMON.has(w) || raw.some((r) => r.toLowerCase() === w && /[A-Z]/.test(r)));
    const hits = [];
    for (const [rel, f] of Object.entries(this.files)) {
      for (const s of f.symbols) {
        const n = s.name.toLowerCase();
        for (const w of words) {
          if (n === w) hits.push({ file: rel, name: s.name, line: s.line, exact: true });
          else if (w.length >= 5 && n.length >= 5 && (n.includes(w) || w.includes(n))) hits.push({ file: rel, name: s.name, line: s.line, exact: false });
        }
      }
    }
    return hits;
  }

  chunkAt(rel, line) {
    const f = this.files[rel];
    if (!f) return null;
    for (const id of f.chunkIds) { const c = this.chunks[id]; if (c && line >= c.startLine && line <= c.endLine) return id; }
    return null;
  }

  /** Resolve a path the model or user wrote ("LoginScreen.kt", "src/x.tsx") to an indexed file. */
  resolvePath(p) {
    if (!p) return null;
    const clean = p.replace(/^\.?\//, '').replace(/\\/g, '/').trim();
    if (this.files[clean]) return clean;
    const all = Object.keys(this.files);
    const bySuffix = all.filter((r) => r.endsWith('/' + clean) || r === clean);
    if (bySuffix.length === 1) return bySuffix[0];
    const base = path.basename(clean);
    const byBase = all.filter((r) => path.basename(r) === base);
    if (byBase.length === 1) return byBase[0];
    return null;
  }

  stats() { return { files: Object.keys(this.files).length, chunks: Object.keys(this.chunks).length, embedded: Object.values(this.chunks).filter((c) => c.vec).length }; }
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

module.exports = { CodeIndex };
