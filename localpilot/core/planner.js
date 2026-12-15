'use strict';
// Plan mode: turn "build X" into an ordered, editable list of small steps (each = one queued
// edit task). The planner sees a compact overview of the repo — folder tree, key symbols,
// screens/routes, package.json, and one representative file for code style — never the whole repo.

const fs = require('fs');
const path = require('path');
const { stripThinking } = require('./llm');
const { skillBlock } = require('./skill');

const PLANNER_PROMPT = `You are a senior engineer planning a change in an existing repository (Android, iOS, React/web).
Break the user's request into small, ordered implementation steps that another (slower) coding model will do one at a time.

Reply with ONLY this JSON, no prose before or after:
{
  "goal": "one sentence",
  "steps": [
    { "title": "short imperative title",
      "details": "what exactly to build or change, names of components/classes/functions, props, where it is wired in",
      "files": [ { "path": "src/components/Thing.jsx", "action": "create" }, { "path": "src/App.jsx", "action": "modify" } ] }
  ],
  "notes": "optional: anything the user must do by hand (e.g. a package to install)"
}

Rules:
- 2 to 8 steps. Each step touches at most 3 files and is small enough to write in one go.
- Order matters: create a file before any step that imports or uses it. Wiring (routes, navigation links, exports) comes after the thing it wires.
- Use the existing folder structure, naming, state management and styling shown in the overview. Reuse existing components instead of duplicating them.
- Paths must be relative to the repo root. "modify" only for files that exist in the overview; "create" for new files.
- No package installs unless unavoidable; if needed, mention them in "notes" instead of a step.
- Do not write code here. Plan only.`;

// ------------------------------------------------------------------ repo overview
function fileTree(index, maxChars = 2600) {
  const dirs = new Map();
  for (const rel of Object.keys(index.files).sort()) {
    const d = path.posix.dirname(rel);
    if (!dirs.has(d)) dirs.set(d, []);
    dirs.get(d).push(path.posix.basename(rel));
  }
  let out = '';
  for (const [d, files] of dirs) {
    const shown = files.length > 14 ? files.slice(0, 14).join(', ') + `, … (+${files.length - 14})` : files.join(', ');
    const line = `${d === '.' ? '(root)' : d}/: ${shown}\n`;
    if (out.length + line.length > maxChars) { out += '…\n'; break; }
    out += line;
  }
  return out;
}

function packageSummary(root) {
  const out = [];
  for (const dir of ['', 'web', 'app', 'frontend', 'client']) {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')); } catch { continue; }
    const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
    out.push(`${dir || '.'}/package.json — scripts: ${Object.keys(pkg.scripts || {}).join(', ') || 'none'}; deps: ${deps.slice(0, 30).join(', ') || 'none'}`);
  }
  for (const f of ['build.gradle', 'app/build.gradle', 'build.gradle.kts', 'app/build.gradle.kts', 'pubspec.yaml', 'Podfile', 'Package.swift']) {
    if (fs.existsSync(path.join(root, f))) out.push(`${f} present`);
  }
  return out.join('\n');
}

function relevantSymbols(index, request, max = 18) {
  const hits = index.bm25(request, 60);
  const seen = new Set();
  const lines = [];
  for (const h of hits) {
    const f = index.chunks[h.id].file;
    if (seen.has(f)) continue;
    seen.add(f);
    const syms = (index.files[f].symbols || []).slice(0, 8).map((s) => s.name).join(', ');
    lines.push(`- ${f}${syms ? ': ' + syms : ''}`);
    if (lines.length >= max) break;
  }
  return { text: lines.join('\n'), files: [...seen] };
}

/** One real file so the planner (and later steps) follow the project's style. */
function styleSample(index, preferFiles, maxChars = 2400) {
  const cands = [...preferFiles, ...Object.keys(index.files)].filter((f) => /\.(jsx|tsx|kt|swift|dart|vue|ts|js)$/.test(f) && !/test|spec|vendor|\.min\./i.test(f));
  for (const f of cands) {
    let t;
    try { t = fs.readFileSync(path.join(index.root, f), 'utf8'); } catch { continue; }
    if (t.length < 200) continue;
    return { file: f, text: t.length > maxChars ? t.slice(0, maxChars) + '\n// …' : t };
  }
  return null;
}

function buildPlanMessages(index, request, { screens = [], noThink = true, skill = null } = {}) {
  const rel = relevantSymbols(index, request);
  const sample = styleSample(index, rel.files);
  const scr = screens.slice(0, 40).map((s) => `${s.name} (${s.platform} ${s.kind}${s.route ? ' ' + s.route : ''}) — ${s.file}`).join('\n');
  let user = `## Repository overview\n### Folders and files\n${fileTree(index)}\n`;
  const pkg = packageSummary(index.root);
  if (pkg) user += `### Project files\n${pkg}\n\n`;
  if (scr) user += `### Screens / routes\n${scr}\n\n`;
  if (rel.text) user += `### Files most related to the request (with their classes/functions)\n${rel.text}\n\n`;
  if (sample) user += `### Example of the code style (${sample.file})\n\`\`\`\n${sample.text}\n\`\`\`\n\n`;
  user += `## Request\n${request}`;
  if (noThink) user += '\n/no_think';
  return [{ role: 'system', content: PLANNER_PROMPT + skillBlock(skill) }, { role: 'user', content: user }];
}

// ------------------------------------------------------------------ parsing
function tryJson(s) {
  try { return JSON.parse(s); } catch { /* fall through */ }
  // common small-model slips: trailing commas, comments, smart quotes
  const fixed = s.replace(/\/\/[^\n"]*$/gm, '').replace(/,\s*([}\]])/g, '$1').replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  try { return JSON.parse(fixed); } catch { return null; }
}

function fromMarkdown(text) {
  // "1. Title — details" lines with optional "Files: a (create), b" lines
  const steps = [];
  let cur = null;
  for (const ln of text.split('\n')) {
    const m = /^\s*(?:#+\s*)?(?:step\s*)?(\d+)[.):]\s+(.+)$/i.exec(ln);
    if (m) { cur = { title: m[2].replace(/\*\*/g, '').trim(), details: '', files: [] }; steps.push(cur); continue; }
    if (!cur) continue;
    const f = /^\s*[-*]?\s*files?\s*:\s*(.+)$/i.exec(ln);
    if (f) {
      for (const part of f[1].split(',')) {
        const p = part.trim().replace(/[`*]/g, '');
        const pm = /^(\S+\.\w+)(?:\s*\((create|new|modify|edit|update)\))?/i.exec(p);
        if (pm) cur.files.push({ path: pm[1], action: /create|new/i.test(pm[2] || '') ? 'create' : 'modify' });
      }
    } else if (ln.trim()) cur.details += (cur.details ? ' ' : '') + ln.trim().replace(/^[-*]\s*/, '');
  }
  return steps.length ? { goal: '', steps } : null;
}

/**
 * Parse model output into a plan and check it against the index.
 * -> { goal, notes, steps:[{ id, title, details, files:[{path, action, exists}], enabled }] } or null
 */
function parsePlan(raw, index) {
  const text = stripThinking(raw).replace(/^```(?:json)?\s*|```\s*$/gm, '');
  let plan = null;
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) plan = tryJson(text.slice(a, b + 1));
  if (!plan || !Array.isArray(plan.steps)) plan = fromMarkdown(text);
  if (!plan || !plan.steps || !plan.steps.length) return null;
  const steps = plan.steps.slice(0, 12).map((s, i) => {
    const files = (Array.isArray(s.files) ? s.files : []).map((f) => (typeof f === 'string' ? { path: f } : f))
      .filter((f) => f && f.path)
      .map((f) => {
        const clean = String(f.path).replace(/^\.?\//, '').trim();
        const resolved = index ? index.resolvePath(clean) : null;
        return { path: resolved || clean, action: resolved ? 'modify' : (f.action === 'modify' ? 'modify' : 'create'), exists: !!resolved };
      });
    return { id: 's' + (i + 1), title: String(s.title || `Step ${i + 1}`).trim(), details: String(s.details || s.description || '').trim(), files, enabled: true };
  });
  const ordered = orderByCreation(steps);
  // a new file is created by the first step that mentions it; later steps modify it
  const created = new Set();
  for (const s of ordered) for (const f of s.files) {
    if (f.exists) continue;
    if (created.has(f.path)) f.action = 'modify'; else { f.action = 'create'; created.add(f.path); }
  }
  return { goal: String(plan.goal || '').trim(), notes: String(plan.notes || '').trim(), steps: ordered };
}

/** If a step modifies a file that a later step creates, move the creating step first. */
function orderByCreation(steps) {
  const out = [...steps];
  for (let guard = 0; guard < 20; guard++) {
    let moved = false;
    for (let i = 0; i < out.length && !moved; i++) {
      for (const f of out[i].files.filter((x) => x.action === 'modify' && !x.exists)) {
        const j = out.findIndex((s, k) => k > i && s.files.some((x) => x.path === f.path && x.action === 'create'));
        if (j > i) { const [s] = out.splice(j, 1); out.splice(i, 0, s); moved = true; break; }
      }
    }
    if (!moved) break;
  }
  return out;
}

/** Instructions given to the coding model for one step of a plan. */
function stepInstructions(plan, step, doneTitles) {
  const n = plan.steps.findIndex((s) => s.id === step.id) + 1;
  const list = plan.steps.filter((s) => s.enabled !== false).map((s, i) => `${i + 1}. ${s.title}${doneTitles.has(s.id) ? ' (done)' : s.id === step.id ? '  <-- this step' : ''}`).join('\n');
  const files = step.files.map((f) => `${f.path} (${f.action === 'create' && !f.exists ? 'create — use an empty SEARCH section' : 'modify'})`).join(', ');
  return `This is step ${n} of a plan. Overall goal: ${plan.goal || '(see steps)'}\nPlan:\n${list}\n\n` +
    `Do ONLY this step now: ${step.title}\n${step.details}\n` + (files ? `Files for this step: ${files}\n` : '') +
    'Match the existing code style. Do not do other steps.';
}

module.exports = { buildPlanMessages, parsePlan, stepInstructions, fileTree, PLANNER_PROMPT };
