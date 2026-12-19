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
const normalize = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/œ/g, 'oe').replace(/æ/g, 'ae').trim();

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

// Articles habituels à ajouter : pas ceux que la liste contient déjà, en quantité au moins égale.
function missingUsual(items, lines) {
  return lines.filter(text => {
    const p = parseIngredient(text);
    return !items.some(i => {
      if (i.done) return false;
      const q = parseIngredient(i.text);
      return normalize(i.text) === normalize(text) || (p && q && normalize(p.rest) === normalize(q.rest) && q.min >= p.min);
    });
  });
}

// Liste de courses venue du serveur : ne garde que des articles bien formés.
const cleanItems = v => (Array.isArray(v) ? v : [])
  .filter(i => i && typeof i.id === 'string' && typeof i.text === 'string')
  .map(i => ({ id: i.id, text: i.text, done: i.done === true }));

// Durées citées dans un texte, en secondes. « 10 à 15 min » donne 10 min.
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
/* ---------- Menu de la semaine ---------- */
// Un repas : { id, day: '2026-01-31', slot ('midi', 'soir', ou '' pour les repas d'avant cette distinction), text, recipe (id ou ''), servings, done (ingrédients déjà dans les courses) }
const cleanMenu = v => (Array.isArray(v) ? v : [])
  .filter(i => i && typeof i.id === 'string' && typeof i.text === 'string' && /^\d{4}-\d\d-\d\d$/.test(i.day))
  .map(i => ({ id: i.id, day: i.day, slot: i.slot === 'midi' || i.slot === 'soir' ? i.slot : '', text: i.text, recipe: typeof i.recipe === 'string' ? i.recipe : '',
    servings: Math.min(999, Math.max(1, Math.round(Number(i.servings)) || 1)), done: i.done === true }));
const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const mondayOf = d => addDays(d, -((d.getDay() + 6) % 7));

// Plats à proposer pour un jour : ceux prévus à moins de deux semaines de là sont écartés.
// S'ils le sont tous, on les propose quand même.
function mealIdeas(recipes, items, day) {
  const of = cats => recipes.filter(r => cats.some(c => r.categories.includes(c)));
  let list = of(['Plat']);
  if (!list.length) list = of(['Entrée', 'Accompagnement']);
  if (!list.length) list = [...recipes];
  const at = key => Date.parse(key + 'T12:00Z');
  const near = new Set(items.filter(i => i.recipe && Math.abs(at(i.day) - at(day)) < 14 * 86400000).map(i => i.recipe));
  const fresh = list.filter(r => !near.has(r.id));
  return fresh.length ? fresh : list;
}
function shuffle(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/* ---------- Rayons du magasin ---------- */
// Le premier mot reconnu dans la ligne décide ; à la même place, l'expression la plus longue gagne.
const AISLES = {
  'Fruits et légumes': 'ail|ananas|abricot|artichaut|asperge|aubergine|avocat|banane|basilic|betterave|blette|brocoli|butternut|carotte|celeri|cerise|champignon|chou|chou fleur|choux de bruxelles|ciboulette|citron|citronnelle|jus de citron|jus d un citron|jus d orange|zeste|clementine|concombre|coriandre|cornichon frais|courge|courgette|cresson|echalote|endive|epinard|estragon|fenouil|feve|figue|fraise|framboise|fruit|gingembre|grenade|groseille|haricot vert|herbe|kiwi|laitue|legume|mache|mandarine|mangue|melon|menthe|mure|myrtille|navet|oignon|orange|oseille|panais|pamplemousse|pasteque|patate|patate douce|peche|persil|petit pois|petits pois|piment frais|poire|poireau|poivron|pomme|pomme de terre|pommes de terre|potimarron|potiron|prune|radis|raisin|rhubarbe|roquette|rutabaga|salade|sauge|tomate|topinambour',
  'Viandes et poissons': 'agneau|andouillette|bacon|bar|boeuf|boudin|bresaola|cabillaud|caille|calamar|canard|chair a saucisse|chipolata|chorizo|colin|coppa|coquille saint jacques|crabe|crevette|dinde|dorade|entrecote|escalope|foie|gambas|gigot|hareng|jambon|lapin|lard|lardon|lieu|lotte|maquereau|merguez|moule|mouton|noix de saint jacques|pancetta|poisson|porc|poulet|rosbif|roti|rumsteck|saucisse|saucisson|saumon|seiche|steak|thon frais|truite|veau|viande|volaille',
  'Frais et crèmerie': 'beurre|boursin|brie|burrata|camembert|chevre|comte|creme|creme fraiche|emmental|feta|fromage|fromage blanc|gorgonzola|gruyere|halloumi|lait|margarine|mascarpone|mozzarella|oeuf|jaune|parmesan|pate a pizza|pate brisee|pate feuilletee|pate sablee|pecorino|petit suisse|raclette|reblochon|ricotta|roquefort|skyr|tofu|yaourt|yogourt',
  'Boulangerie': 'baguette|brioche|bun|pain|pain de mie|pita',
  'Épicerie salée': 'amidon|anchois|avoine|ble|boulgour|bouillon|capre|cacahuete|chapelure|concentre de tomate|tomates concassees|tomates pelees|coulis de tomate|pulpe de tomate|tomates sechees|cornichon|coulis|couscous|cube|cumin|curcuma|curry|epice|farine|feuille de brick|flocon d avoine|fond de veau|fond de volaille|fumet|cannelle|gnocchi|graine|haricot blanc|haricot rouge|herbes de provence|huile|ketchup|lait de coco|creme de coco|laurier|lentille|mais|mayonnaise|moutarde|muscade|noix de muscade|nouille|olive|origan|paprika|pates|penne|pesto|piment|pignon|poivre|pois chiche|pois chiches|polenta|quinoa|ras el hanout|riz|romarin|safran|sardine|sauce|sauce soja|sel|semoule|sesame|spaghetti|lasagne|tagliatelle|macaroni|tahini|thon|thym|tortilla|vermicelle|vinaigre|maizena|fecule',
  'Épicerie sucrée': 'amande|biscuit|boudoir|cacao|cafe|caramel|cassonade|cereale|chocolat|compote|confiture|beurre de cacahuete|creme de marron|datte|eau de fleur d oranger|extrait de vanille|gelatine|agar agar|levure|levure chimique|levure boulangere|bicarbonate|marron|miel|noisette|noix|noix de cajou|noix de coco|noix de pecan|nutella|pate a tartiner|pistache|praline|pruneau|raisins secs|raisin sec|abricots secs|fruits secs|sirop|speculoos|sucre|the|vanille',
  'Boissons': 'biere|champagne|cidre|cognac|eau|jus|limonade|porto|rhum|vin|vin blanc|vin rouge|whisky',
  'Surgelés': 'glace|glacon|sorbet|surgele|surgelee',
  'Maison': 'allumette|aluminium|dentifrice|eponge|essuie tout|film alimentaire|lessive|liquide vaisselle|mouchoir|papier cuisson|papier toilette|papier sulfurise|pile|sac poubelle|savon|shampoing',
};
const AISLE_OF = new Map(Object.entries(AISLES).flatMap(([aisle, words]) => words.split('|').map(w => [w, aisle])));
const AISLE_NAMES = [...Object.keys(AISLES), 'Autres'];
const singular = w => (w.length > 3 ? w.replace(/[sx]$/, '') : w);
// Premier produit connu dans une suite de mots : { aisle, from, to }, ou null.
function findProduct(words, skip = new Set()) {
  for (let i = 0; i < words.length; i++) {
    for (let n = Math.min(5, words.length - i); n; n--) {
      const part = words.slice(i, i + n);
      if (skip.has(part.map(singular).join(' '))) continue;
      const aisle = AISLE_OF.get(part.join(' ')) || AISLE_OF.get(part.map(singular).join(' ')) || AISLE_OF.get([singular(part[0]), ...part.slice(1)].join(' '));
      if (aisle) return { aisle, from: i, to: i + n };
    }
  }
  return null;
}
function aisleOf(text) {
  const words = normalize(text).split(/[^a-z0-9]+/).filter(Boolean);
  if (/^surgele/.test(words[words.length - 1] || '')) return 'Surgelés';
  return findProduct(words)?.aisle || 'Autres';
}

/* ---------- Avec ce que j'ai ---------- */
// Le produit d'une ligne d'ingrédient : « 2 jaunes d'œufs » donne { key: 'oeuf', label: 'œufs' }.
// null pour un sous-titre et pour ce que tout le monde a : sel, poivre, eau.
const NOT_PRODUCTS = new Set(['jus', 'zeste', 'jaune', 'cube', 'jus de citron', 'jus d un citron', 'jus d orange', 'surgele', 'surgelee']);
const LEADING = /^(?:g|gr|grammes?|kg|mg|ml|cl|dl|l|litres?|c|cas|cac|cs|cc|cuill\w*|soupe|cafe|pincees?|sachets?|tranches?|gousses?|verres?|tasses?|bottes?|brins?|feuilles?|pots?|boites?|bocal|briques?|paquets?|poignees?|morceaux?|filets?|noisettes?|un|une|des?|du|d|la|le|les|l|a|au|aux|et|environ|quelques|peu|petite?s?|grande?s?|gros|grosses?|belles?|beaux?|bons?|bonnes?|\d+)$/;
function productOf(line) {
  if (isHeading(line)) return null;
  const raw = (parseIngredient(line)?.rest ?? line).normalize('NFC').replace(/\([^)]*\)/g, ' ').replace(/\b(?:noix|noisettes?) de (?=beurre)/i, '');
  const words = raw.split(/[^\p{L}\p{N}]+/u).filter(Boolean), plain = words.map(normalize);
  let hit = findProduct(plain, NOT_PRODUCTS);
  if (!hit) {
    const first = raw.split(/[,;]/)[0].split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
    let from = 0;
    while (from < first && LEADING.test(plain[from])) from++;
    if (from === first) return null;
    hit = { aisle: 'Autres', from, to: Math.min(first, from + 3) };
  }
  const key = plain.slice(hit.from, hit.to).map(singular).join(' ');
  return /^(?:sel|poivre|eau)$/.test(key) ? null : { key, label: words.slice(hit.from, hit.to).join(' ').toLowerCase(), aisle: hit.aisle };
}
// Classe les recettes selon ce qui manque. have : clés des produits disponibles.
function cookable(recipes, have) {
  const out = [];
  for (const r of recipes) {
    const needs = new Map(r.ingredients.map(productOf).filter(Boolean).map(p => [p.key, p.label]));
    const missing = [...needs].filter(([key]) => !have.has(key)).map(([, label]) => label);
    const found = needs.size - missing.length;
    if (found) out.push({ recipe: r, missing, found });
  }
  return out.sort((a, b) => a.missing.length - b.missing.length || b.found - a.found || a.recipe.title.localeCompare(b.recipe.title, 'fr'));
}

/* ---------- Recette collée ---------- */
// Répartit un texte copié (site, message, note) entre les champs d'une recette. À vérifier par la personne.
function parseRecipeText(text) {
  const out = { title: '', servings: 0, prep: 0, cook: 0, ingredients: [], steps: [], notes: [], source: '' };
  const bare = l => l.replace(/^[^\p{L}\p{N}¼½¾⅓⅔(«"]+/u, '').replace(/[*_]{2,}/g, '').trim();
  const lines = text.split(/\r?\n|\u2028/).map(l => l.trim()).filter(l => bare(l));
  const DURATION = '(?:\\d+(?:[.,]\\d+)?\\s*(?:h(?:eures?)?|minutes?|min|mn)\\b\\s*(?:\\d{1,2}\\s*(?:minutes?|min|mn)?\\b)?)';
  const UNIT = '(?:g|gr|grammes?|kg|mg|ml|cl|dl|l|litres?|c\\. ?a ?[sc]\\.?|cas|cac|cuilleres? a (?:soupe|cafe)|pincees?|sachets?|tranches?|gousses?|verres?|tasses?|bottes?|brins?|pots?|boites?)';
  const section = l => {
    const h = normalize(bare(l)).replace(/\([^)]*\)/g, '').replace(/[\s:.!]+$/, '');
    if (/^(?:les |liste des )?ingredients?(?: (?:pour|de la recette)\b.{0,40})?$/.test(h)) return 'ingredients';
    if (/^(?:les |la |liste des )?(?:etapes?(?: de (?:la )?(?:preparation|recette))?|preparation(?: de la recette)?|instructions?|realisation|recette|methode|marche a suivre)$/.test(h)) return 'steps';
    if (/^(?:les |mes |nos )?(?:notes?|conseils?|astuces?|remarques?)(?: du chef)?$/.test(h)) return 'notes';
    if (/^(?:les )?(?:ustensiles?|materiel)(?: necessaires?)?$/.test(h)) return 'skip';
    return '';
  };
  const minutes = s => Math.round((findDurations(s)[0] || 0) / 60);
  let where = '';
  for (let i = 0; i < lines.length; i++) {
    const line = bare(lines[i]), low = normalize(line);
    const numbered = /^\d+\s*[.)]\s+\D/.test(line) || /^etape \d+/.test(low);
    if (/^https?:\/\/\S+$/i.test(line)) { out.source ||= line; continue; }
    const origin = line.match(/^source\s*:\s*(.+)$/i);
    if (origin) { out.source ||= origin[1]; continue; }

    if (where !== 'steps' && where !== 'notes' && !numbered) {
      const people = low.match(/(\d+)(?:\s*(?:a|-|–)\s*\d+)?\s*(?:personnes?|pers\b|portions?|parts?\b|couverts?)/);
      if (people && low.length < 70) out.servings ||= +people[1];
      // « Préparation : 20 min », ou la durée seule sur la ligne suivante.
      let timed = false;
      for (const m of low.matchAll(new RegExp(`(preparation|prep|cuisson|repos|total|temps)\\.?\\s*[:=-]?\\s*(${DURATION})`, 'g'))) {
        timed = low.length < 110;
        if (timed && m[1].startsWith('prep')) out.prep ||= minutes(m[2]);
        if (timed && m[1] === 'cuisson') out.cook ||= minutes(m[2]);
      }
      const label = low.match(/^(?:temps de |temps )?(preparation|cuisson|repos|total)\s*:?$/);
      if (label && lines[i + 1] && new RegExp(`^${DURATION}$`).test(normalize(bare(lines[i + 1])))) {
        const n = minutes(bare(lines[++i]));
        if (label[1] === 'preparation') out.prep ||= n;
        if (label[1] === 'cuisson') out.cook ||= n;
        continue;
      }
      if (timed) continue;
      const head = section(line);
      if (!head && people && !out.ingredients.length && low.replace(people[0], '').replace(/\b(?:pour|nombre|de|recette|environ)\b|[^a-z]/g, '') === '') continue;
    }
    const next = section(line);
    if (next) { where = next; continue; }
    if (where === 'skip') continue;
    if (where === 'notes') { out.notes.push(line); continue; }
    if (!out.title && where !== 'steps' && !numbered && !(where === 'ingredients')) { out.title = line.replace(/\s*:$/, '').slice(0, 200); continue; }

    const bullet = /^[-•*–▪◦·]/.test(lines[i]);
    const short = line.length <= 90 && !(line.length > 45 && /[.!]$/.test(line));
    const isIngredient = where !== 'steps' && !numbered && short
      && (where === 'ingredients' || bullet || parseIngredient(line) || (isHeading(line) && out.ingredients.length + 1 && !out.steps.length));
    if (isIngredient) {
      // « 200 g » seul sur sa ligne : le nom de l'ingrédient est sur la suivante.
      if (new RegExp(`^${NUM}\\s*${UNIT}?$`).test(low) && lines[i + 1] && !section(lines[i + 1])) out.ingredients.push(`${line} ${bare(lines[++i])}`);
      else out.ingredients.push(line);
      continue;
    }
    if (where !== 'steps' && !out.ingredients.length && !numbered) { out.notes.push(line); continue; } // présentation avant la recette
    where = 'steps';
    const step = line.replace(/^étape\s+\d+\s*[:.)–-]?\s*/i, '').replace(/^\d+\s*[.)]\s+/, '').trim();
    if (step) out.steps.push(step);
  }
  return { ...out, notes: out.notes.join('\n') };
}

/* ---------- Recette importée depuis un lien ---------- */
// Le lien contenu dans un texte court (« Gratin, à voir ici : https://… »), ou '' si c'est le texte d'une recette.
function linkIn(text) {
  const t = text.trim();
  const full = /^[\w-]+(?:\.[\w-]+)+\/\S+$/.test(t) ? 'https://' + t : t;
  const m = full.match(/https?:\/\/[^\s<>"]+/i);
  if (!m || full.length - m[0].length > 200 || full.split(/\n/).length > 4) return '';
  const [address, query = ''] = m[0].replace(/#.*$/, '').replace(/[.,;:!)»]+$/, '').split(/\?(.*)/);
  const kept = query.split('&').filter(p => p && !/^(?:utm_\w+|fbclid|gclid|igshid)=/i.test(p)).join('&'); // sans les traceurs
  return address + (kept ? '?' + kept : '');
}
const KINDS = [['Apéritif', /aperiti|amuse.bouche|tapas|appetizer/], ['Accompagnement', /accompagnement|side dish/],
  ['Dessert', /dessert|gateau|biscuit|gouter|patisserie|confiserie|cake|cookie|glace/], ['Petit-déjeuner', /petit.dejeuner|breakfast|brunch/],
  ['Boisson', /boisson|cocktail|smoothie|drink|beverage/], ['Entrée', /entree|starter|soupe|veloute/], ['Plat', /\bplats?\b|main (?:course|dish)|\bdiner\b|dinner/],
  ['Sauce', /sauce|condiment/]];
// Lit la description standard (schema.org/Recipe) que les sites de cuisine placent dans leurs pages. null s'il n'y en a pas.
function parseRecipePage(html, link) {
  const list = v => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
  // Analyser la page avec DOMParser n'exécute rien et ne charge rien.
  const parse = s => new DOMParser().parseFromString(s, 'text/html');
  const lines = v => {
    if (typeof v !== 'string' && typeof v !== 'number') return [];
    let s = String(v);
    for (let i = 0; i < 2 && /[<&]/.test(s); i++) s = parse(s.replace(/\r?\n/g, ' ').replace(/<br\b|<\/(?:p|li|div|h\d)>/gi, '\n$&')).body.textContent; // parfois encodé deux fois
    return s.split(/[\r\n]+/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  };
  const one = v => lines(v).join(' ');
  const found = [];
  const look = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    if (list(v['@type']).some(t => /(?:^|[/:])Recipe$/.test(t))) found.push(v);
    for (const x of Object.values(v)) look(x, depth + 1);
  };
  for (const el of Array.from(parse(html).querySelectorAll('script[type*="ld+json"]'))) {
    // Certains sites laissent des retours à la ligne au milieu des textes, ce que JSON interdit.
    try { look(JSON.parse(el.textContent.replace(/[\u0000-\u001f]+/g, ' ').replace(/^\s*<!--|-->\s*$/g, '').replace(/;\s*$/, '')), 0); } catch { /* bloc abîmé */ }
  }
  const amount = r => list(r.recipeIngredient || r.ingredients).length;
  const r = found.find(x => amount(x) && x.recipeInstructions) || found.find(amount);
  if (!r) return null;

  const minutes = v => {
    const m = one(v).match(/^P(?:(\d+)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+)(?:\.\d+)?S)?)?$/i);
    return m ? Math.round((m[1] || 0) * 1440 + (m[2] || 0) * 60 + +(m[3] || 0) + (m[4] || 0) / 60) : Math.round((findDurations(one(v))[0] || 0) / 60);
  };
  const cook = minutes(r.cookTime), prep = minutes(r.prepTime) || Math.max(0, minutes(r.totalTime) - cook);
  const servings = list(r.recipeYield).map(v => +(one(v).match(/\d+/) || [0])[0]).find(n => n > 0 && n < 1000) || 0;
  const ingredients = list(r.recipeIngredient || r.ingredients).flatMap(lines)
    .map(l => l.replace(/^(\d+)\.(\d+)/, '$1,$2').replace(/^(\D*)([\d,]+)(.*?)\(s\)/, (all, a, n, b) => a + n + b + (parseFloat(n.replace(',', '.')) >= 2 ? 's' : '')).replace(/\(s\)/g, '').replace(/^[-•*]\s*/, ''))
    .filter(Boolean);
  const steps = [];
  const addSteps = v => {
    for (const s of list(v)) {
      if (s && typeof s === 'object') {
        if (s.itemListElement) {
          const from = steps.length, name = one(s.name).replace(/\s*:$/, '');
          addSteps(s.itemListElement);
          if (name && steps.length > from && !/^(?:etapes?|preparation|instructions?|recette)$/.test(normalize(name))) steps[from] = `${name} : ${steps[from]}`;
        } else addSteps(s.text || s.name || s.item);
      } else for (const l of lines(s)) {
        const step = l.replace(/^étape\s+\d+\s*[:.)–-]?\s*/i, '').replace(/^\d+\s*[.)]\s+/, '').trim();
        if (step) steps.push(step);
      }
    }
  };
  addSteps(r.recipeInstructions);
  const kinds = v => { const t = normalize(list(v).map(one).join(' ')); return KINDS.filter(([, re]) => re.test(t)).map(([name]) => name); };
  const own = kinds(r.recipeCategory);
  const pictures = list(r.image).map(i => (i && typeof i === 'object' ? i.url || i.contentUrl : i)).flatMap(list)
    .filter(u => typeof u === 'string').map(u => u.trim().replace(/^\/\//, 'https://').replace(/^http:/i, 'https:')).filter(u => /^https:\/\//i.test(u));
  return {
    title: one(r.name).replace(/\s*[:|–-]\s*(?:la )?(?:meilleure )?recette\b.*$/i, '').slice(0, 200),
    categories: own.length ? own : kinds(r.keywords).slice(0, 1), servings, prep, cook, ingredients, steps, notes: '', source: link,
    image: pictures.find(u => /\.jpe?g\b/i.test(u)) || pictures[0] || '', // JPEG d'abord : lisible par tous les appareils
  };
}

const isPhoto = v => typeof v === 'string' && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(v);

// Nettoie une recette venue d'un fichier ; null si elle est inutilisable.
function cleanRecipe(r, makeId) {
  if (!r || typeof r !== 'object' || typeof r.title !== 'string' || !r.title.trim()) return null;
  const str = v => (typeof v === 'string' ? v : '');
  const int = (v, max) => Math.min(max, Math.max(0, Math.round(Number(v)) || 0));
  const list = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);
  const tags = list(r.categories);
  return {
    id: typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) ? r.id : makeId(),
    title: r.title.trim(),
    categories: tags.length ? [...new Set(tags)] : [str(r.category) || 'Autre'], // « category » : une seule, avant la version 8
    temp: ['chaud', 'froid', 'deux'].includes(r.temp) ? r.temp : '',
    servings: int(r.servings, 999) || 4,
    prep: int(r.prep, 9999),
    cook: int(r.cook, 9999),
    ingredients: list(r.ingredients),
    steps: list(r.steps),
    notes: str(r.notes),
    source: str(r.source),
    photo: isPhoto(r.photo) ? r.photo : '',
    favorite: r.favorite === true,
    updatedAt: Number(r.updatedAt) || 0,
  };
}
