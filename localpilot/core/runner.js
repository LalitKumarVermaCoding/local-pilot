'use strict';
// Runs the app's build/run command, keeps the recent output so "Fix error" can send it to the model.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const ERROR_RE = /\b(error|exception|failed|failure|fatal|cannot find|undefined is not|unresolved reference|type mismatch|traceback|panic)\b/i;

class Runner extends EventEmitter {
  constructor({ maxLines = 600 } = {}) {
    super();
    this.maxLines = maxLines;
    this.lines = [];
    this.proc = null;
    this.exitCode = null;
    this.command = null;
  }

  get running() { return !!this.proc; }

  _push(text) {
    const parts = text.split(/\r?\n/);
    if (this._partial) { parts[0] = this._partial + parts[0]; }
    this._partial = parts.pop();
    for (const p of parts) this.lines.push(p.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''));
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
    this.emit('output', text);
  }

  async start(command, cwd, env = {}) {
    await this.stop();
    this.lines = []; this._partial = ''; this.exitCode = null; this.command = command;
    const shell = process.platform === 'win32' ? undefined : (process.env.SHELL || (require('fs').existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'));
    const args = process.platform === 'win32' ? ['/c', command] : ['-lc', command];
    const p = spawn(shell || 'cmd.exe', args, { cwd, env: { ...process.env, FORCE_COLOR: '0', ...env }, detached: process.platform !== 'win32' });
    this.proc = p;
    this.emit('start', command);
    p.stdout.on('data', (d) => this._push(d.toString()));
    p.stderr.on('data', (d) => this._push(d.toString()));
    p.on('error', (e) => this._push('\n[runner] ' + e.message + '\n'));
    p.on('close', (code, sig) => {
      if (this._partial) { this.lines.push(this._partial); this._partial = ''; }
      this.exitCode = code;
      if (this.proc === p) this.proc = null;
      this.emit('exit', code, sig);
    });
  }

  stop() {
    return new Promise((resolve) => {
      const p = this.proc;
      if (!p) return resolve();
      const done = () => { clearTimeout(t); resolve(); };
      p.once('close', done);
      try { process.platform === 'win32' ? p.kill() : process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill(); } catch { /* gone */ } }
      const t = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 4000);
    });
  }

  /** Recent output focused on errors: every error line with a little context, else the tail. */
  errorExcerpt(maxChars = 3000) {
    const L = this.lines;
    const keep = new Set();
    L.forEach((l, i) => { if (ERROR_RE.test(l)) for (let k = Math.max(0, i - 2); k <= Math.min(L.length - 1, i + 6); k++) keep.add(k); });
    let text = keep.size ? [...keep].sort((a, b) => a - b).map((i) => L[i]).join('\n') : L.slice(-60).join('\n');
    if (text.length > maxChars) text = text.slice(-maxChars);
    return text;
  }

  hasErrors() { return this.lines.some((l) => ERROR_RE.test(l)) || (this.exitCode !== null && this.exitCode !== 0); }
}

module.exports = { Runner };
