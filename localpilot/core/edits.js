'use strict';
// Parses SEARCH/REPLACE edit blocks from model output and applies them with
// increasingly forgiving matching (exact -> trailing-space -> indentation-insensitive).
// Nothing is written here: callers get { original, proposed } per file to preview/apply.

const fs = require('fs');
const path = require('path');

const HEAD = /^\s*<{5,9}\s*SEARCH\s*$/;
const DIV = /^\s*={5,9}\s*$/;
const TAIL = /^\s*>{5,9}\s*REPLACE\s*$/;
const FENCE = /^\s*```/;

function cleanPath(line) {
  let s = line.trim();
  s = s.replace(/^#+\s*/, '').replace(/^(?:file(?:name)?|path)\s*:\s*/i, '');
  s = s.replace(/^[*`'"]+|[*`'":]+$/g, '').trim();
  if (!s || /\s/.test(s) && !/\.\w+$/.test(s)) return null;
  if (!/[\w-]+\.[A-Za-z0-9]+$/.test(s) && !s.includes('/')) return null;
  return s.split(/\s+/).pop();
}

/** -> { blocks:[{file, search, replace}], needs:[path], prose } */
function parseEdits(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const needs = [];
  let lastFile = null;
  const prose = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const need = /^\s*NEED(?:_FILE)?S?\s*:\s*(.+)$/i.exec(ln);
    if (need) { need[1].split(/[,\s]+/).map((p) => p.replace(/[`*]/g, '')).filter(Boolean).forEach((p) => needs.push(p)); continue; }
    if (!HEAD.test(ln)) { prose.push(ln); continue; }
    // find file name in the few lines above (skip fences / blanks)
    let file = null;
    for (let k = i - 1; k >= Math.max(0, i - 4); k--) {
      const prev = lines[k];
      if (!prev.trim() || FENCE.test(prev) && !/```.*\S+\.\w+\s*$/.test(prev)) continue;
      const fenceName = /```\s*(?:\w+\s+)?(\S+\.\w+)\s*$/.exec(prev);
      file = cleanPath(fenceName ? fenceName[1] : prev);
      break;
    }
    if (!file) file = lastFile;
    // drop the filename line we consumed from prose
    if (file && prose.length && cleanPath(prose[prose.length - 1] || '') === file) prose.pop();
    const search = [], replace = [];
    let j = i + 1;
    for (; j < lines.length && !DIV.test(lines[j]); j++) search.push(lines[j]);
    for (j = j + 1; j < lines.length && !TAIL.test(lines[j]); j++) replace.push(lines[j]);
    i = j;
    lastFile = file;
    blocks.push({ file, search: search.join('\n'), replace: replace.join('\n') });
  }
  return { blocks, needs, prose: prose.join('\n').replace(/```[\w]*\s*```/g, '').replace(/\n{3,}/g, '\n\n').trim() };
}

const indentOf = (s) => (s.match(/^[ \t]*/) || [''])[0];

function findLineMatch(hayLines, needleLines, cmp) {
  const n = needleLines.length;
  const hits = [];
  for (let i = 0; i + n <= hayLines.length; i++) {
    let ok = true;
    for (let k = 0; k < n; k++) if (!cmp(hayLines[i + k], needleLines[k])) { ok = false; break; }
    if (ok) hits.push(i);
  }
  return hits;
}

/** Apply one block to content. Returns { ok, content, how, error } */
function applyBlock(content, search, replace) {
  if (!search.trim()) {
    if (!content) return { ok: true, content: replace + (replace.endsWith('\n') ? '' : '\n'), how: 'create' };
    return { ok: true, content: content.replace(/\n?$/, '\n') + replace + '\n', how: 'append' };
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const norm = content.replace(/\r\n/g, '\n');
  // 1. exact
  let idx = norm.indexOf(search);
  if (idx >= 0) {
    const dup = norm.indexOf(search, idx + 1) >= 0;
    const out = norm.slice(0, idx) + replace + norm.slice(idx + search.length);
    return { ok: true, content: out.replace(/\n/g, eol), how: dup ? 'exact (first of several matches)' : 'exact' };
  }
  const hay = norm.split('\n');
  let needle = search.split('\n');
  // strip leading/trailing blank lines from the search
  while (needle.length && !needle[0].trim()) needle.shift();
  while (needle.length && !needle[needle.length - 1].trim()) needle.pop();
  let rep = replace.split('\n');
  while (rep.length && !rep[0].trim()) rep.shift();
  while (rep.length && !rep[rep.length - 1].trim()) rep.pop();
  // 2. trailing whitespace
  let hits = findLineMatch(hay, needle, (a, b) => a.trimEnd() === b.trimEnd());
  if (hits.length) {
    hay.splice(hits[0], needle.length, ...rep);
    return { ok: true, content: hay.join('\n').replace(/\n/g, eol), how: 'whitespace-tolerant' };
  }
  // 3. indentation-insensitive, re-indent replacement
  hits = findLineMatch(hay, needle, (a, b) => a.trim() === b.trim());
  if (hits.length) {
    const at = hits[0];
    const fileIndent = indentOf(hay[at]);
    const modelIndent = indentOf(needle[0]);
    const re = rep.map((l) => {
      if (!l.trim()) return l;
      if (l.startsWith(modelIndent)) return fileIndent + l.slice(modelIndent.length);
      return fileIndent + l.trimStart();
    });
    hay.splice(at, needle.length, ...re);
    return { ok: true, content: hay.join('\n').replace(/\n/g, eol), how: 'indent-tolerant' };
  }
  // 4. ignore blank lines inside the search
  const nb = needle.filter((l) => l.trim());
  const map = []; const hb = [];
  hay.forEach((l, i) => { if (l.trim()) { hb.push(l); map.push(i); } });
  hits = findLineMatch(hb, nb, (a, b) => a.trim() === b.trim());
  if (hits.length && nb.length >= 2) {
    const start = map[hits[0]], end = map[hits[0] + nb.length - 1];
    const fileIndent = indentOf(hay[start]);
    const modelIndent = indentOf(nb[0]);
    const re = rep.map((l) => (!l.trim() ? l : l.startsWith(modelIndent) ? fileIndent + l.slice(modelIndent.length) : fileIndent + l.trimStart()));
    hay.splice(start, end - start + 1, ...re);
    return { ok: true, content: hay.join('\n').replace(/\n/g, eol), how: 'blank-line-tolerant' };
  }
  return { ok: false, content, error: 'SEARCH text not found in file' };
}

/**
 * Compute proposed file contents for all blocks. resolve(p) maps model paths to repo paths.
 * -> { files: [{ rel, original, proposed, isNew, applied:[{how}], failed:[{search, error}] }], failures }
 */
function computeEdits(root, blocks, resolve) {
  const byFile = new Map();
  const failures = [];
  for (const b of blocks) {
    if (!b.file) { failures.push({ file: '(unknown)', error: 'No file name given for edit block', search: b.search }); continue; }
    let rel = resolve ? resolve(b.file) : null;
    const isNew = !rel;
    if (!rel) {
      rel = b.file.replace(/^\.?\//, '');
      if (path.isAbsolute(rel) || rel.split('/').includes('..')) { failures.push({ file: b.file, error: 'Refusing path outside the workspace', search: b.search }); continue; }
      if (b.search.trim() && !fs.existsSync(path.join(root, rel))) { failures.push({ file: b.file, error: 'File not found in index', search: b.search }); continue; }
    }
    if (!byFile.has(rel)) {
      let original = '';
      try { original = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { /* new file */ }
      byFile.set(rel, { rel, original, proposed: original, isNew: isNew && !original, applied: [], failed: [] });
    }
    const f = byFile.get(rel);
    const r = applyBlock(f.proposed, b.search, b.replace);
    if (r.ok) { f.proposed = r.content; f.applied.push({ how: r.how }); }
    else { f.failed.push({ search: b.search, error: r.error }); failures.push({ file: rel, error: r.error, search: b.search }); }
  }
  return { files: [...byFile.values()].filter((f) => f.proposed !== f.original || f.failed.length), failures };
}

/** Minimal unified diff (for CLI and the chat panel). */
function unifiedDiff(rel, a, b, ctx = 3) {
  const A = a.replace(/\r\n/g, '\n').split('\n'), Bv = b.replace(/\r\n/g, '\n').split('\n');
  const n = A.length, m = Bv.length;
  if (n * m > 4e6) return `--- a/${rel}\n+++ b/${rel}\n(file too large for inline diff)`;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === Bv[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === Bv[j]) { ops.push([' ', A[i], i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', A[i], i, j]); i++; }
    else { ops.push(['+', Bv[j], i, j]); j++; }
  }
  while (i < n) { ops.push(['-', A[i], i, j]); i++; }
  while (j < m) { ops.push(['+', Bv[j], i, j]); j++; }
  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === ' ') { k++; continue; }
    let s = Math.max(0, k - ctx), e = k;
    while (e < ops.length) {
      if (ops[e][0] !== ' ') { e++; continue; }
      let run = 0; while (e + run < ops.length && ops[e + run][0] === ' ') run++;
      if (run > ctx * 2 || e + run >= ops.length) { e = Math.min(ops.length, e + ctx); break; }
      e += run;
    }
    const hunk = ops.slice(s, e);
    const aStart = hunk[0][2] + 1, bStart = hunk[0][3] + 1;
    out.push(`@@ -${aStart},${hunk.filter((o) => o[0] !== '+').length} +${bStart},${hunk.filter((o) => o[0] !== '-').length} @@`);
    for (const o of hunk) out.push(o[0] + o[1]);
    k = e;
  }
  return out.join('\n');
}

module.exports = { parseEdits, applyBlock, computeEdits, unifiedDiff };
