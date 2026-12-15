'use strict';
// Code-aware tokenizer: splits camelCase / PascalCase / snake_case / kebab-case,
// lowercases, light stemming, and query-time synonym expansion for UI vocabulary.

const STOP = new Set(('a an the and or of to in on at for with by from is are be it this that these those ' +
  'can could would should please make change set update fix i me my we our you your want need ' +
  'so then than into as do does did use using get let var const val new return import export ' +
  'public private static final void true false null nil undefined self super func fun function class struct ' +
  'string int bool if else').split(' '));

const SYNONYMS = {
  color: ['colour', 'tint', 'background', 'bg', 'fill', 'foreground', 'palette', 'theme', 'hex'],
  colour: ['color'],
  blue: ['color', 'colour'], red: ['color'], green: ['color'], white: ['color'], black: ['color'],
  orange: ['color'], yellow: ['color'], purple: ['color'], gray: ['grey', 'color'], grey: ['gray', 'color'],
  button: ['btn', 'cta', 'pressable', 'touchable', 'onclick', 'onpress'],
  btn: ['button'],
  screen: ['page', 'view', 'activity', 'fragment', 'controller', 'composable', 'route'],
  page: ['screen', 'view', 'route'],
  text: ['label', 'title', 'caption', 'string', 'typography'],
  label: ['text', 'title'],
  title: ['heading', 'header', 'label', 'text'],
  font: ['typography', 'textstyle', 'fontsize', 'fontweight'],
  size: ['fontsize', 'width', 'height', 'dimen', 'padding'],
  spacing: ['padding', 'margin', 'gap'],
  padding: ['spacing', 'margin'],
  margin: ['spacing', 'padding'],
  image: ['img', 'icon', 'picture', 'drawable', 'asset'],
  icon: ['image', 'drawable', 'symbol'],
  login: ['signin', 'auth', 'authentication'],
  signin: ['login', 'auth'],
  logout: ['signout'],
  list: ['recyclerview', 'flatlist', 'lazycolumn', 'tableview', 'collectionview'],
  nav: ['navigation', 'navbar', 'tabbar', 'toolbar', 'appbar', 'header'],
  header: ['toolbar', 'appbar', 'navbar', 'title'],
  error: ['exception', 'crash', 'fail'],
  round: ['radius', 'cornerradius', 'borderradius', 'rounded'],
  corner: ['radius', 'rounded'],
  border: ['stroke', 'outline'],
  hide: ['visibility', 'hidden', 'display'],
  show: ['visibility', 'visible', 'display'],
};

function stem(t) {
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 4 && t.endsWith('es') && /(ss|x|ch|sh)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

function splitIdent(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/** Tokens for indexing. Keeps the whole identifier AND its parts. */
function tokenize(text, { keepStop = false } = {}) {
  const out = [];
  const words = text.match(/[A-Za-z_$][A-Za-z0-9_$]*|#[0-9a-fA-F]{3,8}\b|0x[0-9a-fA-F]{6,8}/g) || [];
  for (const w of words) {
    if (w.length > 60) continue;
    const lower = w.toLowerCase().replace(/^\$+/, '');
    if (w[0] === '#' || lower.startsWith('0x')) { out.push(lower); continue; }
    const parts = splitIdent(w);
    if (parts.length > 1 && lower.length >= 3) out.push(stem(lower.replace(/[_$]/g, '')));
    for (const p of parts) {
      const t = stem(p.toLowerCase());
      if (t.length < 2) continue;
      if (!keepStop && STOP.has(t)) continue;
      out.push(t);
    }
  }
  return out;
}

/** Query tokens with weights: original terms 1.0, synonyms 0.35. */
function queryTerms(query) {
  const base = tokenize(query);
  const weights = new Map();
  for (const t of base) weights.set(t, Math.max(weights.get(t) || 0, 1));
  for (const t of base) {
    for (const s of SYNONYMS[t] || []) {
      const st = stem(s);
      if (!weights.has(st)) weights.set(st, 0.35);
    }
  }
  return weights;
}

module.exports = { tokenize, queryTerms, splitIdent, stem, STOP };
