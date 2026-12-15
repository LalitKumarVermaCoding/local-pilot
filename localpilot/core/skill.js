'use strict';
// The "skill" file: project rules (coding style, architecture, guardrails) attached to every
// model request. Looked up in this order and merged:
//   1. a personal/global file (setting localPilot.globalSkillFile), e.g. ~/localpilot-skill.md
//   2. <repo>/localpilot-skill.md   (committed, shared by the team)
// If neither exists, the built-in best-practice template is used.
// HTML comments are stripped before sending, so notes for humans cost no tokens.

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE_NAME = 'localpilot-skill.md';
const TEMPLATE = path.join(__dirname, '..', 'templates', FILE_NAME);
const MAX_CHARS = 8000; // ~2.3k tokens; more than this slows a small model a lot

function clean(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

function expand(p) { return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }

/** -> { text, sources:[{file, chars}], tokens, truncated, builtin } */
function loadSkill(root, { globalFile } = {}) {
  const parts = [];
  const sources = [];
  const add = (file) => {
    try {
      const t = clean(fs.readFileSync(file, 'utf8'));
      if (t) { parts.push(t); sources.push({ file, chars: t.length }); }
    } catch { /* missing */ }
  };
  if (globalFile) add(expand(globalFile));
  if (root) add(path.join(root, FILE_NAME));
  let builtin = false;
  if (!parts.length) { add(TEMPLATE); builtin = true; }
  let text = parts.join('\n\n');
  const truncated = text.length > MAX_CHARS;
  if (truncated) text = text.slice(0, MAX_CHARS) + '\n…(rules truncated — shorten localpilot-skill.md)';
  return { text, sources, tokens: Math.ceil(text.length / 3.5), truncated, builtin };
}

/** Create <repo>/localpilot-skill.md from the template if missing. Returns its path. */
function ensureSkillFile(root) {
  const p = path.join(root, FILE_NAME);
  if (!fs.existsSync(p)) fs.copyFileSync(TEMPLATE, p);
  return p;
}

/** The block appended to system prompts. */
function skillBlock(skill) {
  if (!skill || !skill.text) return '';
  return `\n\n# Project rules (localpilot-skill.md). Always follow these. They override the general rules above, except the edit format.\n${skill.text}`;
}

module.exports = { loadSkill, ensureSkillFile, skillBlock, FILE_NAME, TEMPLATE };
