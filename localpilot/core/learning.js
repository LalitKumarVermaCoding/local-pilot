'use strict';
// Self-learning. LocalPilot watches what goes wrong and turns it into short "lessons" that are
// added to future prompts, so the model stops repeating the same mistakes.
//
// Two kinds of lessons, stored in two places:
//   - model habits (edit-format mistakes: line numbers in SEARCH, "..." placeholders, wrong paths)
//     -> per model, shared across all repos:  <global>/models/<model>.json
//   - project lessons (code mistakes: "use ./router not react-router-dom", "prices use toFixed(2)")
//     -> per repo:  <repo>/.localpilot/lessons.json
// Where lessons come from:
//   heuristics on the model's answer   (no extra model call)
//   reflection: after a fixed error, a rejected/reverted change (with your reason), or your own
//   correction right after Apply, one short background model call writes ONE specific rule.
// Every lesson is visible in the "Learned" tab: edit, switch off, delete, or promote to the rules file.

const fs = require('fs');
const path = require('path');
const { tokenize } = require('./tokenize');

// ------------------------------------------------------------------ format habits (heuristics)
const HABITS = {
  lineNumbers: 'Never put line numbers in SEARCH or REPLACE. Copy the code lines only.',
  ellipsis: 'Never use "..." or "// ..." placeholders in SEARCH. Copy every line of the block exactly.',
  noPath: 'Always put the file path on its own line directly before <<<<<<< SEARCH.',
  shortPath: 'Use the full repo-relative path exactly as shown in the "### path" headers, not just the file name.',
  indent: 'Copy indentation exactly (spaces vs tabs, number of spaces) in SEARCH.',
  noBlocks: 'Answer with SEARCH/REPLACE blocks. Do not paste whole files or plain code listings.',
  searchMiss: 'SEARCH must be copied from the code shown, not written from memory. Keep it to the few lines that change.',
  needAgain: 'Before answering NEED:, check the excerpts already given. The file is usually there.',
};

/**
 * Look at one agent result and return the format habits it showed.
 * res: agent.run() result (answer, files, failures, needs, signals)
 */
function detectHabits(res) {
  const out = new Set();
  const a = res.answer || '';
  const searches = [...a.matchAll(/<{5,9}\s*SEARCH\s*\n([\s\S]*?)\n\s*={5,9}/g)].map((m) => m[1]);
  if (searches.some((s) => s.split('\n').filter((l) => l.trim()).length >= 2 && s.split('\n').filter((l) => l.trim()).every((l) => /^\s*\d+\s*[:|.]?\s/.test(l)))) out.add('lineNumbers');
  if (searches.some((s) => /^\s*(\/\/|#|\/\*)?\s*\.\.\.\s*(\*\/)?\s*$/m.test(s) || /…/.test(s))) out.add('ellipsis');
  if ((res.failures || []).some((f) => /No file name/.test(f.error))) out.add('noPath');
  if ((res.failures || []).some((f) => /not found in file/.test(f.error))) out.add('searchMiss');
  if ((res.signals && res.signals.shortPaths) > 0) out.add('shortPath');
  if ((res.files || []).some((f) => (f.applied || []).some((x) => /indent|blank-line/.test(x.how)))) out.add('indent');
  if (!searches.length && /```[\w]*\n[\s\S]{200,}```/.test(a) && !(res.needs || []).length) out.add('noBlocks');
  if (res.signals && res.signals.needAlreadySent) out.add('needAgain');
  return [...out];
}

// ------------------------------------------------------------------ store
const sim = (a, b) => {
  const A = new Set(tokenize(a)), B = new Set(tokenize(b));
  if (!A.size || !B.size) return 0;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
};

class LessonStore {
  /** repoRoot: workspace; globalDir: extension global storage (or ~/.localpilot) */
  constructor(repoRoot, globalDir) {
    this.repoFile = repoRoot ? path.join(repoRoot, '.localpilot', 'lessons.json') : null;
    this.globalDir = globalDir;
  }

  _modelFile(model) { return path.join(this.globalDir, 'models', String(model || 'default').replace(/[^\w.-]+/g, '_') + '.json'); }
  _read(f, def) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } }
  _write(f, data) { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(data, null, 1)); fs.renameSync(t, f); }

  repo() { return this.repoFile ? this._read(this.repoFile, { lessons: [] }) : { lessons: [] }; }
  model(model) { return this._read(this._modelFile(model), { model, lessons: [], stats: {}, habits: {} }); }
  saveRepo(d) { if (this.repoFile) this._write(this.repoFile, d); }
  saveModel(model, d) { this._write(this._modelFile(model), d); }

  /** All lessons visible for this model: project + model habits. */
  list(model) {
    const r = this.repo().lessons.map((l) => ({ ...l, scope: 'project' }));
    const m = this.model(model).lessons.map((l) => ({ ...l, scope: 'model' }));
    return [...m, ...r];
  }

  /** Add or reinforce a lesson. Similar text (Jaccard > .55) bumps the count instead of duplicating. */
  add({ text, scope = 'project', model, kind = 'code', source = 'manual', example = '' }) {
    text = String(text || '').trim().replace(/^[-*•]\s*/, '').replace(/\s+/g, ' ');
    if (text.length < 8) return null;
    const isModel = scope === 'model';
    const doc = isModel ? this.model(model) : this.repo();
    const hit = doc.lessons.find((l) => l.text === text || sim(l.text, text) > 0.55);
    let lesson;
    if (hit) {
      hit.count = (hit.count || 1) + 1; hit.lastSeen = Date.now();
      if (example && !hit.example) hit.example = example.slice(0, 600);
      lesson = hit;
    } else {
      lesson = { id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text, kind, source, model: model || '', count: 1, active: true, createdAt: Date.now(), lastSeen: Date.now(), example: example.slice(0, 600) };
      doc.lessons.push(lesson);
    }
    if (isModel) this.saveModel(model, doc); else this.saveRepo(doc);
    return { lesson: { ...lesson, scope }, isNew: !hit };
  }

  update(id, patch, model) {
    for (const [doc, save] of [[this.repo(), (d) => this.saveRepo(d)], [this.model(model), (d) => this.saveModel(model, d)]]) {
      const l = doc.lessons.find((x) => x.id === id);
      if (l) { Object.assign(l, patch); save(doc); return l; }
    }
    return null;
  }

  remove(id, model) {
    const r = this.repo(); const n = r.lessons.length; r.lessons = r.lessons.filter((x) => x.id !== id);
    if (r.lessons.length !== n) { this.saveRepo(r); return true; }
    const m = this.model(model); const k = m.lessons.length; m.lessons = m.lessons.filter((x) => x.id !== id);
    if (m.lessons.length !== k) { this.saveModel(model, m); return true; }
    return false;
  }

  /** Record a format habit: becomes an active model lesson once seen twice (one-offs are noise). */
  habit(model, key, example) {
    const doc = this.model(model);
    doc.habits[key] = (doc.habits[key] || 0) + 1;
    this.saveModel(model, doc);
    if (doc.habits[key] >= 2 && HABITS[key]) return this.add({ text: HABITS[key], scope: 'model', model, kind: 'format', source: 'habit', example });
    return null;
  }

  stat(model, key, inc = 1) {
    const doc = this.model(model);
    doc.stats[key] = (doc.stats[key] || 0) + inc;
    this.saveModel(model, doc);
  }

  /** Model scorecard + concrete tuning suggestions. */
  scorecard(model) {
    const s = this.model(model).stats;
    const req = s.requests || 0;
    const pct = (k) => (req ? Math.round(((s[k] || 0) / req) * 100) : 0);
    const card = {
      model, requests: req, applied: s.applied || 0, rejected: s.rejected || 0, reverted: s.reverted || 0,
      firstTry: req ? Math.round(((s.cleanFirstTry || 0) / req) * 100) : 0,
      repairPct: pct('repairs'), needPct: pct('needRounds'), failPct: pct('noChange'), timeouts: s.timeouts || 0,
      avgSec: s.modelMsCount ? Math.round(s.modelMs / s.modelMsCount / 1000) : 0, fixes: s.fixed || 0,
      habits: this.model(model).habits, suggestions: [],
    };
    if (req >= 5 && card.needPct > 30) card.suggestions.push('The model often asks for more files (NEED). Raise "Context Tokens" by ~2000, or pick the screen before asking.');
    if (req >= 5 && card.repairPct > 30) card.suggestions.push('Many edits needed a repair round. Smaller requests (one change each) work better with this model.');
    if (card.timeouts >= 2) card.suggestions.push('Requests time out. Lower "Context Tokens" / "Max Tokens", or raise "Timeout Sec".');
    if (req >= 5 && card.avgSec > 90) card.suggestions.push(`Answers take ~${card.avgSec}s. Lower "Context Tokens" to speed up, or queue several requests and review later.`);
    if (req >= 8 && card.applied / req < 0.4) card.suggestions.push('Under 40% of proposals get applied. Check the Learned lessons and your rules file; pick screens to steer context.');
    return card;
  }

  /**
   * Lessons for one request: all active model habits + the project lessons most related to the
   * request/files (token overlap), weighted by how often they were seen. Capped by tokens.
   */
  relevant(model, query, files = [], maxTokens = 500) {
    const q = new Set(tokenize(query + ' ' + files.join(' ')));
    const scored = this.list(model).filter((l) => l.active !== false).map((l) => {
      const t = tokenize(l.text + ' ' + (l.files || []).join(' '));
      let overlap = 0; for (const x of new Set(t)) if (q.has(x)) overlap++;
      const base = l.scope === 'model' ? 2 : 0;
      return { l, score: base + overlap * 1.5 + Math.log2(1 + (l.count || 1)) + (l.pinned ? 5 : 0) };
    }).sort((a, b) => b.score - a.score);
    const out = []; let used = 0;
    for (const { l, score } of scored) {
      if (l.scope === 'project' && score < 1.2 && out.length >= 4) continue;
      const cost = Math.ceil(l.text.length / 3.5) + 3;
      if (used + cost > maxTokens) break;
      used += cost; out.push(l);
    }
    return out;
  }
}

function lessonsBlock(lessons) {
  if (!lessons || !lessons.length) return '';
  return '\n\n# Lessons learned from earlier attempts. Do not repeat these mistakes.\n' + lessons.map((l) => `- ${l.text}`).join('\n');
}

// ------------------------------------------------------------------ reflection (one model call)
const REFLECT_PROMPT = `You review mistakes made by a coding assistant in one specific repository.
From the incident below, write ONE rule that would have prevented it next time.
- Max 25 words. Imperative ("Use X…", "Never Y…").
- Be specific to this project: name files, components, functions, APIs, values.
- Generic advice ("write clean code", "test your changes") is useless. If there is no specific, reusable rule, reply exactly: NONE
Reply with the rule only.`;

/**
 * incident: { type: 'fixed-error'|'rejected'|'reverted'|'corrected', request, reason, error, modelDiff, fixDiff, userDiff, files }
 */
function reflectionMessages(incident, noThink = true) {
  const parts = [`Type: ${incident.type}`, `Request: ${incident.request}`];
  if (incident.reason) parts.push(`User's reason: ${incident.reason}`);
  if (incident.modelDiff) parts.push('What the assistant changed:\n```diff\n' + incident.modelDiff.slice(0, 2500) + '\n```');
  if (incident.error) parts.push('Error it caused:\n```\n' + incident.error.slice(-1500) + '\n```');
  if (incident.fixDiff) parts.push('The fix that worked:\n```diff\n' + incident.fixDiff.slice(0, 2000) + '\n```');
  if (incident.userDiff) parts.push("The user's own correction right after:\n```diff\n" + incident.userDiff.slice(0, 2000) + '\n```');
  return [{ role: 'system', content: REFLECT_PROMPT }, { role: 'user', content: parts.join('\n\n') + (noThink ? '\n/no_think' : '') }];
}

function parseReflection(text) {
  const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim().split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
  const clean = t.replace(/^(rule|lesson)\s*:\s*/i, '').replace(/^[-*•"'`]+|["'`]+$/g, '').trim();
  if (!clean || /^none\.?$/i.test(clean) || clean.length < 12) return null;
  if (/^(write|keep) (clean|good|readable) code|^test (your|the) (code|changes)|^follow best practices/i.test(clean)) return null;
  return clean.split(/\s+/).slice(0, 40).join(' ');
}

module.exports = { LessonStore, detectHabits, lessonsBlock, reflectionMessages, parseReflection, HABITS };
