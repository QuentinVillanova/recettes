'use strict';
// Fonctions pures : quantités, durées, liste de courses, import. Testées par tests/tests.html.

const VULGAR = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 };
const V = '[¼½¾⅓⅔]';
const NUM = `(?:\\d+\\s+\\d+/\\d+|\\d+/\\d+|\\d+\\s*${V}|${V}|\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+(?!\\d)|\\d+(?:[.,]\\d+)?)`;
const QTY_RE = new RegExp(`^(${NUM})(?:(\\s*(?:-|–|à)\\s*)(${NUM}))?(?![\\d.,/]*\\s*%)`);

function parseNumber(s) {
  s = s.trim();
  let m;
  if ((m = s.match(/^(?:(\d+)\s+)?(\d+)\/(\d+)$/))) return +m[3] ? (+m[1] || 0) + m[2] / m[3] : NaN;
  if ((m = s.match(/^(\d*)\s*([¼½¾⅓⅔])$/))) return (+m[1] || 0) + VULGAR[m[2]];
  return parseFloat(s.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'));
}

function formatNumber(n) {
  if (n < 10) {
    const whole = Math.floor(n + 0.005);
    const rest = n - whole;
    if (Math.abs(rest) < 0.01 && whole) return String(whole);
    for (const [sign, value] of Object.entries(VULGAR)) {
      if (Math.abs(rest - value) < 0.01) return whole ? `${whole} ${sign}` : sign;
    }
  }
  const digits = n < 10 ? 2 : n < 100 ? 1 : 0;
  return String(+n.toFixed(digits) || +n.toPrecision(1)).replace('.', ',');
}

// « 200 g de farine » -> { min: 200, max: null, sep: '', rest: ' g de farine' }
function parseIngredient(line) {
  const m = line.match(QTY_RE);
  if (!m) return null;
  const min = parseNumber(m[1]);
  const max = m[3] ? parseNumber(m[3]) : null;
  if (!Number.isFinite(min) || (max !== null && !Number.isFinite(max))) return null;
  return { min, max, sep: m[2] || '', rest: line.slice(m[0].length) };
}

// Renvoie { qty, rest } pour l'affichage.
function scaleIngredient(line, factor) {
  const p = parseIngredient(line);
  if (!p) return { qty: '', rest: line };
  if (factor === 1) return { qty: line.slice(0, line.length - p.rest.length), rest: p.rest };
  const qty = formatNumber(p.min * factor) + (p.max === null ? '' : p.sep + formatNumber(p.max * factor));
  return { qty, rest: p.rest };
}

const isHeading = line => /:\s*$/.test(line);
const normalize = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function splitLines(text, steps) {
  const bullet = steps ? /^(?:[-•*–]\s+|\d+\s*[.)]\s+)/ : /^[-•*–]\s+/;
  return text.split(/\r?\n/).map(l => l.trim().replace(bullet, '').trim()).filter(Boolean);
}

// Ajoute des lignes à la liste ; additionne celles qui ont la même unité et le même nom.
function mergeShopping(items, lines, makeId) {
  const out = items.map(i => ({ ...i }));
  for (const text of lines) {
    const p = parseIngredient(text);
    const same = out.find(i => {
      if (i.done) return false;
      const q = parseIngredient(i.text);
      if (!p || !q) return !p && !q && normalize(i.text) === normalize(text);
      return p.max === null && q.max === null && normalize(q.rest) === normalize(p.rest);
    });
    if (!same) out.push({ id: makeId(), text, done: false });
    else if (p) same.text = formatNumber(parseIngredient(same.text).min + p.min) + p.rest;
  }
  return out;
}

// Liste de courses venue du serveur : ne garde que des articles bien formés.
const cleanItems = v => (Array.isArray(v) ? v : [])
  .filter(i => i && typeof i.id === 'string' && typeof i.text === 'string')
  .map(i => ({ id: i.id, text: i.text, done: i.done === true }));

// Durées citées dans une étape, en secondes. « 10 à 15 min » donne 10 min : mieux vaut vérifier tôt.
function findDurations(text) {
  const re = /(\d+(?:[.,]\d+)?)(?:\s*(?:à|-|–)\s*\d+(?:[.,]\d+)?)?\s*(?:(h(?:eures?)?)(?![a-zà-ÿ])(?:\s*(\d{1,2})(?!\d)(?:\s*(?:minutes?|min|mn)(?![a-zà-ÿ]))?)?|(minutes?|min|mn)(?![a-zà-ÿ])|(secondes?|sec|s)(?![a-zà-ÿ]))/gi;
  const found = new Set();
  for (const m of text.matchAll(re)) {
    const n = parseFloat(m[1].replace(',', '.'));
    const s = Math.round(m[2] ? n * 3600 + (+m[3] || 0) * 60 : m[4] ? n * 60 : n);
    if (s > 0 && s <= 86400) found.add(s);
  }
  return [...found];
}

function formatMinutes(min) {
  if (min < 60) return `${min} min`;
  const m = min % 60;
  return `${Math.floor(min / 60)} h${m ? ' ' + String(m).padStart(2, '0') : ''}`;
}
function formatDuration(s) {
  if (s < 60) return `${s} s`;
  return s % 60 ? `${formatMinutes(Math.floor(s / 60))} ${s % 60} s` : formatMinutes(s / 60);
}
function formatClock(s) {
  const h = Math.floor(s / 3600), two = n => String(n).padStart(2, '0');
  const m = Math.floor(s / 60) % 60;
  return (h ? `${h}:${two(m)}` : m) + ':' + two(s % 60);
}

// Nettoie une recette venue d'un fichier ; null si elle est inutilisable.
function cleanRecipe(r, makeId) {
  if (!r || typeof r !== 'object' || typeof r.title !== 'string' || !r.title.trim()) return null;
  const str = v => (typeof v === 'string' ? v : '');
  const int = (v, max) => Math.min(max, Math.max(0, Math.round(Number(v)) || 0));
  const list = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);
  return {
    id: typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) ? r.id : makeId(),
    title: r.title.trim(),
    category: str(r.category) || 'Autre',
    servings: int(r.servings, 999) || 4,
    prep: int(r.prep, 9999),
    cook: int(r.cook, 9999),
    ingredients: list(r.ingredients),
    steps: list(r.steps),
    notes: str(r.notes),
    source: str(r.source),
    photo: /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(str(r.photo)) ? r.photo : '',
    favorite: r.favorite === true,
    updatedAt: Number(r.updatedAt) || 0,
  };
}
