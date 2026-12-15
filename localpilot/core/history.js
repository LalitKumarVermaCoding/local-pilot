'use strict';
// Persistent request history: <repo>/.localpilot/history.json + one snapshot file per request
// with the before/after text of every file it touched. Powers the History panel (diff, re-run,
// apply later, revert any step) and survives VS Code restarts.

const fs = require('fs');
const path = require('path');
const { undoChange } = require('./gitsafe');

const MAX_ENTRIES = 300;

class History {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, '.localpilot', 'history');
    this.file = path.join(root, '.localpilot', 'history.json');
    this.entries = [];
    this.load();
  }

  load() {
    try { this.entries = JSON.parse(fs.readFileSync(this.file, 'utf8')).entries || []; } catch { this.entries = []; }
    // anything that was mid-flight when VS Code closed is no longer running
    for (const e of this.entries) if (e.status === 'running' || e.status === 'queued') e.status = 'cancelled';
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const gi = path.join(this.root, '.localpilot', '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n');
    if (this.entries.length > MAX_ENTRIES) {
      for (const old of this.entries.splice(0, this.entries.length - MAX_ENTRIES)) {
        try { fs.unlinkSync(this._snapPath(old.id)); } catch { /* none */ }
      }
    }
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: this.entries }, null, 1));
    fs.renameSync(tmp, this.file);
  }

  _snapPath(id) { return path.join(this.dir, id.replace(/[^\w-]/g, '_') + '.json'); }

  add(entry) { const e = { time: Date.now(), status: 'queued', ...entry }; this.entries.push(e); this.save(); return e; }
  get(id) { return this.entries.find((e) => e.id === id) || null; }
  update(id, patch) { const e = this.get(id); if (e) { Object.assign(e, patch); this.save(); } return e; }
  remove(id) { this.entries = this.entries.filter((e) => e.id !== id); try { fs.unlinkSync(this._snapPath(id)); } catch { /* none */ } this.save(); }
  list(limit = 100) { return this.entries.slice(-limit).reverse(); }

  /** files: [{ rel, before, after }] (before null = new file) */
  saveSnapshot(id, files, extra = {}) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this._snapPath(id), JSON.stringify({ files, ...extra }));
  }
  snapshot(id) { try { return JSON.parse(fs.readFileSync(this._snapPath(id), 'utf8')); } catch { return null; } }

  /**
   * Work out how to undo one applied request given what is on disk now.
   * Returns [{ rel, text|null (null = delete file), ok, conflict, already }]
   */
  revertPlan(id) {
    const snap = this.snapshot(id);
    if (!snap) return [];
    return snap.files.map((f) => {
      let current = null;
      try { current = fs.readFileSync(path.join(this.root, f.rel), 'utf8'); } catch { /* deleted */ }
      if (f.before === null) {
        // file was created by this step
        if (current === null) return { rel: f.rel, text: null, ok: true, already: true };
        if (current === f.after) return { rel: f.rel, text: null, ok: true };
        return { rel: f.rel, text: current, ok: false, conflict: true };
      }
      if (current === null) return { rel: f.rel, text: f.before, ok: true };
      const r = undoChange(current, f.before, f.after);
      return { rel: f.rel, text: r.text, ok: r.ok, conflict: !!r.conflict, already: !!r.already };
    });
  }
}

module.exports = { History };
