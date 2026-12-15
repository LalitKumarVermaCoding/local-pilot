'use strict';
// Mock local model server for tests: speaks OpenAI SSE (/v1/chat/completions, /v1/embeddings, /v1/models)
// and Ollama NDJSON (/api/chat, /api/embed, /api/tags). Responses come from a script queue
// (POST /__script with {responses:[...]}) so tests are deterministic. Every request is recorded.
const http = require('http');

function createMock({ delayMs = 2 } = {}) {
  const state = { queue: [], requests: [] };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : {};
    state.requests.push({ url: req.url, body: json, headers: req.headers });
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/__script') { state.queue.push(...json.responses); return send(200, { ok: true }); }
    if (req.url === '/v1/models') return send(200, { data: [{ id: 'qwen2.5-coder-7b' }] });
    if (req.url === '/api/tags') return send(200, { models: [{ name: 'qwen2.5-coder:7b' }] });
    const fakeVec = (t) => { const v = new Array(16).fill(0); for (const w of String(t).toLowerCase().split(/\W+/)) if (w) v[[...w].reduce((a, c) => a + c.charCodeAt(0), 0) % 16] += 1; return v; };
    if (req.url === '/v1/embeddings') return send(200, { data: json.input.map((t, i) => ({ index: i, embedding: fakeVec(t) })) });
    if (req.url === '/api/embed') return send(200, { embeddings: json.input.map(fakeVec) });
    const text = state.queue.length ? state.queue.shift() : 'No scripted response.';
    const pieces = text.match(/[\s\S]{1,7}/g) || [''];
    if (req.url === '/v1/chat/completions') {
      if (json.model === 'bad') return send(404, { error: { message: 'model not found' } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const p of pieces) { res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`); await new Promise((r) => setTimeout(r, delayMs)); }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for (const p of pieces) { res.write(JSON.stringify({ message: { role: 'assistant', content: p }, done: false }) + '\n'); await new Promise((r) => setTimeout(r, delayMs)); }
      res.write(JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 5 }) + '\n');
      return res.end();
    }
    send(404, { error: 'not found ' + req.url });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

module.exports = { createMock };

if (require.main === module) {
  createMock({ delayMs: 30 }).then((m) => console.log('mock model on http://127.0.0.1:' + m.port + '/v1'));
}
