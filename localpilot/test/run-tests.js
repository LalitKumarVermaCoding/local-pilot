'use strict';
// End-to-end tests for the engine. Run: node test/run-tests.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CodeIndex } = require('../core/indexer');
const { buildContext, parseErrorRefs } = require('../core/retriever');
const { parseEdits, applyBlock, computeEdits, unifiedDiff } = require('../core/edits');
const { LlmClient, stripThinking } = require('../core/llm');
const { Agent } = require('../core/agent');
const { Runner } = require('../core/runner');
const { chunkFile } = require('../core/chunker');
const { createMock } = require('./mock-llm');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ✔ ' + name); }
  catch (e) { failed++; console.log('  ✘ ' + name + '\n    ' + (e.stack || e.message).split('\n').slice(0, 4).join('\n    ')); }
}

function freshRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-'));
  fs.cpSync(path.join(__dirname, 'sample'), dir, { recursive: true });
  return dir;
}

(async () => {
  const repo = freshRepo();
  const mock = await createMock();
  const base = `http://127.0.0.1:${mock.port}/v1`;
  const script = (...responses) => { mock.state.queue.length = 0; mock.state.queue.push(...responses); };

  console.log('Indexing & retrieval');
  const index = new CodeIndex(repo);
  await t('indexes source files and skips node_modules', () => {
    const r = index.build();
    assert.ok(r.files >= 8, 'files ' + r.files);
    assert.ok(!Object.keys(index.files).some((f) => f.includes('node_modules')));
  });
  await t('extracts symbols for Kotlin, Swift, JSX, XML', () => {
    const names = (rel) => index.files[rel].symbols.map((s) => s.name);
    assert.ok(names('android/app/src/main/java/com/demo/ui/LoginScreen.kt').includes('LoginScreen'));
    assert.ok(names('ios/Demo/LoginView.swift').includes('LoginView'));
    assert.ok(names('web/src/screens/LoginScreen.jsx').includes('LoginScreen'));
    assert.ok(names('android/app/src/main/res/values/colors.xml').includes('login_button'));
  });
  await t('chunks a large file at function boundaries', () => {
    const c = index.files['ios/Demo/Helpers.swift'].chunkIds.map((id) => index.chunks[id]);
    assert.ok(c.length >= 3, 'chunks ' + c.length);
    const lines = fs.readFileSync(path.join(repo, 'ios/Demo/Helpers.swift'), 'utf8').split('\n');
    for (const ch of c.slice(1)) assert.ok(/^(func|class)/.test(lines[ch.startLine - 1]), 'chunk starts at: ' + lines[ch.startLine - 1]);
  });
  await t('persists and reloads; unchanged files are not re-chunked', () => {
    index.save();
    const i2 = new CodeIndex(repo);
    assert.ok(i2.load());
    assert.strictEqual(i2.build().changed, 0);
  });
  await t('"login button color" ranks the login screens first', () => {
    const top = index.bm25('change the login button color to blue', 5).map((h) => index.chunks[h.id].file);
    assert.ok(/LoginScreen|LoginView|colors\.xml/.test(top[0]), top.join(', '));
    assert.ok(top.slice(0, 4).filter((f) => /Login/.test(f)).length >= 2, top.join(', '));
  });
  await t('active file + class name steer the context to the right platform', () => {
    const ctx = buildContext(index, { query: 'make the LoginView button blue', activeFile: 'ios/Demo/LoginView.swift' }, { budgetTokens: 1500 });
    assert.strictEqual(ctx.sections[0].file, 'ios/Demo/LoginView.swift');
    assert.ok(ctx.usedTokens <= 1500);
  });
  await t('@mention pins a whole file', () => {
    const ctx = buildContext(index, { query: 'use the primary colour from @theme.js on the login button' }, { budgetTokens: 3000 });
    const th = ctx.sections.find((s) => s.file === 'web/src/theme.js');
    assert.ok(th && th.whole);
  });
  await t('error log file:line references pull in the failing code', () => {
    const err = 'e: file:///x/android/app/src/main/java/com/demo/ui/LoginScreen.kt:21:13 Unresolved reference: buttonColorz';
    assert.deepStrictEqual(parseErrorRefs(err)[0].line, 21);
    const ctx = buildContext(index, { query: 'fix the build error', errorText: err }, { budgetTokens: 2000 });
    assert.ok(ctx.reasons.some((r) => r.file.endsWith('LoginScreen.kt') && /error/.test(r.why)), JSON.stringify(ctx.reasons));
  });
  await t('incremental update after an edit on disk', () => {
    fs.writeFileSync(path.join(repo, 'web/src/screens/HomeScreen.jsx'), fs.readFileSync(path.join(repo, 'web/src/screens/HomeScreen.jsx'), 'utf8') + '\nexport const OrdersBanner = () => null;\n');
    index.indexFile('web/src/screens/HomeScreen.jsx');
    assert.ok(index.files['web/src/screens/HomeScreen.jsx'].symbols.some((s) => s.name === 'OrdersBanner'));
  });

  console.log('Edit parsing & applying');
  await t('parses blocks with fences, bold paths and NEED lines', () => {
    const p = parseEdits('I will change it.\n\n**web/src/theme.js**\n```js\n<<<<<<< SEARCH\n  primary: \'#6200ee\',\n=======\n  primary: \'#0000ff\',\n>>>>>>> REPLACE\n```\nNEED: ios/Demo/ProfileView.swift');
    assert.strictEqual(p.blocks.length, 1);
    assert.strictEqual(p.blocks[0].file, 'web/src/theme.js');
    assert.deepStrictEqual(p.needs, ['ios/Demo/ProfileView.swift']);
    assert.strictEqual(p.prose.split('\n')[0], 'I will change it.');
  });
  await t('filename inside the code fence (```kotlin path) is understood', () => {
    const p = parseEdits('```kotlin app/Foo.kt\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n```');
    assert.strictEqual(p.blocks[0].file, 'app/Foo.kt');
  });
  await t('exact, whitespace and indentation tolerant matching', () => {
    const src = 'fun a() {\n    val x = 1\n    val y = 2\n}\n';
    assert.ok(applyBlock(src, '    val x = 1', '    val x = 5').content.includes('val x = 5'));
    const r = applyBlock(src, 'val x = 1\nval y = 2', 'val x = 3\nval y = 4');
    assert.ok(r.ok && r.how === 'indent-tolerant');
    assert.ok(r.content.includes('    val x = 3\n    val y = 4'));
    assert.ok(!applyBlock(src, 'val z = 9', 'q').ok);
  });
  await t('CRLF files keep CRLF', () => {
    const r = applyBlock('a\r\nb\r\nc\r\n', 'b', 'B');
    assert.strictEqual(r.content, 'a\r\nB\r\nc\r\n');
  });
  await t('refuses paths outside the workspace', () => {
    const r = computeEdits(repo, [{ file: '../../etc/passwd', search: '', replace: 'x' }], () => null);
    assert.strictEqual(r.files.length, 0);
    assert.ok(/outside/.test(r.failures[0].error));
  });
  await t('unified diff output', () => {
    const d = unifiedDiff('f', 'a\nb\nc\n', 'a\nB\nc\n');
    assert.ok(d.includes('-b') && d.includes('+B') && d.includes('@@'));
  });
  await t('strips <think> blocks (Qwen3)', () => {
    assert.strictEqual(stripThinking('<think>hmm</think>\nDone.'), 'Done.');
    assert.strictEqual(stripThinking('Answer <think>unfinished'), 'Answer');
  });

  console.log('Model client');
  await t('OpenAI-compatible streaming', async () => {
    script('Hello from Qwen');
    const llm = new LlmClient({ baseUrl: base, model: 'qwen2.5-coder-7b' });
    let streamed = '';
    const r = await llm.chat([{ role: 'user', content: 'hi' }], { onToken: (x) => { streamed += x; } });
    assert.strictEqual(r.text, 'Hello from Qwen');
    assert.strictEqual(streamed, 'Hello from Qwen');
  });
  await t('Ollama native streaming + embeddings + ping', async () => {
    script('Hi from Ollama');
    const llm = new LlmClient({ baseUrl: `http://127.0.0.1:${mock.port}/api`, model: 'qwen2.5-coder:7b', embeddingModel: 'nomic' });
    assert.strictEqual(llm.style, 'ollama');
    assert.strictEqual((await llm.chat([{ role: 'user', content: 'x' }])).text, 'Hi from Ollama');
    assert.strictEqual((await llm.embed(['a', 'b'])).length, 2);
    assert.deepStrictEqual((await llm.ping()).models, ['qwen2.5-coder:7b']);
  });
  await t('API key and custom headers are sent; HTTP errors are reported', async () => {
    const llm = new LlmClient({ baseUrl: base, model: 'bad', apiKey: 'k123', headers: { 'X-Team': 'mobile' } });
    await assert.rejects(llm.chat([{ role: 'user', content: 'x' }]), /HTTP 404.*model not found/);
    const last = mock.state.requests[mock.state.requests.length - 1];
    assert.strictEqual(last.headers.authorization, 'Bearer k123');
    assert.strictEqual(last.headers['x-team'], 'mobile');
  });
  await t('cancel aborts a slow request', async () => {
    script('x'.repeat(3000));
    const llm = new LlmClient({ baseUrl: base, model: 'm' });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(llm.chat([{ role: 'user', content: 'x' }], { signal: ac.signal }), /Cancelled|aborted|socket/i);
  });

  console.log('Agent (full loop)');
  const llm = new LlmClient({ baseUrl: base, model: 'qwen2.5-coder-7b', embeddingModel: 'emb' });
  const agent = new Agent({ index, llm, settings: { budgetTokens: 3000, useEmbeddings: true } });
  await t('embeddings index + hybrid search', async () => {
    const n = await index.embedMissing((x) => llm.embed(x));
    assert.ok(n > 0 && index.stats().embedded === index.stats().chunks);
  });
  await t('"make the login button blue" on the web screen -> correct edit (model used wrong indentation)', async () => {
    script('Changing the login button background to blue.\n\nweb/src/screens/LoginScreen.jsx\n<<<<<<< SEARCH\nloginButton: {\n  backgroundColor: \'#333333\',\n=======\nloginButton: {\n  backgroundColor: \'#1E66F5\',\n>>>>>>> REPLACE');
    const events = [];
    const res = await agent.run({ query: 'make the login button blue', activeFile: 'web/src/screens/LoginScreen.jsx' }, (e) => events.push(e.type));
    assert.strictEqual(res.failures.length, 0, JSON.stringify(res.failures));
    const f = res.files.find((x) => x.rel === 'web/src/screens/LoginScreen.jsx');
    assert.ok(f.proposed.includes("    backgroundColor: '#1E66F5',"), f.proposed);
    assert.ok(events.includes('context') && events.includes('token'));
    const sent = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
    assert.ok(sent[sent.length - 1].content.includes("backgroundColor: '#333333'"), 'context sent to model');
    assert.ok(sent[sent.length - 1].content.endsWith('/no_think'));
  });
  await t('model asks NEED: for a file -> second round includes it', async () => {
    script('NEED: Helpers.swift', 'ios/Demo/Helpers.swift\n<<<<<<< SEARCH\n    let y = x * 0\n=======\n    let y = x * 100\n>>>>>>> REPLACE');
    const small = new Agent({ index, llm, settings: { budgetTokens: 350 } });
    const res = await small.run({ query: 'turn the welcome title blue', activeFile: 'web/src/screens/LoginScreen.jsx' });
    const f = res.files.find((x) => x.rel === 'ios/Demo/Helpers.swift');
    assert.ok(f && f.proposed.includes('let y = x * 100'), JSON.stringify(res.failures));
    const second = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
    assert.ok(second.some((m) => m.content.includes('Here are the files you asked for') && m.content.includes('### ios/Demo/Helpers.swift')));
  });
  await t('failed SEARCH triggers one repair round', async () => {
    script(
      'android/app/src/main/java/com/demo/ui/LoginScreen.kt\n<<<<<<< SEARCH\ncolors = ButtonDefaults.buttonColors(Color.Gray)\n=======\ncolors = ButtonDefaults.buttonColors(Color.Blue)\n>>>>>>> REPLACE',
      'android/app/src/main/java/com/demo/ui/LoginScreen.kt\n<<<<<<< SEARCH\n            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF333333))\n=======\n            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1E66F5))\n>>>>>>> REPLACE');
    const res = await agent.run({ query: 'LoginScreen compose button should be blue' });
    assert.strictEqual(res.failures.length, 0, JSON.stringify(res.failures));
    assert.ok(res.files[0].proposed.includes('Color(0xFF1E66F5)'));
  });
  await t('follow-up uses short history', async () => {
    script('No change needed.');
    await agent.run({ query: 'make it a bit darker' });
    const msgs = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
    assert.ok(msgs.some((m) => m.role === 'assistant' && m.content.includes('[Changed:')));
  });


  console.log('Screens, history, git safety net');
  const { findScreens } = require('../core/screens');
  const { History } = require('../core/history');
  const { GitSafe } = require('../core/gitsafe');
  await t('screen picker finds Activities, Fragments, Composables, SwiftUI, VCs, React routes', () => {
    index.build();
    const s = findScreens(index);
    const has = (name, kind, file) => assert.ok(s.some((x) => x.name === name && x.kind === kind && (!file || x.file.endsWith(file))), `${name}/${kind} in ${JSON.stringify(s.map((x) => x.name + '/' + x.kind + '@' + x.file))}`);
    has('MainActivity', 'Activity'); has('ProfileFragment', 'Fragment'); has('LoginScreen', 'Composable', 'LoginScreen.kt');
    has('LoginView', 'SwiftUI View'); has('SettingsViewController', 'ViewController'); has('fragment_profile', 'Layout');
    const web = s.find((x) => x.name === 'LoginScreen' && x.platform === 'Web/RN');
    assert.ok(web.file.endsWith('LoginScreen.jsx') && web.route === '/login', JSON.stringify(web));
    assert.ok(!s.some((x) => x.name === 'ProfileView' && x.platform !== 'iOS'));
  });
  await t('picked screen pins its file into the prompt', async () => {
    script('No change.');
    const scr = findScreens(index).find((x) => x.name === 'SettingsViewController');
    const res = await agent.run({ query: 'make the title bigger', screen: scr });
    assert.strictEqual(res.context[0].file, scr.file);
    const msgs = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
    assert.ok(msgs[msgs.length - 1].content.includes('the screen SettingsViewController'));
  });
  await t('auto screen detection: "menu page" -> route labelled Menu; platform of open file wins; no false hits', () => {
    const { matchScreen } = require('../core/screens');
    const shop = path.join(__dirname, '..', '..', 'lion-city-mart');
    if (fs.existsSync(shop)) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-'));
      fs.cpSync(path.join(shop, 'src'), path.join(tmp, 'src'), { recursive: true });
      const si = new CodeIndex(tmp); si.build();
      const ss = findScreens(si);
      assert.strictEqual(matchScreen('add a sort by price option on the menu page', ss).name, 'ProductsScreen');
      assert.strictEqual(matchScreen('the /settings page needs a dark mode toggle', ss).name, 'SettingsScreen');
      assert.strictEqual(matchScreen('show a red badge on the cart icon in the header', ss), null);
    }
    const s = findScreens(index);
    assert.strictEqual(matchScreen('login screen button', s, 'ios/Demo/LoginView.swift').platform, 'iOS');
    assert.strictEqual(matchScreen('login screen button', s, 'web/src/App.jsx').platform, 'Web/RN');
    assert.strictEqual(matchScreen('make the profile view name bold', s).name, 'ProfileView');
  });
  await t('history persists entries and snapshots across restarts', () => {
    const h = new History(repo);
    h.add({ id: 'a1', query: 'q1', status: 'running' });
    h.saveSnapshot('a1', [{ rel: 'x.txt', before: 'a', after: 'b' }]);
    const h2 = new History(repo);
    assert.strictEqual(h2.get('a1').status, 'cancelled');
    assert.strictEqual(h2.snapshot('a1').files[0].after, 'b');
    h2.remove('a1');
    assert.strictEqual(new History(repo).get('a1'), null);
  });
  await t('git safety net: steps on localpilot/<branch>, user branch + index untouched; revert any step 3-way', () => {
    const { execFileSync } = require('child_process');
    const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    g('init', '-q', '-b', 'main'); g('add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'mine'); g('add', 'staged.txt');
    const gs = new GitSafe(repo);
    assert.ok(gs.ok);
    const rel = 'web/src/theme.js';
    const v0 = fs.readFileSync(path.join(repo, rel), 'utf8');
    const v1 = v0.replace("'#ffffff'", "'#fafafa'"); fs.writeFileSync(path.join(repo, rel), v1);
    const h = new History(repo);
    h.add({ id: 's1', query: 'step1', status: 'applied' }); h.saveSnapshot('s1', [{ rel, before: v0, after: v1 }]);
    const c1 = gs.recordStep('step1', [{ rel, before: v0, after: v1 }]);
    const v2 = v1.replace("'#111111'", "'#222222'"); fs.writeFileSync(path.join(repo, rel), v2);
    h.add({ id: 's2', query: 'step2', status: 'applied' }); h.saveSnapshot('s2', [{ rel, before: v1, after: v2 }]);
    gs.recordStep('step2', [{ rel, before: v1, after: v2 }]);
    assert.deepStrictEqual(gs.log().slice(0, 2).map((x) => x.subject), ['LocalPilot: step2', 'LocalPilot: step1']);
    assert.strictEqual(g('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
    assert.ok(g('status', '--short').includes('A  staged.txt'), 'user staging kept');
    assert.ok(g('show', c1.commit).includes("+  background: '#fafafa'"));
    // revert step 1 only: step 2 must survive
    const plan = h.revertPlan('s1');
    assert.ok(plan[0].ok, JSON.stringify(plan));
    assert.ok(plan[0].text.includes("'#ffffff'") && plan[0].text.includes("'#222222'"));
  });


  console.log('Plan mode + coding rules (skill)');
  const { parsePlan, buildPlanMessages, stepInstructions } = require('../core/planner');
  const { loadSkill } = require('../core/skill');
  await t('plan parser: fenced JSON with trailing commas, path resolution, create-before-use ordering', () => {
    const raw = '```json\n{"goal":"Favourites","steps":[{"title":"Wire screen","details":"route","files":[{"path":"web/src/screens/FavScreen.jsx","action":"modify"},{"path":"App.jsx"}]},{"title":"Create screen","details":"list favs","files":[{"path":"web/src/screens/FavScreen.jsx","action":"create"}]},],}\n```';
    const p = parsePlan(raw, index);
    assert.strictEqual(p.goal, 'Favourites');
    assert.deepStrictEqual(p.steps.map((x) => x.title), ['Create screen', 'Wire screen']);
    assert.strictEqual(p.steps[0].files[0].action, 'create');
    assert.strictEqual(p.steps[1].files[0].action, 'modify');
    assert.strictEqual(p.steps[1].files[1].path, 'web/src/App.jsx');
    assert.ok(p.steps[1].files[1].exists);
  });
  await t('plan parser: markdown fallback when the model ignores JSON', () => {
    const p = parsePlan('Here is the plan:\n1. Add favourites context\n   keep ids in state\n   Files: web/src/FavContext.jsx (create)\n2. **Heart button** on cards\n   Files: web/src/screens/HomeScreen.jsx', index);
    assert.strictEqual(p.steps.length, 2);
    assert.strictEqual(p.steps[1].title, 'Heart button on cards');
    assert.strictEqual(p.steps[0].files[0].action, 'create');
  });
  await t('plan prompt has folder tree, screens, related symbols, a style sample, and the rules', () => {
    const sk = loadSkill(repo);
    const m = buildPlanMessages(index, 'add a favourites screen', { screens: findScreens(index), skill: sk });
    assert.ok(m[1].content.includes('web/src/screens/: ') && m[1].content.includes('### Screens / routes') && m[1].content.includes('### Example of the code style'));
    assert.ok(m[0].content.includes('Project rules') && m[0].content.includes('## Guardrails'));
    assert.ok(m[1].content.length < 12000, 'overview stays small: ' + m[1].content.length);
  });
  await t('step instructions mark done/current steps and new files', () => {
    const p = parsePlan('{"goal":"G","steps":[{"title":"A","files":[{"path":"web/src/New.jsx","action":"create"}]},{"title":"B","files":[{"path":"web/src/App.jsx"}]}]}', index);
    const txt = stepInstructions(p, p.steps[1], new Set([p.steps[0].id]));
    assert.ok(txt.includes('1. A (done)') && txt.includes('2. B  <-- this step') && txt.includes('Do ONLY this step now: B'));
    assert.ok(stepInstructions(p, p.steps[0], new Set()).includes('web/src/New.jsx (create — use an empty SEARCH section)'));
  });
  await t('skill: built-in best practices when no file; comments stripped; repo + global files merged', () => {
    const sk = loadSkill(repo);
    assert.ok(sk.builtin && sk.text.includes('## Guardrails') && !sk.text.includes('<!--') && sk.tokens > 300 && sk.tokens < 2000, sk.tokens);
    fs.writeFileSync(path.join(repo, 'localpilot-skill.md'), '<!-- note -->\n## Team rules\n- Use MobX stores for state.\n');
    const g = path.join(repo, 'global-skill.md'); fs.writeFileSync(g, '- Always TypeScript.\n');
    const sk2 = loadSkill(repo, { globalFile: g });
    assert.ok(!sk2.builtin && sk2.text.startsWith('- Always TypeScript.') && sk2.text.includes('Use MobX stores') && !sk2.text.includes('note'));
  });
  await t('skill text is attached to every edit request (system prompt)', async () => {
    script('No change.');
    const ag = new Agent({ index, llm, settings: { budgetTokens: 1500, skill: () => loadSkill(repo) } });
    await ag.run({ query: 'make the title bigger' });
    const msgs = mock.state.requests.filter((r) => r.url === '/v1/chat/completions').pop().body.messages;
    assert.ok(msgs[0].role === 'system' && msgs[0].content.includes('Use MobX stores for state.'));
    fs.unlinkSync(path.join(repo, 'localpilot-skill.md'));
  });


  console.log('Self-learning');
  const { LessonStore, detectHabits, parseReflection, lessonsBlock } = require('../core/learning');
  await t('habits: line numbers, "..." placeholders, missing path, no blocks', () => {
    assert.deepStrictEqual(detectHabits({ answer: 'a.js\n<<<<<<< SEARCH\n12: x()\n13: y()\n=======\nz\n>>>>>>> REPLACE', failures: [], files: [] }), ['lineNumbers']);
    assert.ok(detectHabits({ answer: 'a.js\n<<<<<<< SEARCH\nx()\n// ...\ny()\n=======\nz\n>>>>>>> REPLACE', failures: [], files: [] }).includes('ellipsis'));
    assert.ok(detectHabits({ answer: 'x', failures: [{ error: 'No file name given for edit block' }], files: [] }).includes('noPath'));
    assert.ok(detectHabits({ answer: 'Here:\n```jsx\n' + 'const a = 1;\n'.repeat(30) + '```', failures: [], files: [] }).includes('noBlocks'));
    assert.deepStrictEqual(detectHabits({ answer: 'a.js\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE', failures: [], files: [{ applied: [{ how: 'exact' }] }] }), []);
  });
  await t('store: dedup similar lessons, habits need 2 sightings, relevance + token cap, on/off', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lrn-'));
    const st = new LessonStore(d, path.join(d, 'g'));
    assert.ok(st.add({ text: 'Use ./router for navigation, never react-router-dom', model: 'm' }).isNew);
    assert.ok(!st.add({ text: 'Never import react-router-dom; use ./router for navigation.', model: 'm' }).isNew);
    assert.strictEqual(st.list('m')[0].count, 2);
    assert.strictEqual(st.habit('m', 'ellipsis'), null);
    assert.ok(st.habit('m', 'ellipsis').isNew);
    st.add({ text: 'Prices are SGD with toFixed(2)', model: 'm' });
    const rel = st.relevant('m', 'show the price on the cart', ['src/screens/CartScreen.jsx']);
    assert.ok(rel.some((l) => /toFixed/.test(l.text)) && rel.some((l) => l.scope === 'model'));
    assert.ok(st.relevant('m', 'x', [], 20).length <= 1, 'token cap');
    const id = st.list('m').find((l) => /toFixed/.test(l.text)).id;
    st.update(id, { active: false }, 'm');
    assert.ok(!st.relevant('m', 'price', []).some((l) => /toFixed/.test(l.text)));
    assert.ok(lessonsBlock(rel).startsWith('\n\n# Lessons learned'));
    const other = new LessonStore(fs.mkdtempSync(path.join(os.tmpdir(), 'lrn2-')), path.join(d, 'g'));
    assert.ok(other.list('m').some((l) => l.scope === 'model') && !other.list('m').some((l) => /router/.test(l.text)), 'model habits shared across repos, project lessons not');
  });
  await t('reflection parsing rejects NONE and generic advice', () => {
    assert.strictEqual(parseReflection('NONE'), null);
    assert.strictEqual(parseReflection('Write clean code.'), null);
    assert.strictEqual(parseReflection('<think>hmm</think>Rule: Use colors.primary from theme.js for buttons.'), 'Use colors.primary from theme.js for buttons.');
  });
  await t('scorecard suggestions from stats', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lrn3-'));
    const st = new LessonStore(d, d);
    for (let i = 0; i < 6; i++) { st.stat('m', 'requests'); st.stat('m', 'needRounds'); }
    st.stat('m', 'timeouts', 2);
    const c = st.scorecard('m');
    assert.ok(c.needPct === 100 && c.suggestions.some((x) => /Context Tokens/.test(x)) && c.suggestions.some((x) => /time out/.test(x)));
  });

  console.log('Runner');
  await t('runs a command, captures errors, can be stopped', async () => {
    const r = new Runner();
    await r.start('echo building; echo "src/App.tsx:12:5 - error TS2304: Cannot find name foo" 1>&2; exit 1', repo);
    await new Promise((res) => r.once('exit', res));
    assert.strictEqual(r.exitCode, 1);
    assert.ok(r.hasErrors() && r.errorExcerpt().includes('TS2304'));
    await r.start('sleep 30', repo);
    assert.ok(r.running);
    await r.stop();
    assert.ok(!r.running);
  });

  console.log('CLI');
  await t('cli ask --yes edits the file', async () => {
    fs.mkdirSync(path.join(repo, '.localpilot'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.localpilot/config.json'), JSON.stringify({ baseUrl: base, model: 'qwen' }));
    script('web/src/theme.js\n<<<<<<< SEARCH\n  primary: \'#6200ee\',\n=======\n  primary: \'#1E66F5\',\n>>>>>>> REPLACE');
    const { execFile } = require('child_process');
    const out = await new Promise((res, rej) => execFile(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'ask', repo, 'make the primary theme colour blue', '--yes'], { encoding: 'utf8', timeout: 20000 }, (e, so, se) => (e ? rej(new Error(e.message + so + se)) : res(so))));
    assert.ok(out.includes('wrote web/src/theme.js'), out);
    assert.ok(fs.readFileSync(path.join(repo, 'web/src/theme.js'), 'utf8').includes('#1E66F5'));
  });

  await mock.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
