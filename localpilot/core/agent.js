'use strict';
// Orchestrates one request: retrieve -> prompt -> stream model -> parse edits -> (optional)
// fetch requested files / repair failed edits -> return proposed file contents for review.

const path = require('path');
const { buildContext } = require('./retriever');
const { parseEdits, computeEdits } = require('./edits');
const { stripThinking } = require('./llm');
const { findScreens, matchScreen } = require('./screens');
const { skillBlock } = require('./skill');
const { lessonsBlock } = require('./learning');

const SYSTEM_PROMPT = `You are a precise coding assistant working inside the user's repository (Android, iOS, React/web).
You only see the code excerpts given to you. Make the smallest change that does what the user asks.

To change code, reply with SEARCH/REPLACE blocks, exactly like this:

path/to/File.ext
<<<<<<< SEARCH
exact lines copied from the excerpt
=======
the new lines
>>>>>>> REPLACE

Rules:
- The path line comes right before <<<<<<< SEARCH and must be a path shown in the excerpts.
- SEARCH must copy the existing lines character for character, including indentation. Keep it short: just the lines that change plus 1-2 lines around them so it is unique.
- One block per change. Several blocks are fine.
- To create a new file, use an empty SEARCH section.
- Never use line numbers, "..." or placeholders inside SEARCH or REPLACE.
- If the code you need is not in the excerpts, do not guess. Reply only with: NEED: path/to/File.ext (one or more paths from the repo map).
- Before the blocks, write at most 2 short sentences saying what you change. No other explanation.`;

function renderContext(ctx) {
  let s = '';
  for (const sec of ctx.sections) {
    const lang = path.extname(sec.file).slice(1);
    s += `### ${sec.file}${sec.whole ? '' : ` (lines ${sec.startLine}-${sec.endLine})`}\n\`\`\`${lang}\n${sec.text}\n\`\`\`\n\n`;
  }
  if (ctx.repoMap) s += `### Repo map (other files you may ask for with NEED:)\n${ctx.repoMap}\n`;
  return s;
}

class Agent {
  /** deps: { index, llm, settings:{ budgetTokens, maxRounds, noThink, repairEdits, useEmbeddings } } */
  constructor({ index, llm, settings = {} }) {
    this.index = index;
    this.llm = llm;
    this.settings = { budgetTokens: 6000, maxRounds: 2, noThink: true, repairEdits: true, ...settings };
    this.history = []; // [{role, content}] short, prose-only memory for follow-ups
  }

  resetHistory() { this.history = []; }

  /** Screens of the app (cached until the index changes). Pass settings.screens to share a cache. */
  screens() {
    if (this.settings.screens) return this.settings.screens();
    const key = Object.keys(this.index.files).length + ':' + this.index.totalLen;
    if (this._screensKey !== key) { this._screens = findScreens(this.index); this._screensKey = key; }
    return this._screens;
  }

  /**
   * req: { query, activeFile, selection, pinned, errorText, extraInstructions }
   * on: (event) => void   events: status | context | token | modelDone | needFiles | repair
   */
  async run(req, on = () => {}, signal) {
    const t0 = Date.now();
    on({ type: 'status', text: 'Searching the code…' });
    let queryVec = null;
    if (this.settings.useEmbeddings && this.llm.cfg.embeddingModel) {
      try { queryVec = (await this.llm.embed([req.query], { signal }))[0]; } catch (e) { on({ type: 'status', text: 'Embeddings unavailable, using keyword search (' + e.message + ')' }); }
    }
    if (!req.screen && this.settings.autoScreen !== false) {
      const guess = matchScreen(req.query, this.screens(), req.activeFile);
      if (guess) { req = { ...req, screen: guess }; on({ type: 'screenGuess', screen: guess }); }
    }
    const pinned = [...(req.pinned || [])];
    if (req.screen && req.screen.file && !pinned.includes(req.screen.file)) pinned.unshift(req.screen.file);
    const ctx = buildContext(this.index, { ...req, pinned, queryVec }, { budgetTokens: this.settings.budgetTokens });
    const sk = typeof this.settings.skill === 'function' ? this.settings.skill() : this.settings.skill;
    on({ type: 'context', reasons: ctx.reasons, usedTokens: ctx.usedTokens, budgetTokens: ctx.budgetTokens, skillTokens: sk ? sk.tokens : 0 });

    let userMsg = `Code from the repository:\n\n${renderContext(ctx)}`;
    if (req.errorText) userMsg += `### Output from the last run\n\`\`\`\n${req.errorText.slice(-3000)}\n\`\`\`\n\n`;
    if (req.screen) userMsg += `The user is talking about the screen ${req.screen.name} (${req.screen.kind || 'screen'}${req.screen.platform ? ', ' + req.screen.platform : ''}) in ${req.screen.file}.\n`;
    else if (req.activeFile) userMsg += `The user currently has ${req.activeFile} open.\n`;
    userMsg += `\nRequest: ${req.query}`;
    if (req.extraInstructions) userMsg += `\n\n${req.extraInstructions}`;
    if (this.settings.noThink) userMsg += '\n/no_think';

    const skill = typeof this.settings.skill === 'function' ? this.settings.skill() : this.settings.skill;
    const lessons = this.settings.lessons ? this.settings.lessons(req.query, ctx.sections.map((x) => x.file)) : [];
    if (lessons.length) on({ type: 'lessonsUsed', count: lessons.length, texts: lessons.map((l) => l.text) });
    const messages = [{ role: 'system', content: SYSTEM_PROMPT + skillBlock(skill) + lessonsBlock(lessons) }, ...this.history.slice(-4), { role: 'user', content: userMsg }];
    const signals = { needRounds: 0, needAlreadySent: false, repaired: false, shortPaths: 0, lessons: lessons.length };
    let answer = '', parsed = null, modelMs = 0, rounds = 0;
    const sentFiles = new Set(ctx.sections.map((s) => s.file));

    while (true) {
      rounds++;
      on({ type: 'status', text: rounds === 1 ? 'Waiting for the model…' : 'Asking again with the requested files…' });
      const r = await this.llm.chat(messages, { onToken: (t) => on({ type: 'token', text: t }), signal });
      modelMs += r.ms;
      answer = stripThinking(r.text);
      on({ type: 'modelDone', ms: r.ms, usage: r.usage });
      parsed = parseEdits(answer);
      if (parsed.blocks.length || !parsed.needs.length || rounds >= this.settings.maxRounds) break;
      // model asked for more files
      const add = [];
      for (const p of parsed.needs) {
        const rel = this.index.resolvePath(p);
        if (rel && !sentFiles.has(rel)) { add.push(rel); sentFiles.add(rel); }
      }
      signals.needRounds++;
      if (!add.length) {
        signals.needAlreadySent = true;
        // everything it asked for was already in the prompt: nudge it to answer
        messages.push({ role: 'assistant', content: answer });
        messages.push({ role: 'user', content: `Those files are already included above (${parsed.needs.join(', ')}). Make the change now with SEARCH/REPLACE blocks.${this.settings.noThink ? '\n/no_think' : ''}` });
        continue;
      }
      on({ type: 'needFiles', files: add });
      const extra = buildContext(this.index, { query: req.query, pinned: add }, { budgetTokens: Math.round(this.settings.budgetTokens * 0.8), maxChunks: 0 });
      messages.push({ role: 'assistant', content: answer });
      messages.push({ role: 'user', content: `Here are the files you asked for:\n\n${renderContext({ ...extra, repoMap: '' })}\nNow make the change with SEARCH/REPLACE blocks.${this.settings.noThink ? '\n/no_think' : ''}` });
      on({ type: 'token', text: '\n\n— fetching ' + add.join(', ') + ' —\n\n' });
    }

    let result = computeEdits(this.index.root, parsed.blocks, (p) => this.index.resolvePath(p));
    for (const b of parsed.blocks) {
      const r = b.file && this.index.resolvePath(b.file);
      if (r && r !== b.file.replace(/^\.?\//, '') && !r.endsWith('/' + b.file.replace(/^\.?\//, ''))) signals.shortPaths++;
      else if (r && b.file && !b.file.includes('/') && r.includes('/')) signals.shortPaths++;
    }

    // one repair round for SEARCH blocks that did not match
    if (result.failures.length && this.settings.repairEdits && !(signal && signal.aborted)) {
      const fixable = result.failures.filter((f) => f.file !== '(unknown)' && this.index.files[f.file]);
      if (fixable.length) {
        on({ type: 'repair', count: fixable.length });
        signals.repaired = true;
        const parts = fixable.map((f) => {
          const near = buildContext(this.index, { query: f.search, pinned: [f.file] }, { budgetTokens: 2500, maxChunks: 0 });
          return `This SEARCH did not match ${f.file}:\n\`\`\`\n${f.search}\n\`\`\`\nCurrent content:\n${renderContext({ ...near, repoMap: '' })}`;
        }).join('\n');
        const repairMsgs = [...messages, { role: 'assistant', content: answer }, { role: 'user', content: `${parts}\nRewrite ONLY the failed blocks, copying SEARCH exactly from the current content.${this.settings.noThink ? '\n/no_think' : ''}` }];
        on({ type: 'token', text: '\n\n— repairing ' + fixable.length + ' edit(s) that did not match —\n\n' });
        const r2 = await this.llm.chat(repairMsgs, { onToken: (t) => on({ type: 'token', text: t }), signal });
        modelMs += r2.ms;
        const p2 = parseEdits(stripThinking(r2.text));
        if (p2.blocks.length) {
          const okBlocks = parsed.blocks.filter((b) => !result.failures.some((f) => f.search === b.search));
          result = computeEdits(this.index.root, [...okBlocks, ...p2.blocks], (p) => this.index.resolvePath(p));
        }
      }
    }

    // remember a compact version of this turn for follow-ups ("make it darker")
    const changed = result.files.filter((f) => f.proposed !== f.original).map((f) => f.rel);
    this.history.push({ role: 'user', content: req.query });
    this.history.push({ role: 'assistant', content: (parsed.prose || '(edit)') + (changed.length ? `\n[Changed: ${changed.join(', ')}]` : '') });
    if (this.history.length > 8) this.history = this.history.slice(-8);

    return { answer, prose: parsed.prose, files: result.files, failures: result.failures, context: ctx.reasons, needs: parsed.needs, ms: Date.now() - t0, modelMs, signals };
  }
}

module.exports = { Agent, SYSTEM_PROMPT, renderContext };
