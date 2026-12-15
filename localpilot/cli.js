#!/usr/bin/env node
'use strict';
// LocalPilot command line — same engine as the VS Code extension, for terminals or when
// side-loading extensions is blocked. Needs only Node (VS Code ships its own; see README).
//
//   node cli.js index  <repo>
//   node cli.js ask    <repo> "make the login button blue" [--file src/Login.tsx] [--yes]
//   node cli.js chat   <repo>            (interactive; :run :fix :stop :ctx :quit)
//   node cli.js ping   <repo>
//
// Settings: <repo>/.localpilot/config.json  or env LP_BASE_URL, LP_MODEL, LP_API_KEY, LP_RUN

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { CodeIndex } = require('./core/indexer');
const { LlmClient } = require('./core/llm');
const { Agent } = require('./core/agent');
const { unifiedDiff } = require('./core/edits');
const { Runner } = require('./core/runner');
const { loadSkill } = require('./core/skill');

const C = process.stdout.isTTY ? { dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m', yellow: '\x1b[33m', off: '\x1b[0m' } : { dim: '', red: '', green: '', cyan: '', yellow: '', off: '' };

function loadConfig(repo) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(repo, '.localpilot', 'config.json'), 'utf8')); } catch { /* none */ }
  return {
    baseUrl: process.env.LP_BASE_URL || file.baseUrl || 'http://localhost:8000/v1',
    model: process.env.LP_MODEL || file.model || 'qwen2.5-coder',
    apiKey: process.env.LP_API_KEY || file.apiKey || '',
    apiStyle: file.apiStyle || 'auto',
    temperature: file.temperature ?? 0.1,
    maxTokens: file.maxTokens || 2048,
    timeoutSec: file.timeoutSec || 900,
    headers: file.headers || {},
    extraBody: file.extraBody || {},
    allowSelfSigned: !!file.allowSelfSigned,
    embeddingModel: file.embeddingModel || '',
    budgetTokens: file.contextTokens || 6000,
    noThink: file.noThink !== false,
    runCommand: process.env.LP_RUN || file.runCommand || '',
  };
}

function openIndex(repo) {
  const idx = new CodeIndex(repo);
  idx.load();
  const t = Date.now();
  const r = idx.build();
  idx.save();
  console.log(`${C.dim}index: ${r.files} files, ${r.chunks} chunks, ${r.changed} changed (${Date.now() - t} ms)${C.off}`);
  return idx;
}

function writeFiles(repo, files) {
  for (const f of files) {
    if (f.proposed === f.original) continue;
    const abs = path.join(repo, f.rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.proposed);
    console.log(`${C.green}✔ wrote ${f.rel}${C.off}`);
  }
}

function printResult(res) {
  console.log('\n' + C.dim + `(${(res.ms / 1000).toFixed(1)}s total, model ${(res.modelMs / 1000).toFixed(1)}s)` + C.off);
  for (const f of res.files) {
    if (f.proposed === f.original) continue;
    for (const l of unifiedDiff(f.rel, f.original, f.proposed).split('\n')) {
      console.log(l.startsWith('+') ? C.green + l + C.off : l.startsWith('-') ? C.red + l + C.off : l.startsWith('@@') ? C.cyan + l + C.off : l);
    }
  }
  for (const x of res.failures) console.log(`${C.yellow}⚠ could not apply an edit to ${x.file}: ${x.error}${C.off}`);
  if (!res.files.some((f) => f.proposed !== f.original) && !res.failures.length) console.log(C.dim + '(no code changes proposed)' + C.off);
}

async function ask(rl, q) { return new Promise((r) => rl.question(q, r)); }

async function main() {
  const [cmd, repoArg, ...rest] = process.argv.slice(2);
  if (!cmd || !repoArg) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(1); }
  const repo = path.resolve(repoArg);
  const cfg = loadConfig(repo);
  if (cmd === 'index') { openIndex(repo); return; }
  const llm = new LlmClient(cfg);
  if (cmd === 'ping') { console.log(await llm.ping()); return; }

  const index = openIndex(repo);
  const skill = () => loadSkill(repo, { globalFile: process.env.LP_SKILL });
  const sk = skill();
  console.log(`${C.dim}rules: ${sk.builtin ? 'built-in best practices' : sk.sources.map((x) => x.file).join(' + ')} (~${sk.tokens} tokens per request)${C.off}`);
  const agent = new Agent({ index, llm, settings: { budgetTokens: cfg.budgetTokens, noThink: cfg.noThink, useEmbeddings: !!cfg.embeddingModel, skill } });
  if (cfg.embeddingModel) {
    const n = await index.embedMissing((t) => llm.embed(t), { onProgress: (a, b) => process.stdout.write(`\rembedding ${a}/${b}`) });
    if (n) { index.save(); console.log(); }
  }
  const onEvent = (e) => {
    if (e.type === 'token') process.stdout.write(e.text);
    else if (e.type === 'status') console.log(C.dim + '… ' + e.text + C.off);
    else if (e.type === 'context') console.log(C.dim + 'context: ' + e.reasons.map((r) => `${r.file} [${r.why}]`).join(', ') + ` (~${e.usedTokens} tokens)` + C.off);
  };

  if (cmd === 'ask') {
    const fileFlag = rest.indexOf('--file');
    const activeFile = fileFlag >= 0 ? rest[fileFlag + 1] : undefined;
    const yes = rest.includes('--yes');
    const query = rest.filter((x, i) => !x.startsWith('--') && rest[i - 1] !== '--file').join(' ');
    const res = await agent.run({ query, activeFile }, onEvent);
    printResult(res);
    if (!res.files.some((f) => f.proposed !== f.original)) return;
    if (yes) { writeFiles(repo, res.files); return; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if ((await ask(rl, 'Apply these changes? [y/N] ')).trim().toLowerCase() === 'y') writeFiles(repo, res.files);
    rl.close();
    return;
  }

  if (cmd === 'chat') {
    const runner = new Runner();
    runner.on('output', (t) => process.stdout.write(C.dim + t + C.off));
    runner.on('exit', (code) => console.log(`${C.dim}[app exited with ${code}]${C.off}`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log(`LocalPilot chat on ${repo}. Commands: :run [cmd]  :stop  :fix  :quit`);
    while (true) {
      const line = (await ask(rl, C.cyan + '\nyou › ' + C.off)).trim();
      if (!line) continue;
      if (line === ':quit' || line === ':q') break;
      if (line.startsWith(':run')) { const c = line.slice(4).trim() || cfg.runCommand; if (!c) { console.log('Set runCommand in .localpilot/config.json or pass :run <cmd>'); continue; } cfg.runCommand = c; runner.start(c, repo); continue; }
      if (line === ':stop') { await runner.stop(); continue; }
      const isFix = line === ':fix';
      const req = isFix ? { query: 'Fix the error shown in the run output.', errorText: runner.errorExcerpt() } : { query: line };
      index.build(); // pick up edits made outside
      try {
        const res = await agent.run(req, onEvent);
        printResult(res);
        if (res.files.some((f) => f.proposed !== f.original)) {
          const a = (await ask(rl, 'Apply? [y]es / [r]un after apply / [N]o ')).trim().toLowerCase();
          if (a === 'y' || a === 'r') { writeFiles(repo, res.files); index.build(); index.save(); }
          if (a === 'r' && cfg.runCommand) runner.start(cfg.runCommand, repo);
        }
      } catch (e) { console.log(C.red + 'Error: ' + e.message + C.off); }
    }
    await runner.stop();
    rl.close();
    return;
  }
  console.log('Unknown command: ' + cmd);
}

main().catch((e) => { console.error(C.red + (e.stack || e.message) + C.off); process.exit(1); });
