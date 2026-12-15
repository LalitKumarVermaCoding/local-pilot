'use strict';
// Finds the app's screens so you can pick "LoginScreen" instead of describing it.
// Android: Activities, Fragments, @Composable *Screen/*Page/*Route, Navigation routes, screen layouts.
// iOS: SwiftUI Views (screen-level), UIViewControllers. Web/RN: React Navigation screens,
// react-router routes, Next.js pages/app routes, components in screens/pages/views folders.
// Flutter: StatelessWidget/StatefulWidget *Screen/*Page.

const fs = require('fs');
const path = require('path');

const PLATFORM = { kotlin: 'Android', java: 'Android', xml: 'Android', swift: 'iOS', objc: 'iOS', js: 'Web/RN', dart: 'Flutter' };

function lineAt(text, idx) { let n = 1; for (let i = 0; i < idx && i < text.length; i++) if (text.charCodeAt(i) === 10) n++; return n; }

function scanFile(rel, text, lang) {
  const out = [];
  const add = (name, kind, idx, extra = {}) => out.push({ name, kind, file: rel, line: lineAt(text, idx), platform: PLATFORM[lang] || 'Other', ...extra });
  let m;
  const each = (re, fn) => { re.lastIndex = 0; while ((m = re.exec(text))) fn(m); };
  const base = path.basename(rel).replace(/\.[^.]+$/, '');

  if (lang === 'kotlin') {
    each(/class\s+(\w+)\s*(?:<[^>]*>)?\s*(?:\([^)]*\))?\s*:\s*(?:[\w.]+\.)?(\w*(Activity|Fragment))\b/g, (x) => add(x[1], x[3], x.index));
    each(/@Composable\s*(?:\r?\n\s*)*(?:(?:private|internal|public)\s+)?fun\s+(\w+(?:Screen|Page|Route|Dialog|Sheet))\s*\(/g, (x) => add(x[1], 'Composable', x.index));
    each(/composable\s*\(\s*(?:route\s*=\s*)?"([^"]+)"[^)]*\)\s*\{\s*(\w+)?/g, (x) => {
      if (x[2] && /^[A-Z]/.test(x[2])) add(x[2], 'Composable', x.index, { route: x[1], declaredIn: rel });
      else add(x[1], 'Nav route', x.index, { route: x[1] });
    });
  } else if (lang === 'java') {
    each(/class\s+(\w+)\s+extends\s+(\w*(Activity|Fragment))\b/g, (x) => add(x[1], x[3], x.index));
  } else if (lang === 'xml') {
    if (/\/res\/layout[^/]*\/(activity|fragment|screen)_\w+\.xml$/.test(rel)) add(base, 'Layout', 0);
  } else if (lang === 'swift') {
    each(/struct\s+(\w+)\s*:\s*(?:[\w\s,]*,\s*)?View\b/g, (x) => {
      if (/(Screen|Page)$/.test(x[1]) || (/View$/.test(x[1]) && x[1] === base)) add(x[1], 'SwiftUI View', x.index);
    });
    each(/class\s+(\w+)\s*:\s*(?:\w+\.)?(\w*ViewController)\b/g, (x) => add(x[1], 'ViewController', x.index));
  } else if (lang === 'objc') {
    each(/@interface\s+(\w+)\s*:\s*(\w*ViewController)\b/g, (x) => add(x[1], 'ViewController', x.index));
  } else if (lang === 'dart') {
    each(/class\s+(\w+(?:Screen|Page|View))\s+extends\s+(StatelessWidget|StatefulWidget|ConsumerWidget|HookWidget)/g, (x) => add(x[1], 'Widget', x.index));
  } else if (lang === 'js') {
    const imports = {};
    each(/import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g, (x) => {
      if (x[1]) imports[x[1]] = x[3];
      if (x[2]) x[2].split(',').map((n) => n.trim().split(/\s+as\s+/).pop()).filter(Boolean).forEach((n) => { imports[n] = x[3]; });
    });
    const add0 = add;
    // remember where route components are imported from, to find the right file later
    const addR = (name, kind, idx, extra) => add0(name, kind, idx, { ...extra, importSpec: imports[name] });
    // React Navigation: <Stack.Screen name="Login" component={LoginScreen} />
    each(/<\w+\.Screen\b[^>]*?name=\{?["'`]([^"'`]+)["'`]\}?[^>]*?component=\{(\w+)\}/g, (x) => addR(x[2], 'Nav screen', x.index, { route: x[1], declaredIn: rel }));
    // react-router v6 JSX
    each(/<Route\b[^>]*?path=["']([^"']*)["'][^>]*?element=\{\s*<(\w+)/g, (x) => addR(x[2], 'Route', x.index, { route: x[1], declaredIn: rel }));
    // object routes { path: '/x', element: <X/> } or component: X
    each(/path:\s*["']([^"']+)["'][^}]{0,200}?(?:element:\s*<\s*(\w+)|component:\s*(\w+))/g, (x) => addR(x[2] || x[3], 'Route', x.index, { route: x[1], declaredIn: rel }));
    // nav labels: <Link to="/products">Menu</Link>  -> the /products screen is also called "Menu"
    each(/<(?:Link|NavLink|a)\b[^>]*?(?:to|href)=["'](\/[^"']*)["'][^>]*>\s*([^<{]{2,40}?)\s*</g, (x) => out.push({ labelFor: x[1], label: x[2].trim() }));
    // Next.js
    const nextPages = /(^|\/)pages\/(?!api\/|_app|_document)(.+)\.(jsx?|tsx?)$/.exec(rel);
    const nextApp = /(^|\/)app\/(.*?)\/?page\.(jsx?|tsx?)$/.exec(rel);
    if (nextApp) add(nextApp[2] ? '/' + nextApp[2] : '/', 'Next page', 0, { route: '/' + nextApp[2] });
    else if (nextPages && /\.(jsx|tsx)$/.test(rel)) add('/' + nextPages[2].replace(/\/?index$/, ''), 'Next page', 0, { route: '/' + nextPages[2].replace(/\/?index$/, '') });
    // components living in screens/pages/views folders
    if (/(^|\/)(screens|pages|views|routes|features)\//i.test(rel) && /\.(jsx|tsx|vue|svelte)$/.test(rel)) {
      each(/export\s+(?:default\s+)?(?:function|const|class)\s+([A-Z]\w*)/g, (x) => add(x[1], 'Screen', x.index));
    }
  }
  return out;
}

/** Returns [{ name, kind, platform, file, line, route? }] using the files the index knows. */
function findScreens(index) {
  const all = [];
  for (const [rel, f] of Object.entries(index.files)) {
    if (!PLATFORM[f.lang]) continue;
    let text;
    try { text = fs.readFileSync(path.join(index.root, rel), 'utf8'); } catch { continue; }
    all.push(...scanFile(rel, text, f.lang));
  }
  const labels = all.filter((x) => x.labelFor);
  for (let k = all.length - 1; k >= 0; k--) if (all[k].labelFor) all.splice(k, 1);
  // route entries point at a component declared elsewhere: resolve to the component's own file
  const files = index.files;
  const symLine = (rel, name) => ((files[rel].symbols.find((y) => y.name === name) || {}).line || 1);
  for (const s of all) {
    if (!s.declaredIn) continue;
    let target = null;
    if (s.importSpec && s.importSpec.startsWith('.')) {
      const baseP = path.posix.normalize(path.posix.join(path.posix.dirname(s.declaredIn), s.importSpec));
      for (const ext of ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']) if (files[baseP + ext]) { target = baseP + ext; break; }
    }
    if (!target) {
      // same platform, prefer files whose name matches the component
      const cands = Object.entries(files).filter(([rel, f]) => rel !== s.declaredIn && PLATFORM[f.lang] === s.platform && f.symbols.some((y) => y.name === s.name));
      cands.sort((a, b) => (path.basename(b[0]).startsWith(s.name) ? 1 : 0) - (path.basename(a[0]).startsWith(s.name) ? 1 : 0));
      if (cands[0]) target = cands[0][0];
    }
    if (target) { s.file = target; s.line = symLine(target, s.name); }
  }
  // merge duplicates (same component found as route + screen), keep route info
  const byKey = new Map();
  for (const s of all) {
    const k = s.name + '|' + s.file;
    const prev = byKey.get(k);
    if (!prev) byKey.set(k, { ...s });
    else { if (s.route && !prev.route) prev.route = s.route; if (prev.kind === 'Screen' && s.kind !== 'Screen') prev.kind = s.kind; }
  }
  // a Nav route string (Compose) with no component of its own is only useful if nothing else names it
  const list = [...byKey.values()].map(({ declaredIn, importSpec, ...s }) => s);
  for (const s of list) {
    const al = labels.filter((l) => s.route && l.labelFor === s.route).map((l) => l.label);
    if (al.length) s.aliases = [...new Set(al)];
  }
  return list.sort((a, b) => a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
}

/**
 * Guess the screen a request talks about: "the menu page", "on the login screen", "LoginScreen".
 * Only fires when the name/alias is used together with page/screen/view/tab (or as the exact
 * component name), so "cart icon in the header" does not grab the Cart screen.
 */
function matchScreen(query, screens, activeFile) {
  const q = ' ' + query.toLowerCase().replace(/[^a-z0-9/ ]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  const ext = activeFile ? path.extname(activeFile).toLowerCase() : '';
  const prefer = /\.(kt|java|xml)$/.test(ext) ? 'Android' : /\.(swift|m|mm)$/.test(ext) ? 'iOS' : /\.(jsx?|tsx?|vue|svelte)$/.test(ext) ? 'Web/RN' : ext === '.dart' ? 'Flutter' : null;
  let best = null, bestLen = 0;
  for (const s of screens) {
    const bonus = prefer && s.platform === prefer ? 1000 : 0; // the platform you are working in wins
    const spaced = s.name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    if (q.includes(' ' + spaced + ' ') && spaced.includes(' ') && spaced.length + 50 + bonus > bestLen) { best = s; bestLen = spaced.length + 50 + bonus; continue; }
    if (s.kind === 'Layout' || s.kind === 'Nav route') continue;
    if (new RegExp('\\b' + s.name + '\\b').test(query)) { if (s.name.length + 100 + bonus > bestLen) { best = s; bestLen = s.name.length + 100 + bonus; } continue; }
    const stem = s.name.replace(/(Screen|Page|View|Activity|Fragment|ViewController|Controller|Route)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().trim();
    const names = [stem, ...(s.aliases || []).map((a) => a.toLowerCase())].filter((n) => n && n.length >= 3);
    if (s.route && s.route.length > 1 && !s.route.includes(':')) names.push(s.route.toLowerCase());
    for (const n of names) {
      const re = new RegExp(' ' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' (page|screen|view|tab|section)s? ');
      if ((re.test(q) || q.includes(' ' + n + ' ') && n.startsWith('/')) && n.length + bonus > bestLen) { best = s; bestLen = n.length + bonus; }
    }
  }
  return best;
}

module.exports = { findScreens, scanFile, matchScreen };
