'use strict';
// Builds the smallest useful context pack for a request: explicit files, selection,
// symbols named in the request, files mentioned in an error log, then BM25/vector hits.

const fs = require('fs');
const path = require('path');

const estTokens = (s) => Math.ceil(s.length / 3.5);

/** Pull "file:line" references out of build/runtime logs (Gradle, Xcode, Metro, Vite, tsc, Jest). */
function parseErrorRefs(text) {
  const refs = [];
  if (!text) return refs;
  const re = /((?:[\w@.\-]+\/)*[\w@.\-]+\.(?:kt|kts|java|swift|m|mm|h|js|jsx|ts|tsx|dart|py|xml|css|scss|vue))(?:\s*[:(]\s*|:)(\d+)/g;
  let m;
  while ((m = re.exec(text)) && refs.length < 12) {
    const p = m[1].replace(/^file:\/\//, '');
    refs.push({ path: p, line: parseInt(m[2], 10) });
  }
  return refs;
}

function rrf(lists, k = 60) {
  const s = new Map();
  for (const { items, weight } of lists) items.forEach((it, rank) => s.set(it.id, (s.get(it.id) || 0) + weight / (k + rank + 1)));
  return [...s.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}

/**
 * @param {CodeIndex} index
 * @param {object} req { query, activeFile, selection:{startLine,endLine}, pinned:[rel], errorText, queryVec }
 * @param {object} opts { budgetTokens, maxChunks }
 */
function buildContext(index, req, opts = {}) {
  const budget = opts.budgetTokens || 6000;
  const picked = new Map(); // id -> reason
  const fullFiles = new Map(); // rel -> reason
  const reasons = [];
  let used = 0;
  const fileCache = {};
  const readLines = (rel) => {
    if (!fileCache[rel]) {
      try { fileCache[rel] = fs.readFileSync(path.join(index.root, rel), 'utf8').split(/\r?\n/); } catch { fileCache[rel] = []; }
    }
    return fileCache[rel];
  };
  const chunkCost = (id) => { const c = index.chunks[id]; return c ? estTokens(readLines(c.file).slice(c.startLine - 1, c.endLine).join('\n')) + 20 : 0; };
  const tryChunk = (id, why) => {
    if (!id || picked.has(id) || !index.chunks[id]) return false;
    if (fullFiles.has(index.chunks[id].file)) return false;
    const cost = chunkCost(id);
    if (used + cost > budget) return false;
    used += cost; picked.set(id, why); return true;
  };
  const tryFull = (rel, why) => {
    if (fullFiles.has(rel)) return true;
    const cost = estTokens(readLines(rel).join('\n')) + 20;
    if (used + cost > budget * 0.7) return false;
    // drop any chunks of this file already counted
    for (const [id] of picked) if (index.chunks[id].file === rel) { used -= chunkCost(id); picked.delete(id); }
    used += cost; fullFiles.set(rel, why); return true;
  };

  // 1. explicitly pinned / @mentioned files
  const mentions = [...(req.query.matchAll(/@([\w./\-]+\.\w+)/g))].map((m) => m[1]);
  for (const p of [...(req.pinned || []), ...mentions]) {
    const rel = index.resolvePath(p);
    if (!rel) continue;
    if (!tryFull(rel, 'pinned')) {
      // too big: take its best-matching chunks
      let ids = index.bm25(req.query, 400).filter((h) => index.chunks[h.id].file === rel).slice(0, 3).map((h) => h.id);
      if (!ids.length) ids = index.files[rel].chunkIds.slice(0, 3); // nothing matched: start of file
      ids.forEach((id) => tryChunk(id, 'pinned (part)'));
    }
  }
  // 2. selection in the active editor
  if (req.activeFile && req.selection) {
    const rel = index.resolvePath(req.activeFile);
    if (rel) tryChunk(index.chunkAt(rel, req.selection.startLine), 'selection');
  }
  // 3. errors from the last run
  for (const r of parseErrorRefs(req.errorText)) {
    const rel = index.resolvePath(r.path);
    if (rel) tryChunk(index.chunkAt(rel, r.line), 'error at ' + path.basename(rel) + ':' + r.line);
  }
  // 4. symbols named in the request (class/screen/function names)
  const syms = index.findSymbols(req.query).sort((a, b) => (b.exact - a.exact));
  for (const s of syms.slice(0, 6)) tryChunk(index.chunkAt(s.file, s.line), 'symbol ' + s.name);

  // 5. ranked search (BM25, fused with vectors when available)
  const searchText = req.query + (req.errorText ? '\n' + req.errorText.slice(-600) : '');
  let ranked = index.bm25(searchText, 40);
  if (req.queryVec) ranked = rrf([{ items: ranked, weight: 1 }, { items: index.vectorSearch(req.queryVec, 40), weight: 1 }]);
  const activeRel = req.activeFile ? index.resolvePath(req.activeFile) : null;
  if (activeRel) ranked = ranked.map((r) => (index.chunks[r.id].file === activeRel ? { ...r, score: r.score * 1.5 } : r)).sort((a, b) => b.score - a.score);
  const maxChunks = opts.maxChunks || 12;
  for (const r of ranked) {
    if (picked.size >= maxChunks) break;
    tryChunk(r.id, 'search');
  }
  // if the active file is small and nothing from it got in, give it a chance
  if (activeRel && ![...picked.keys()].some((id) => index.chunks[id].file === activeRel) && !fullFiles.has(activeRel)) {
    const hits = index.bm25(req.query, 200).filter((h) => index.chunks[h.id].file === activeRel);
    if (hits[0]) tryChunk(hits[0].id, 'active file');
  }

  // assemble: group by file, merge adjacent chunks
  const byFile = new Map();
  for (const [rel, why] of fullFiles) byFile.set(rel, { full: true, why, ranges: [[1, readLines(rel).length]] });
  for (const [id, why] of picked) {
    const c = index.chunks[id];
    if (!byFile.has(c.file)) byFile.set(c.file, { full: false, why, ranges: [] });
    byFile.get(c.file).ranges.push([c.startLine, c.endLine]);
  }
  const sections = [];
  for (const [rel, info] of byFile) {
    const lines = readLines(rel);
    const rs = info.ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of rs) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
    for (const [s, e] of merged) {
      sections.push({ file: rel, startLine: s, endLine: e, whole: info.full || (s === 1 && e >= lines.length), text: lines.slice(s - 1, e).join('\n') });
    }
    reasons.push({ file: rel, why: info.why, ranges: merged });
  }
  return { sections, reasons, usedTokens: used, budgetTokens: budget, repoMap: repoMap(index, [...byFile.keys()], ranked) };
}

/** Compact list of other likely-relevant files + their top symbols, so the model can ask for them. */
function repoMap(index, alreadyIn, ranked, maxChars = 1400) {
  const seen = new Set(alreadyIn);
  const order = [];
  for (const r of ranked) { const f = index.chunks[r.id].file; if (!seen.has(f)) { seen.add(f); order.push(f); } }
  let out = '';
  for (const rel of order) {
    const syms = (index.files[rel].symbols || []).slice(0, 6).map((s) => s.name).join(', ');
    const line = `- ${rel}${syms ? ': ' + syms : ''}\n`;
    if (out.length + line.length > maxChars) break;
    out += line;
  }
  return out;
}

module.exports = { buildContext, parseErrorRefs, estTokens };
