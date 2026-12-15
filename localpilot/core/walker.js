'use strict';
// Walks a repo and returns the source files worth indexing. Node built-ins only.
const fs = require('fs');
const path = require('path');

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'build', 'dist', 'out', '.next', '.nuxt',
  'coverage', '.gradle', '.idea', '.vscode', 'Pods', 'DerivedData', '.build',
  'Carthage', 'xcuserdata', '.dart_tool', '.expo', '.cache', 'vendor', 'target',
  '.localpilot', 'intermediates', 'generated', '__pycache__', '.venv', 'venv',
]);

const DEFAULT_EXTS = new Set([
  // web / react / RN
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.css', '.scss', '.less', '.html',
  // android
  '.kt', '.kts', '.java', '.xml', '.gradle',
  // ios
  '.swift', '.m', '.mm', '.h', '.plist', '.storyboard', '.xib',
  // other common
  '.dart', '.py', '.json', '.yaml', '.yml', '.md', '.sql', '.graphql', '.gql', '.strings',
]);

const SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Podfile.lock']);

function globToRegExp(glob) {
  // tiny glob: ** , * , ?
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

function walk(root, opts = {}) {
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(opts.ignoreDirs || [])]);
  const exts = opts.extensions ? new Set(opts.extensions) : DEFAULT_EXTS;
  const maxBytes = opts.maxFileBytes || 300 * 1024;
  const excludeRes = (opts.exclude || []).map(globToRegExp);
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); }
    catch { continue; }
    for (const e of entries) {
      const childRel = rel ? rel + '/' + e.name : e.name;
      if (excludeRes.some((r) => r.test(childRel))) continue;
      if (e.isDirectory()) {
        if (ignoreDirs.has(e.name) || (e.name.startsWith('.') && e.name !== '.github')) continue;
        if (e.name.endsWith('.xcassets') || e.name.endsWith('.xcodeproj') || e.name.endsWith('.xcworkspace')) continue;
        stack.push(childRel);
      } else if (e.isFile()) {
        if (SKIP_FILES.has(e.name)) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!exts.has(ext)) continue;
        if (e.name.endsWith('.min.js') || e.name.endsWith('.map')) continue;
        let st;
        try { st = fs.statSync(path.join(root, childRel)); } catch { continue; }
        if (st.size > maxBytes) continue;
        out.push({ rel: childRel, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

module.exports = { walk, DEFAULT_EXTS, DEFAULT_IGNORE_DIRS, globToRegExp };
