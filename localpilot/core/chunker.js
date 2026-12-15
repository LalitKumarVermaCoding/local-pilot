'use strict';
// Splits source files into retrieval chunks that follow code structure
// (classes, functions, composables, SwiftUI views, React components),
// and extracts a symbol table (name -> line) for fast "which class/screen" lookups.

const path = require('path');

// One regex per language family. Group 1 = symbol name.
const SYMBOL_PATTERNS = {
  js: [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Z][\w$]*)\s*(?::[^=]+)?=\s*(?:styled|React\.memo|memo|forwardRef|StyleSheet\.create|createStyles|makeStyles)/,
    /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  ],
  kotlin: [
    /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|open|abstract|sealed|data|inner|enum|annotation|override|suspend|inline)\s+)*(?:class|object|interface)\s+([A-Za-z_]\w*)/,
    /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|open|abstract|override|suspend|inline)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/,
    /^\s*(?:(?:private|internal|public)\s+)?val\s+([A-Z]\w*)\s*=\s*Color\(/,
  ],
  java: [
    /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/,
    /^\s*(?:(?:public|private|protected|static|final|synchronized|abstract)\s+)+[\w<>\[\],\s]+\s+([a-zA-Z_]\w*)\s*\([^;]*$/,
  ],
  swift: [
    /^\s*(?:(?:public|private|fileprivate|internal|open|final|@\w+)\s+)*(?:class|struct|enum|protocol|extension|actor)\s+([A-Za-z_]\w*)/,
    /^\s*(?:(?:public|private|fileprivate|internal|open|final|static|override|mutating|@\w+)\s+)*func\s+([A-Za-z_]\w*)/,
    /^\s*(?:(?:public|private|fileprivate|static)\s+)*(?:let|var)\s+([A-Za-z_]\w*)\s*(?::\s*some\s+View)/,
  ],
  objc: [
    /^\s*@(?:interface|implementation|protocol)\s+([A-Za-z_]\w*)/,
    /^\s*[-+]\s*\([^)]*\)\s*([A-Za-z_]\w*)/,
  ],
  dart: [
    /^\s*(?:abstract\s+)?(?:class|mixin|enum|extension)\s+([A-Za-z_]\w*)/,
    /^\s*(?:static\s+)?(?:Future<[^>]*>|Widget|void|[A-Z]\w*(?:<[^>]*>)?)\s+([a-zA-Z_]\w*)\s*\(/,
  ],
  py: [
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
    /^\s*class\s+([A-Za-z_]\w*)/,
  ],
  css: [/^\s*([.#][A-Za-z_][\w-]*)[^{]*\{/],
  xml: [
    /android:id="@\+?id\/([A-Za-z_]\w*)"/,
    /<(?:color|string|dimen|style)\s+name="([A-Za-z_][\w.]*)"/,
  ],
};

const EXT_LANG = {
  '.js': 'js', '.jsx': 'js', '.ts': 'js', '.tsx': 'js', '.mjs': 'js', '.cjs': 'js', '.vue': 'js', '.svelte': 'js',
  '.kt': 'kotlin', '.kts': 'kotlin', '.java': 'java', '.swift': 'swift', '.m': 'objc', '.mm': 'objc', '.h': 'objc',
  '.dart': 'dart', '.py': 'py', '.css': 'css', '.scss': 'css', '.less': 'css', '.xml': 'xml',
};

function langOf(rel) { return EXT_LANG[path.extname(rel).toLowerCase()] || 'text'; }

function extractSymbols(lines, lang) {
  const pats = SYMBOL_PATTERNS[lang];
  const syms = [];
  if (!pats) return syms;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.length > 400) continue;
    for (const re of pats) {
      const m = re.exec(ln);
      if (m && m[1] && !['if', 'for', 'while', 'switch', 'return', 'catch', 'else'].includes(m[1])) {
        syms.push({ name: m[1], line: i + 1, indent: ln.length - ln.trimStart().length });
        break;
      }
    }
  }
  return syms;
}

/**
 * Chunk a file. Boundaries are placed at symbol starts with low indentation,
 * then oversized pieces are split with overlap. Returns
 * [{ startLine, endLine, text, symbols: [names] }] (1-based inclusive lines).
 */
function chunkFile(rel, content, opts = {}) {
  const target = opts.targetLines || 60;
  const maxLines = opts.maxLines || 120;
  const overlap = opts.overlap || 8;
  const lines = content.split(/\r?\n/);
  const lang = langOf(rel);
  const symbols = extractSymbols(lines, lang);

  if (lines.length <= maxLines) {
    return { lang, symbols, chunks: [{ startLine: 1, endLine: lines.length, text: content, symbols: symbols.map((s) => s.name) }] };
  }

  // candidate boundaries: low-indent symbol lines (include preceding annotations/comments)
  const minIndent = symbols.length ? Math.min(...symbols.map((s) => s.indent)) : 0;
  const bounds = new Set([1]);
  for (const s of symbols) {
    if (s.indent <= minIndent + 4) {
      let start = s.line;
      while (start > 1 && /^\s*(@|\/\/|\/\*|\*|#|\/\/\/)/.test(lines[start - 2])) start--;
      bounds.add(start);
    }
  }
  const sorted = [...bounds].sort((a, b) => a - b);
  const segments = [];
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const e = (i + 1 < sorted.length ? sorted[i + 1] - 1 : lines.length);
    if (e >= s) segments.push([s, e]);
  }
  // merge tiny segments, split big ones
  const merged = [];
  for (const seg of segments) {
    const last = merged[merged.length - 1];
    if (last && (last[1] - last[0] + 1) + (seg[1] - seg[0] + 1) <= target) last[1] = seg[1];
    else merged.push([...seg]);
  }
  const chunks = [];
  for (const [s, e] of merged) {
    if (e - s + 1 <= maxLines) chunks.push([s, e]);
    else {
      for (let a = s; a <= e; a += target - overlap) {
        const b = Math.min(e, a + target - 1);
        chunks.push([a, b]);
        if (b === e) break;
      }
    }
  }
  return {
    lang,
    symbols,
    chunks: chunks.map(([s, e]) => ({
      startLine: s,
      endLine: e,
      text: lines.slice(s - 1, e).join('\n'),
      symbols: symbols.filter((x) => x.line >= s && x.line <= e).map((x) => x.name),
    })),
  };
}

module.exports = { chunkFile, extractSymbols, langOf };
