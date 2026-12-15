'use strict';
// Git safety net. Every applied LocalPilot change is recorded as a commit on a private branch
// `localpilot/<your-branch>`, built with git plumbing and a private index file, so your
// checked-out branch, your staging area and your working tree are never touched.
//
//   git log --stat localpilot/main        # every step LocalPilot made
//   git show <sha>                        # one step's diff
//
// Also provides 3-way "undo this one step" via `git merge-file`, so you can roll back
// step 3 even after steps 4 and 5 changed the same file.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

class GitSafe {
  constructor(root) {
    this.root = root;
    this.ok = false;
    this.reason = '';
    try {
      this.gitDir = this._git(['rev-parse', '--absolute-git-dir']).trim();
      this.top = this._git(['rev-parse', '--show-toplevel']).trim();
      this.ok = true;
    } catch (e) {
      this.reason = /ENOENT/.test(e.message) ? 'git not found' : 'not a git repository';
    }
  }

  _git(args, opts = {}) {
    return execFileSync('git', args, {
      cwd: this.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
      ...opts,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'LocalPilot', GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'localpilot@localhost',
        GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'LocalPilot', GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'localpilot@localhost',
        ...(opts.env || {}),
      },
    });
  }

  currentBranch() {
    try { return this._git(['symbolic-ref', '--short', 'HEAD']).trim(); } catch { return 'detached'; }
  }

  shadowRef() { return 'refs/heads/localpilot/' + this.currentBranch().replace(/[^\w./-]/g, '-'); }
  shadowName() { return this.shadowRef().replace('refs/heads/', ''); }

  _resolve(ref) { try { return this._git(['rev-parse', '--verify', '-q', ref + '^{commit}']).trim(); } catch { return null; } }

  /** Path of a repo-root-relative file for a workspace-relative path. */
  _repoPath(rel) { return path.relative(this.top, path.join(this.root, rel)).split(path.sep).join('/'); }

  /**
   * Record one step. files: [{ rel, before (string|null), after (string|null) }]
   * Makes up to two commits on localpilot/<branch>:
   *   "snapshot before …" (only if the files differed from the last step, e.g. you edited by hand)
   *   "LocalPilot: <message>" — exactly the model's change
   * Returns { commit, parent, branch } or null when git is unavailable.
   */
  recordStep(message, files) {
    if (!this.ok) return null;
    const ref = this.shadowRef();
    const idx = path.join(os.tmpdir(), `localpilot-index-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      let parent = this._resolve(ref) || this._resolve('HEAD');
      if (parent) this._git(['read-tree', parent], { env });
      else this._git(['read-tree', '--empty'], { env });
      const stage = (side) => {
        for (const f of files) {
          const p = this._repoPath(f.rel);
          const content = f[side];
          if (content === null || content === undefined) { this._git(['update-index', '--force-remove', '--', p], { env }); continue; }
          const sha = this._git(['hash-object', '-w', '--stdin'], { input: content }).trim();
          this._git(['update-index', '--add', '--cacheinfo', `100644,${sha},${p}`], { env });
        }
        return this._git(['write-tree'], { env }).trim();
      };
      const commit = (tree, msg, par) => this._git(['commit-tree', tree, ...(par ? ['-p', par] : []), '-m', msg]).trim();
      const parentTree = parent ? this._git(['rev-parse', parent + '^{tree}']).trim() : null;
      const beforeTree = stage('before');
      if (beforeTree !== parentTree) parent = commit(beforeTree, 'snapshot before: ' + message.slice(0, 60), parent);
      const afterTree = stage('after');
      const c = commit(afterTree, 'LocalPilot: ' + message.slice(0, 200), parent);
      this._git(['update-ref', ref, c]);
      return { commit: c, parent, branch: this.shadowName() };
    } catch (e) {
      return { error: e.message.split('\n')[0] };
    } finally { try { fs.unlinkSync(idx); } catch { /* none */ } }
  }

  /** List steps on the shadow branch (newest first). */
  log(limit = 50) {
    if (!this.ok || !this._resolve(this.shadowRef())) return [];
    const out = this._git(['log', `-${limit}`, '--format=%H%x09%ct%x09%s', this.shadowRef()]);
    return out.trim().split('\n').filter(Boolean).map((l) => { const [sha, t, s] = l.split('\t'); return { sha, time: +t * 1000, subject: s }; });
  }
}

/**
 * 3-way undo of one change on a file that may have changed since.
 * current: text on disk now; after: what the step produced; before: what it replaced.
 * Returns { ok, text, conflict }.
 */
/** Line hunks turning `a` into `b`: [{ ctxBefore, old, neu, ctxAfter }] */
function hunks(a, b) {
  const A = a.split('\n'), Bl = b.split('\n');
  const n = A.length, m = Bl.length;
  if (n * m > 4e6) return null;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === Bl[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === Bl[j]) { i++; j++; continue; }
    const si = i, sj = j;
    while ((i < n || j < m) && !(i < n && j < m && A[i] === Bl[j])) {
      if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) i++; else j++;
    }
    out.push({ ctxBefore: A.slice(Math.max(0, si - 1), si), old: A.slice(si, i), neu: Bl.slice(sj, j), ctxAfter: A.slice(i, i + 1) });
  }
  return out;
}

/** Reverse each hunk of (before -> after) on `current`, matching by content (tolerates nearby edits). */
function reverseHunks(current, before, after) {
  const { applyBlock } = require('./edits');
  const hs = hunks(after, before);
  if (!hs) return null;
  let text = current;
  // apply bottom-up so earlier positions stay valid
  for (const h of hs.reverse()) {
    const tries = [];
    if (h.old.length) tries.push([h.old, h.neu]);
    tries.unshift([[...h.ctxBefore, ...h.old, ...h.ctxAfter], [...h.ctxBefore, ...h.neu, ...h.ctxAfter]]);
    let done = false;
    for (const [s, r] of tries) {
      const search = s.join('\n');
      if (!search.trim()) continue;
      const idx = text.indexOf(search);
      if (idx < 0 || text.indexOf(search, idx + 1) >= 0) continue; // must be unique
      const res = applyBlock(text, search, r.join('\n'));
      if (res.ok) { text = res.content; done = true; break; }
    }
    if (!done) return null;
  }
  return text;
}

function undoChange(current, before, after) {
  if (current === after) return { ok: true, text: before };
  if (current === before) return { ok: true, text: current, already: true };
  if (before === null) return { ok: false, conflict: true, text: current }; // file was created and later edited
  const quick = reverseHunks(current, before, after);
  if (quick !== null) return { ok: true, text: quick };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-merge-'));
  try {
    const [c, a, b] = ['current', 'after', 'before'].map((n) => path.join(dir, n));
    fs.writeFileSync(c, current ?? ''); fs.writeFileSync(a, after ?? ''); fs.writeFileSync(b, before);
    // merge-file <current> <base> <other>: apply (after -> before) on top of current
    const r = spawnSync('git', ['merge-file', '-p', '-L', 'yours (now)', '-L', 'LocalPilot step', '-L', 'before step', c, a, b], { encoding: 'utf8' });
    if (r.error) return { ok: false, conflict: true, text: current, error: 'git not found' };
    return r.status === 0 ? { ok: true, text: r.stdout } : { ok: false, conflict: true, text: r.stdout };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { GitSafe, undoChange };
