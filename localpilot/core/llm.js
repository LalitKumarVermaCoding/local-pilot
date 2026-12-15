'use strict';
// Client for a locally hosted model (Qwen etc.). Node built-ins only (http/https).
// Supports OpenAI-compatible servers (vLLM, LM Studio, llama.cpp server, TGI, LocalAI, most
// internal gateways) and Ollama's native API. Streams tokens so a slow model still feels alive.

const http = require('http');
const https = require('https');
const { URL } = require('url');

function detectStyle(baseUrl, style) {
  if (style && style !== 'auto') return style;
  return /:11434\b|\/api\/?$/.test(baseUrl) ? 'ollama' : 'openai';
}

function joinUrl(base, p) { return base.replace(/\/+$/, '') + p; }

function request(urlStr, { method = 'POST', headers = {}, body, timeoutMs = 600000, allowSelfSigned = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = lib.request({
      method, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { 'Content-Type': 'application/json', Accept: '*/*', ...(data ? { 'Content-Length': data.length } : {}), ...headers },
      rejectUnauthorized: !allowSelfSigned,
    }, (res) => resolve({ res, req }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Model request timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('Cancelled')); return; }
      signal.addEventListener('abort', () => req.destroy(new Error('Cancelled')), { once: true });
    }
    if (data) req.write(data);
    req.end();
  });
}

async function readAll(res) {
  const parts = [];
  for await (const c of res) parts.push(c);
  return Buffer.concat(parts).toString('utf8');
}

class LlmClient {
  /**
   * cfg: { baseUrl, model, apiKey, apiStyle:'auto'|'openai'|'ollama', temperature, maxTokens,
   *        contextWindow, headers:{}, extraBody:{}, allowSelfSigned, timeoutSec, embeddingModel }
   */
  constructor(cfg) {
    this.cfg = { temperature: 0.1, maxTokens: 2048, timeoutSec: 900, headers: {}, extraBody: {}, ...cfg };
    this.style = detectStyle(this.cfg.baseUrl, this.cfg.apiStyle);
  }

  _headers() {
    const h = { ...(this.cfg.headers || {}) };
    if (this.cfg.apiKey) h.Authorization = 'Bearer ' + this.cfg.apiKey;
    return h;
  }

  _opts(extra = {}) {
    return { headers: this._headers(), allowSelfSigned: !!this.cfg.allowSelfSigned, timeoutMs: (this.cfg.timeoutSec || 900) * 1000, ...extra };
  }

  /**
   * Stream a chat completion. onToken(textDelta) is called as tokens arrive.
   * Returns { text, usage, ms }.
   */
  async chat(messages, { onToken, signal } = {}) {
    const t0 = Date.now();
    const ollama = this.style === 'ollama';
    const url = ollama ? joinUrl(this.cfg.baseUrl.replace(/\/api\/?$/, ''), '/api/chat') : joinUrl(this.cfg.baseUrl, '/chat/completions');
    const body = ollama
      ? { model: this.cfg.model, messages, stream: true, options: { temperature: this.cfg.temperature, num_predict: this.cfg.maxTokens, ...(this.cfg.contextWindow ? { num_ctx: this.cfg.contextWindow } : {}) }, ...this.cfg.extraBody }
      : { model: this.cfg.model, messages, stream: true, temperature: this.cfg.temperature, max_tokens: this.cfg.maxTokens, ...this.cfg.extraBody };
    const { res } = await request(url, this._opts({ body, signal }));
    if (res.statusCode >= 400) {
      const txt = await readAll(res);
      throw new Error(`Model server returned HTTP ${res.statusCode}: ${txt.slice(0, 500)}`);
    }
    let text = '', usage = null, buf = '';
    const ctype = String(res.headers['content-type'] || '');
    // Some servers ignore stream:true and send one JSON body.
    if (ctype.includes('application/json') && !ollama) {
      const j = JSON.parse(await readAll(res));
      text = (j.choices && j.choices[0] && (j.choices[0].message ? j.choices[0].message.content : j.choices[0].text)) || '';
      if (onToken) onToken(text);
      return { text, usage: j.usage || null, ms: Date.now() - t0 };
    }
    res.setEncoding('utf8');
    for await (const chunk of res) {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let delta = '';
        if (ollama) {
          try {
            const j = JSON.parse(line);
            if (j.error) throw new Error('Model error: ' + j.error);
            delta = (j.message && j.message.content) || j.response || '';
            if (j.done) usage = { prompt_tokens: j.prompt_eval_count, completion_tokens: j.eval_count };
          } catch (e) { if (String(e.message).startsWith('Model error')) throw e; }
        } else {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const j = JSON.parse(payload);
            if (j.error) throw new Error('Model error: ' + (j.error.message || JSON.stringify(j.error)));
            const ch = j.choices && j.choices[0];
            delta = (ch && ((ch.delta && ch.delta.content) || ch.text)) || '';
            if (j.usage) usage = j.usage;
          } catch (e) { if (String(e.message).startsWith('Model error')) throw e; }
        }
        if (delta) { text += delta; if (onToken) onToken(delta); }
      }
    }
    return { text, usage, ms: Date.now() - t0 };
  }

  async embed(texts, { signal } = {}) {
    const model = this.cfg.embeddingModel;
    if (!model) throw new Error('No embedding model configured');
    if (this.style === 'ollama') {
      const url = joinUrl(this.cfg.baseUrl.replace(/\/api\/?$/, ''), '/api/embed');
      const { res } = await request(url, this._opts({ body: { model, input: texts }, signal }));
      const j = JSON.parse(await readAll(res));
      if (res.statusCode >= 400) throw new Error('Embedding error: ' + JSON.stringify(j).slice(0, 300));
      return j.embeddings;
    }
    const url = joinUrl(this.cfg.embeddingBaseUrl || this.cfg.baseUrl, '/embeddings');
    const { res } = await request(url, this._opts({ body: { model, input: texts }, signal }));
    const j = JSON.parse(await readAll(res));
    if (res.statusCode >= 400) throw new Error('Embedding error: ' + JSON.stringify(j).slice(0, 300));
    return j.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }

  /** Quick health check: lists models. */
  async ping() {
    const url = this.style === 'ollama' ? joinUrl(this.cfg.baseUrl.replace(/\/api\/?$/, ''), '/api/tags') : joinUrl(this.cfg.baseUrl, '/models');
    const { res } = await request(url, this._opts({ method: 'GET', timeoutMs: 15000 }));
    const txt = await readAll(res);
    if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}: ${txt.slice(0, 300)}`);
    try {
      const j = JSON.parse(txt);
      const list = j.data ? j.data.map((m) => m.id) : j.models ? j.models.map((m) => m.name) : [];
      return { ok: true, style: this.style, models: list };
    } catch { return { ok: true, style: this.style, models: [] }; }
  }
}

/** Remove <think>…</think> reasoning blocks (Qwen3 / QwQ) from a final answer. */
function stripThinking(text) {
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  const open = t.indexOf('<think>');
  if (open >= 0) t = t.slice(0, open); // unterminated thinking
  return t.trim();
}

module.exports = { LlmClient, stripThinking, detectStyle };
