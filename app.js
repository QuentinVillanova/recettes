'use strict';

const CATEGORIES = ['Apéritif', 'Entrée', 'Plat', 'Accompagnement', 'Dessert', 'Petit-déjeuner', 'Boisson', 'Sauce', 'Autre'];
const MAIN_TYPES = ['Entrée', 'Plat', 'Dessert'];
const $ = (sel, root = document) => root.querySelector(sel);
const view = $('#view');
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const uid = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

/* ---------- Stockage (IndexedDB) ---------- */
let dbPromise;
function openDb() {
  return (dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('recettes', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('recipes', { keyPath: 'id' });
      req.result.createObjectStore('kv');
    };
    req.onsuccess = () => {
      // iOS peut fermer la base en arrière-plan : on la rouvrira au prochain accès.
      req.result.onclose = () => { dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  }));
}
async function tx(store, mode, fn) {
  if (window.spare?.on) return window.spare.tx(store, fn); // vieux appareils dont la base ne marche pas : voir complements.js
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = t.onabort = () => reject(t.error || new Error('enregistrement interrompu'));
  });
}

// records : tout ce qui est synchronisé, suppressions comprises. recipes : les recettes visibles.
const state = { records: new Map(), recipes: new Map(), query: '', filter: '', temp: '', quick: false, servings: {}, listScroll: 0 };

const kv = {
  get: key => tx('kv', 'readonly', s => s.get(key)),
  set: (key, value) => tx('kv', 'readwrite', s => s.put(value, key)),
  delete: key => tx('kv', 'readwrite', s => s.delete(key)),
};
function remember(r) {
  state.records.set(r.id, r);
  if (r.deleted || r.photoOf) state.recipes.delete(r.id); else state.recipes.set(r.id, r);
}
// Les photos supplémentaires restent sur le disque : seule leur fiche est gardée en mémoire.
const loadPhoto = r => kv.get('photo:' + r.id);
const photosOf = id => [...state.records.values()].filter(r => r.photoOf === id && !r.deleted).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
async function persist(r) {
  const before = state.records.get(r.id);
  if (r.photoOf && r.photo) {
    await kv.set('photo:' + r.id, r.photo);
    delete r.photo;
  } else if (r.deleted && before?.photoOf) await kv.delete('photo:' + r.id);
  remember(r);
  try { await tx('recipes', 'readwrite', s => s.put(r)); } catch (e) {
    if (state.records.get(r.id) === r) {
      if (before) remember(before); else { state.records.delete(r.id); state.recipes.delete(r.id); }
    }
    throw e;
  }
}
// Enregistre une modification faite ici. base : version serveur dont elle part.
async function saveRecipe(r, base = '') {
  if (r.photo && r.photo.length > PHOTO_MAX) r.photo = await encodePhoto(r.photo);
  r.sync = { dirty: true, base };
  await persist(r);
  navigator.storage?.persist?.().catch(() => {});
  syncNow();
}

/* ---------- Listes de courses : personnelle, ou commune à la famille ---------- */
const lists = { mode: 'own', own: [], shared: { items: [], baseItems: [], base: '' } };
const shopItems = () => (lists.mode === 'shared' ? lists.shared.items : lists.own);
async function saveShopping(items) {
  if (lists.mode === 'shared') {
    lists.shared.items = items;
    await kv.set('sharedList', lists.shared);
    syncNow();
  } else {
    await kv.set('shopping', items);
    lists.own = items;
  }
  updateBadge();
}

/* ---------- Menu de la semaine, commun à la famille ---------- */
const menu = { items: [], baseItems: [], base: '' };
async function saveMenu(items) {
  const old = dayKey(addDays(new Date(), -60)); // les repas de plus de deux mois ne servent plus
  menu.items = items.filter(i => i.day >= old);
  await kv.set('menu', menu);
  syncNow();
}

/* ---------- Corbeille ---------- */
const TRASH_DAYS = 30;
const trashed = () => [...state.records.values()].filter(r => r.deleted && r.title).sort((a, b) => b.deletedAt - a.deletedAt);
// Passé le délai, il ne reste que la trace de la suppression, pour les autres appareils.
async function emptyTrash() {
  for (const r of trashed()) {
    if (Date.now() - r.deletedAt > TRASH_DAYS * 86400000) await persist(tombstone(r));
  }
  for (const p of [...state.records.values()]) {
    const owner = p.photoOf && state.records.get(p.photoOf);
    if (owner && owner.deleted && !owner.title) await persist(tombstone(p));
  }
}
const tombstone = r => ({ id: r.id, deleted: true, sync: { dirty: true, base: r.sync.base } });

/* ---------- Partage familial ---------- */
const shared = () => !!(CONFIG.apiKey && CONFIG.projectId);
const sync = createSync({
  config: CONFIG, http: (...args) => fetch(...args), records: state.records, save: persist, kv, makeId: uid, loadPhoto,
  onChange: refreshAfterSync,
  onConflict: title => toast(`« ${title} » a aussi été modifiée ailleurs. Les deux versions sont gardées.`),
  lists: [{
    doc: 'famille', clean: cleanItems,
    active: () => lists.mode === 'shared',
    get: () => lists.shared,
    async save(l, changed) {
      await kv.set('sharedList', l);
      if (!changed) return;
      updateBadge();
      if (location.hash === '#/courses') refreshShopping();
    },
  }, {
    doc: 'menu', clean: cleanMenu,
    active: () => true,
    get: () => menu,
    async save(l, changed) {
      await kv.set('menu', l);
      if (changed && location.hash === '#/menu') refreshMenu();
    },
  }],
});
let syncState = 'ok';
const SYNC_TEXT = {
  sync: 'Mise à jour en cours…', ok: 'Recettes à jour.',
  offline: 'Hors ligne. Vos changements partiront au retour du réseau.',
  rights: "La base familiale refuse l'accès. Vérifiez ses règles.",
  quota: 'La limite quotidienne de la base est atteinte. Nouvel essai plus tard.',
  refused: "Une recette n'a pas pu être envoyée. Essayez de retirer sa photo.",
  server: 'La base familiale ne répond pas correctement. Nouvel essai bientôt.',
  auth: 'Reconnexion nécessaire.',
};
function renderSync() {
  const el = $('#syncStatus');
  if (!el) return;
  const n = sync.pending();
  // Sur la liste, on ne signale que les problèmes.
  el.hidden = el.dataset.quiet === '' && ['ok', 'sync'].includes(syncState);
  el.textContent = SYNC_TEXT[syncState] + (n && syncState !== 'sync' ? ` ${n} changement${n > 1 ? 's' : ''} à envoyer.` : '');
}
function syncNow() {
  if (!shared() || !sync.signedIn()) return;
  syncState = 'sync';
  renderSync();
  sync.run().then(() => { syncState = 'ok'; }, e => {
    console.warn(e);
    syncState = SYNC_TEXT[e.kind] ? e.kind : 'server';
    if (e.kind === 'auth' && !formDirty) { currentHash = null; route(); }
  }).then(() => {
    renderSync();
    if (!state.recipes.size && $('#results')) renderResults();
  });
}
function refreshAfterSync(ids) {
  const page = document.body.dataset.page;
  if (page === 'liste') renderResults();
  else if (page === 'corbeille') showTrash();
  else if (page === 'menu') refreshMenu();
  else if (page === 'frigo') renderFridge();
  // Un identifiant inconnu des recettes : une photo supplémentaire ajoutée ou retirée.
  else if (page === 'recette' && [...ids].some(id => id === location.hash.split('/')[2] || !state.recipes.has(id))) {
    const r = currentRecipe();
    if (r) { const y = scrollY; showRecipe(r); scrollTo(0, y); } else {
      toast("Cette recette vient d'être mise à la corbeille par un autre appareil.");
      location.replace('#/');
    }
  } // formulaire et mode cuisine : on ne dérange pas la personne
}

function warnMemory() {
  if (window.spare?.memory) toast('Cet appareil ne peut rien garder : évitez la navigation privée.');
}
function showLogin() {
  view.innerHTML = `<form id="login" class="empty">${icon('pot')}<h1>Recettes de famille</h1>
    <p>Entrez le mot de passe familial. Il ne sera demandé qu'une fois sur cet appareil.</p>
    ${isIOS && !isInstalled() ? `<p class="hint"><strong>Installez d'abord l'application.</strong> Dans Safari, touchez Partager,
      puis « Sur l'écran d'accueil », et ouvrez-la depuis son icône.</p>` : ''}
    <input class="sr" type="text" autocomplete="username" value="${esc(CONFIG.email)}" readonly tabindex="-1" aria-hidden="true">
    <input id="password" type="password" autocomplete="current-password" required aria-label="Mot de passe familial" placeholder="Mot de passe familial">
    <p id="loginError" class="error" role="alert"></p>
    <button class="btn primary wide">Entrer</button></form>`;
  $('#login').addEventListener('submit', async e => {
    e.preventDefault();
    if (await tryPassword($('#password').value, $('#loginError'), $('button', e.target))) {
      navigator.storage?.persist?.().catch(() => {});
      currentHash = null;
      syncNow();
      route();
      warnMemory();
    }
  });
}
const PASSWORD_ERRORS = {
  password: "Ce mot de passe n'est pas le bon.", attempts: 'Trop d\'essais. Attendez quelques minutes.',
  offline: 'Pas de connexion. Réessayez une fois en ligne.',
};
async function tryPassword(password, errorEl, button) {
  if (!password) { errorEl.textContent = 'Entrez le mot de passe.'; return false; } // les vieux Safari envoient un champ vide
  button.disabled = true;
  errorEl.textContent = '';
  try {
    // Rien sur l'appareil : dernier moment pour changer de stockage si celui-ci lit mais n'écrit pas.
    if (!state.records.size) await window.spare?.check(mark => kv.set('essai', mark).then(() => kv.get('essai')));
    await sync.signIn(password);
    return true;
  } catch (e) {
    console.warn(e);
    errorEl.textContent = PASSWORD_ERRORS[e.kind] || `La connexion a échoué. Détail : ${e.name} ${e.message}`;
    return false;
  } finally { button.disabled = false; }
}

/* ---------- Verrou Face ID ---------- */
const LOCK_AFTER = 5 * 60000;
let lockId = null, hiddenAt = 0;
function setLocked(on) {
  const el = $('#lock');
  if (on === !el.hidden) return;
  if (on) closeSheet(); // sinon il resterait visible devant le verrou
  el.hidden = !on;
  for (const part of [view, $('#tabs')]) part.inert = on;
  if (!on) { el.replaceChildren(); return; }
  el.innerHTML = `<form class="empty">${icon('lock')}<h2>Application verrouillée</h2>
    <button type="button" class="btn primary wide" data-act="unlock">Déverrouiller</button>
    <details><summary>Utiliser le mot de passe familial</summary>
      <input type="password" autocomplete="current-password" required aria-label="Mot de passe familial">
      <button class="btn wide">Entrer</button></details>
    <p class="error" role="alert"></p></form>`;
  $('form', el).addEventListener('submit', async e => {
    e.preventDefault();
    if (await tryPassword($('input', el).value, $('.error', el), $('details button', el))) {
      setLocked(false);
      if (document.body.dataset.page === 'connexion') route(); // la session avait aussi expiré
      syncNow();
    }
  });
  $('button', el).focus();
}

/* ---------- Petits éléments d'interface ---------- */
const ICONS = {
  back: '<path d="m15 5-7 7 7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  up: '<path d="M12 19V6m-6 6 6-6 6 6"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 2.8C19.500 15.400 12 20 12 20Z"/>',
  share: '<path d="M12 15V4m0 0L8 8m4-4 4 4M6 12v8h12v-8"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  size: '<path d="M3 18 8 6l5 12M4.800 14h6.400M15 18l3-7 3 7M16.200 15.500h3.600"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  pot: '<path d="M5 10h14v6a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-6ZM2.500 11H5m14 0h2.500M9 7V4.500M15 7V4.500M12 7V3.500"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 3200);
}
function updateBadge() {
  const n = shopItems().filter(i => !i.done).length;
  const b = $('#badge');
  b.hidden = !n;
  b.textContent = n;
}
const bioName = () => (isIOS ? 'Face ID ou Touch ID' : "la biométrie de l'appareil");
const photoHtml = r => (r.photo
  ? `<img src="${esc(r.photo)}" alt="">`
  : `<span class="noimg">${icon('pot')}</span>`);
const TEMPS = { chaud: 'Se sert chaud', froid: 'Se sert froid', deux: 'Se sert chaud ou froid' };
const infos = r => [...r.categories, TEMPS[r.temp], ...times(r)].filter(Boolean).join(', ');
const times = r => [r.prep && `Préparation ${formatMinutes(r.prep)}`, r.cook && `Cuisson ${formatMinutes(r.cook)}`].filter(Boolean);
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

/* ---------- Écran : liste ---------- */
function showList() {
  view.innerHTML = `
    <header class="bar"><h1>Mes recettes</h1>
      <a class="round primary" href="#/nouvelle" aria-label="Ajouter une recette">${icon('plus')}</a></header>
    <p id="syncStatus" class="meta" data-quiet hidden></p>
    ${isIOS && !isInstalled() && !shared() ? `<p class="hint"><strong>Installez l'application avant d'ajouter vos recettes.</strong>
      Dans Safari, touchez Partager, puis « Sur l'écran d'accueil ». L'application installée garde ses propres recettes, séparées de celles de Safari.</p>` : ''}
    <label class="search">${icon('search')}<input id="q" type="search" placeholder="Rechercher un titre, un ingrédient" aria-label="Rechercher" value="${esc(state.query)}" autocomplete="off"></label>
    ${state.recipes.size ? '<a class="btn small fridge" href="#/frigo">Cuisiner avec ce que j\'ai</a>' : ''}
    <div class="chips" id="chips"></div>
    <div id="results"></div>`;
  $('#q').addEventListener('input', e => { state.query = e.target.value; renderResults(); });
  renderResults();
  if (shared()) renderSync();
  scrollTo(0, state.listScroll);
}
function renderResults() {
  const all = [...state.recipes.values()].sort((a, b) => a.title.localeCompare(b.title, 'fr'));
  const out = $('#results');
  // Entrée, Plat et Dessert sont toujours proposés ; les autres étiquettes dès qu'une recette les utilise.
  const types = [...new Set([...CATEGORIES, ...all.flatMap(r => r.categories)])].filter(c => MAIN_TYPES.includes(c) || all.some(r => r.categories.includes(c)));
  if (state.filter && state.filter !== '*fav' && !types.includes(state.filter)) state.filter = '';
  const chip = (value, label) => `<button data-act="filter" data-v="${esc(value)}" aria-pressed="${state.filter === value}">${esc(label)}</button>`;
  $('#chips').innerHTML = chip('', 'Toutes') + chip('*fav', 'Favoris')
    + `<button data-act="quick" aria-pressed="${state.quick}">30 min max</button>`
    + ['chaud', 'froid'].map(t => `<button data-act="temp" data-v="${t}" aria-pressed="${state.temp === t}">${t === 'chaud' ? 'Chaud' : 'Froid'}</button>`).join('') + types.map(c => chip(c, c)).join('');
  if (!all.length && shared() && syncState === 'sync') {
    out.innerHTML = '<div class="empty"><p>Chargement des recettes de la famille…</p></div>';
    return;
  }
  if (!all.length) {
    out.innerHTML = `<div class="empty">${icon('pot')}<h2>Votre carnet est vide</h2>
      <p>${shared() ? 'Ajoutez la première recette : toute la famille la verra.' : "Ajoutez votre première recette, ou partez d'un exemple pour découvrir l'application."}</p>
      <a class="btn primary" href="#/nouvelle">Ajouter une recette</a>
      ${shared() ? '' : '<button class="btn" data-act="sample">Ajouter l\'exemple des crêpes</button>'}</div>`;
    return;
  }
  const words = normalize(state.query).split(/\s+/).filter(Boolean);
  const shown = all.filter(r => {
    if (state.filter === '*fav' ? !r.favorite : state.filter && !r.categories.includes(state.filter)) return false;
    if (state.quick && !(r.prep + r.cook > 0 && r.prep + r.cook <= 30)) return false;
    if (state.temp && r.temp !== state.temp && r.temp !== 'deux') return false;
    const hay = normalize([r.title, ...r.categories, ...r.ingredients].join(' '));
    return words.every(w => hay.includes(w));
  });
  // Les recettes sont rangées par étiquette, et figurent sous chacune des leurs ; une seule étiquette choisie se passe de titre.
  const groups = (types.includes(state.filter) ? [state.filter] : types).map(c => [c, shown.filter(r => r.categories.includes(c))]).filter(([, list]) => list.length);
  const grid = list => `<ul class="grid">${list.map(r => `
    <li><a class="card" href="#/recette/${esc(r.id)}">
      <span class="thumb">${photoHtml(r)}${r.favorite ? `<i class="fav" title="Favori">${icon('heart')}</i>` : ''}</span>
      <strong>${esc(r.title)}</strong>
      <small>${esc([...r.categories, r.prep + r.cook ? formatMinutes(r.prep + r.cook) : ''].filter(Boolean).join(', '))}</small></a></li>`).join('')}</ul>`;
  out.innerHTML = shown.length
    ? groups.map(([c, list]) => (types.includes(state.filter) ? '' : `<h2 class="type">${esc(c)}</h2>`) + grid(list)).join('')
    : `<div class="empty"><p>Aucune recette ne correspond. Essayez un autre mot ou une autre étiquette.${state.quick ? ' Le filtre « 30 min max » ne montre que les recettes dont les temps sont remplis.' : ''}${state.temp ? ' Les filtres « Chaud » et « Froid » ne montrent que les recettes où c\'est précisé.' : ''}</p></div>`;
}

/* ---------- Écran : recette ---------- */
const servingsOf = r => state.servings[r.id] || r.servings;
const scaledLines = (r, servings = servingsOf(r)) => r.ingredients.map(l => {
  if (isHeading(l)) return { heading: l };
  return scaleIngredient(l, servings / r.servings);
});
const ingredientsHtml = r => `<ul class="ingredients">${scaledLines(r).map(l => (l.heading
  ? `<li class="sub">${esc(l.heading)}</li>`
  : `<li>${l.qty ? `<b>${esc(l.qty)}</b>` : ''}${esc(l.rest)}</li>`)).join('')}</ul>`;

function showRecipe(r) {
  const n = servingsOf(r);
  const url = /^https?:\/\//i.test(r.source);
  view.innerHTML = `
    <header class="bar"><a class="round" href="#/" aria-label="Retour aux recettes">${icon('back')}</a><span class="grow"></span>
      <button class="round ${r.favorite ? 'isfav' : ''}" data-act="fav" aria-pressed="${r.favorite}" aria-label="Favori">${icon('heart')}</button>
      <button class="round" data-act="share" aria-label="Partager la recette">${icon('share')}</button>
      <a class="btn small" href="#/modifier/${esc(r.id)}">Modifier</a></header>
    <article class="recipe"><div>
      ${r.photo ? `<button class="hero" data-act="zoom" data-id="" aria-label="Agrandir la photo">${photoHtml(r)}</button>` : ''}
      <h1>${esc(r.title)}</h1>
      <p class="meta">${esc(infos(r))}</p>
      ${photosOf(r.id).length ? `<div class="strip">${photosOf(r.id).map((p, i) => `<button data-act="zoom" data-id="${esc(p.id)}" aria-label="Agrandir la photo ${i + 2}"></button>`).join('')}</div>` : ''}
      ${r.steps.length ? `<a class="btn primary wide" href="#/cuisiner/${esc(r.id)}">Commencer à cuisiner</a>` : ''}
      ${r.ingredients.length ? `<section><div class="row"><h2>Ingrédients</h2>
        <div class="stepper"><button data-act="less" aria-label="Moins de portions" ${n <= 1 ? 'disabled' : ''}>${icon('minus')}</button>
          <span aria-live="polite"><b>${n}</b> ${n > 1 ? 'portions' : 'portion'}</span>
          <button data-act="more" aria-label="Plus de portions">${icon('plus')}</button></div></div>
        ${ingredientsHtml(r)}
        <button class="btn wide" data-act="shop">Ajouter à la liste de courses</button></section>` : ''}
      <button class="btn wide" data-act="plan">Ajouter au menu</button>
      <button class="btn wide" data-act="duplicate">Créer une variante</button></div><div>
      ${r.steps.length ? `<section><h2>Étapes</h2><ol class="steps">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol></section>` : ''}
      ${r.notes ? `<section><h2>Notes</h2><p class="notes">${esc(r.notes)}</p></section>` : ''}
      ${r.source ? `<p class="meta">Source : ${url ? `<a href="${esc(r.source)}" target="_blank" rel="noopener noreferrer">${esc(r.source)}</a>` : esc(r.source)}</p>` : ''}
    </div></article>`;
  for (const b of view.querySelectorAll('.strip button')) fillPhoto(b);
}
async function fillPhoto(el) {
  const photo = await loadPhoto({ id: el.dataset.id }).catch(() => '');
  if (photo) el.innerHTML = photoHtml({ photo });
}
function recipeText(r) {
  const n = servingsOf(r);
  return [r.title, [`${n} portion${n > 1 ? 's' : ''}`, ...times(r)].join(', '),
    r.ingredients.length && 'Ingrédients\n' + scaledLines(r).map(l => l.heading || `- ${l.qty}${l.rest}`).join('\n'),
    r.steps.length && 'Étapes\n' + r.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    r.notes && 'Notes\n' + r.notes, r.source && 'Source : ' + r.source].filter(Boolean).join('\n\n');
}

/* ---------- Partage d'une recette ---------- */
const sendsFiles = isIOS || /Android/.test(navigator.userAgent); // ailleurs, télécharger est plus simple
const canSave = 'download' in HTMLAnchorElement.prototype || !!navigator.canShare; // faux avant iOS 13 : ni PDF ni export possibles
let shareFile = null, shareText = '';
async function pdfPhoto(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  // Même cadrage que dans l'application : l'image est centrée, deux fois plus large que haute au maximum.
  const w = img.naturalWidth, h = Math.min(img.naturalHeight, w / 2), k = Math.min(1, 1200 / w);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, (img.naturalHeight - h) / 2, w, h, 0, 0, c.width, c.height);
  return { jpeg: atob(c.toDataURL('image/jpeg', 0.85).split(',')[1]), width: c.width, height: c.height };
}
async function makePdf(r) {
  const n = servingsOf(r);
  const data = {
    title: r.title, meta: infos(r), portions: `${n} portion${n > 1 ? 's' : ''}`,
    ingredients: scaledLines(r), steps: r.steps, notes: r.notes, source: r.source,
    photo: r.photo ? await pdfPhoto(r.photo).catch(() => null) : null,
  };
  return new File([recipePdf(data)], pdfFileName(r.title), { type: 'application/pdf' });
}
// Le PDF est préparé dès l'ouverture : iOS n'accepte d'ouvrir le partage que juste après un toucher.
async function openShare({ title, note, text, make }) {
  const el = $('#sheet');
  shareFile = null;
  shareText = text;
  el.innerHTML = `<h2 id="sheetTitle">${title}</h2>
    <p class="meta">${canSave ? note : 'Cet appareil est trop ancien pour créer le PDF. Faites-le depuis un appareil plus récent.'}</p>
    ${canSave ? '<button class="btn primary wide" data-act="sharepdf" disabled>Préparation du PDF…</button>' : ''}
    <button class="btn wide" data-act="sharetext">${navigator.share ? 'Envoyer en texte' : canSave ? 'Copier le texte' : 'Envoyer par e-mail'}</button>
    <button class="btn wide" data-act="closesheet">Annuler</button>`;
  el.showModal();
  if (!canSave) return;
  const button = $('[data-act=sharepdf]', el);
  try {
    const file = await make();
    if (!button.isConnected) return; // fermé ou rouvert entre-temps
    shareFile = file;
    button.textContent = sendsFiles && navigator.canShare?.({ files: [file] }) ? 'Envoyer en PDF' : 'Télécharger le PDF';
    button.disabled = false;
  } catch (e) {
    console.error(e);
    button.textContent = "Le PDF n'a pas pu être créé";
  }
}
function closeSheet() {
  const el = $('#sheet');
  if (el.open) el.close();
  el.className = '';
  el.replaceChildren();
}
function download(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ---------- Écran : formulaire ---------- */
const EXTRA_MAX = 5;
let formDirty = false, formPhoto = '', photoBusy = false, formRecipe = null;
let formExtra = []; // photos supplémentaires affichées : { id (si déjà enregistrée), photo }
let draft = null; // recette à recopier dans le prochain formulaire vide
function showForm(r) {
  const copy = r ? null : draft;
  draft = null;
  formRecipe = r || null;
  formDirty = false; photoBusy = false;
  formPhoto = (r || copy)?.photo || '';
  formExtra = copy?.extra || (r ? photosOf(r.id).map(p => ({ id: p.id, photo: '' })) : []);
  const v = r || copy || { title: '', categories: [], servings: 4, prep: 0, cook: 0, ingredients: [], steps: [], notes: '', source: '' };
  formTags = new Set(v.categories);
  view.innerHTML = `<form id="form" autocomplete="off">
    <header class="bar"><button type="button" class="btn small" data-act="cancel">Annuler</button>
      <h1 class="mid">${r ? 'Modifier' : 'Nouvelle recette'}</h1><button class="btn small primary">Enregistrer</button></header>
    <div class="fields">
      ${r || copy ? '' : '<button type="button" class="btn wide" data-act="paste">Importer depuis un lien ou un texte</button>'}
      <div class="photo"><div id="preview"></div>
        <label class="btn">Choisir une photo<input id="photo" type="file" accept="image/*"></label>
        <button type="button" class="btn" data-act="nophoto" id="nophoto">Retirer</button></div>
      <div class="extras"><strong>Autres photos</strong><small>Une fiche manuscrite ou les étapes, par exemple. ${EXTRA_MAX} au plus.</small>
        <div class="strip" id="extras"></div>
        <label class="btn" id="addextra">Ajouter une photo<input id="extra" type="file" accept="image/*" multiple></label></div>
      <label>Titre<input name="title" required maxlength="200" value="${esc(v.title)}"></label>
      <div class="group" role="group" aria-labelledby="tagsTitle"><strong id="tagsTitle">Étiquettes</strong><small>Une ou plusieurs.</small>
        <div class="chips wrap" id="tags"></div>
        <div class="addline"><input id="newTag" maxlength="30" aria-label="Nouvelle étiquette" placeholder="Autre étiquette" enterkeyhint="done"><button type="button" class="btn" data-act="addtag">Ajouter</button></div></div>
      <label>Se sert<select name="temp">${[['', 'Non précisé'], ['chaud', 'Chaud'], ['froid', 'Froid'], ['deux', 'Chaud ou froid']].map(([value, label]) => `<option value="${value}"${value === (v.temp || '') ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
      <div class="group"><label for="servings">Portions</label>
        <div class="number"><button type="button" data-act="portion" data-n="-1" aria-label="Moins de portions">${icon('minus')}</button>
          <input id="servings" name="servings" type="number" inputmode="numeric" pattern="[0-9]*" min="1" max="999" step="1" required value="${v.servings}">
          <button type="button" data-act="portion" data-n="1" aria-label="Plus de portions">${icon('plus')}</button></div></div>
      <div class="three">
        <label>Prép. (min)<input name="prep" type="number" inputmode="numeric" min="0" max="9999" value="${v.prep || ''}"></label>
        <label>Cuisson (min)<input name="cook" type="number" inputmode="numeric" min="0" max="9999" value="${v.cook || ''}"></label></div>
      <div class="group" role="group" aria-labelledby="ingredientsTitle"><strong id="ingredientsTitle">Ingrédients</strong><small>Quantité en premier. Une ligne finie par « : » devient un sous-titre.</small>
        <ul class="items" id="ingredients"></ul>
        <button type="button" class="btn wide" data-act="addline" data-list="ingredients">Ajouter un ingrédient</button></div>
      <div class="group" role="group" aria-labelledby="stepsTitle"><strong id="stepsTitle">Étapes</strong>
        <ol class="items" id="steps"></ol>
        <button type="button" class="btn wide" data-act="addline" data-list="steps">Ajouter une étape</button></div>
      <label>Notes<textarea name="notes" rows="3">${esc(v.notes)}</textarea></label>
      <label>Source<input name="source" placeholder="Lien, livre, personne" value="${esc(v.source)}"></label>
      ${r ? '<button type="button" class="btn danger wide" data-act="delete">Supprimer la recette</button>' : ''}
    </div></form>`;
  const form = $('#form');
  renderTags();
  setLines('ingredients', v.ingredients);
  setLines('steps', v.steps);
  form.addEventListener('input', e => { formDirty = true; if (e.target.matches('.items textarea')) fitLine(e.target); });
  form.addEventListener('keydown', formKey);
  form.addEventListener('paste', formPaste);
  form.addEventListener('submit', e => { e.preventDefault(); submitForm(form, r); });
  $('#photo').addEventListener('change', pickPhoto);
  $('#extra').addEventListener('change', pickPhoto);
  renderPreview();
  Promise.all(formExtra.filter(p => !p.photo).map(async p => { p.photo = await loadPhoto(p).catch(() => '') || ''; }))
    .then(() => { if ($('#form') === form) renderPreview(); });
}
/* ----- Étiquettes, ingrédients et étapes du formulaire ----- */
let formTags = new Set();
function renderTags() {
  const known = new Set([...CATEGORIES, ...[...state.recipes.values()].flatMap(r => r.categories), ...formTags]);
  $('#tags').innerHTML = [...known].map(t => `<button type="button" data-act="tag" data-v="${esc(t)}" aria-pressed="${formTags.has(t)}">${esc(t)}</button>`).join('');
}
const LINES = { ingredients: ['Ingrédient', '250 g de farine'], steps: ['Étape', 'Mélanger la farine et les œufs.'] };
// Les champs grandissent avec leur texte.
function fitLine(box) {
  box.style.height = 'auto';
  box.style.height = box.scrollHeight + 2 + 'px';
}
function newLine(text) {
  const li = document.createElement('li');
  li.innerHTML = `<textarea rows="1" enterkeyhint="next"></textarea><button type="button" data-act="upline">${icon('up')}</button><button type="button" data-act="delline">${icon('close')}</button>`;
  li.firstChild.value = text;
  return li;
}
function labelLines(list) {
  const [name, example] = LINES[list.id];
  Array.from(list.children).forEach((li, i) => {
    const [box, up, del] = Array.from(li.children), label = `${name} ${i + 1}`;
    box.setAttribute('aria-label', label);
    box.placeholder = i ? '' : example;
    up.disabled = !i;
    up.setAttribute('aria-label', `Monter : ${label}`);
    del.setAttribute('aria-label', `Retirer : ${label}`);
  });
}
function setLines(id, lines) {
  const list = $('#' + id);
  list.innerHTML = '';
  for (const text of lines.length ? lines : ['']) list.appendChild(newLine(text));
  labelLines(list);
  Array.from(list.querySelectorAll('textarea')).forEach(fitLine);
}
const linesText = id => Array.from($('#' + id).querySelectorAll('textarea')).map(b => b.value.replace(/\s*\n\s*/g, ' ')).join('\n');
// Ajoute des lignes après « li » (à la fin sans lui) et place le curseur dans la dernière.
function insertLines(list, li, texts) {
  let last = li || list.lastElementChild;
  for (const text of texts) {
    const added = newLine(text);
    list.insertBefore(added, last ? last.nextSibling : null);
    fitLine(added.firstChild);
    last = added;
  }
  labelLines(list);
  last.firstChild.focus();
}
// Entrée : ligne suivante, sans jamais envoyer le formulaire.
function formKey(e) {
  if (e.keyCode !== 13 || e.isComposing) return; // keyCode : e.key manque sous iOS 9
  if (e.target.id === 'newTag') { e.preventDefault(); actions.addtag(); }
  if (!e.target.matches('.items textarea')) return;
  e.preventDefault();
  const li = e.target.parentNode, next = li.nextElementSibling;
  if (next && !next.firstChild.value) next.firstChild.focus();
  else if (e.target.value.trim()) insertLines(li.parentNode, li, ['']);
}
// Plusieurs lignes collées d'un coup deviennent autant d'ingrédients ou d'étapes.
function formPaste(e) {
  if (!e.target.matches('.items textarea') || !e.clipboardData) return;
  const box = e.target, li = box.parentNode, list = li.parentNode;
  const lines = splitLines(e.clipboardData.getData('text'), list.id === 'steps');
  if (lines.length < 2) return;
  e.preventDefault();
  const after = box.value.slice(box.selectionEnd);
  box.value = box.value.slice(0, box.selectionStart) + lines.shift();
  lines[lines.length - 1] += after;
  fitLine(box);
  insertLines(list, li, lines);
  formDirty = true;
}
addEventListener('resize', () => { for (const box of Array.from(document.querySelectorAll('.items textarea'))) fitLine(box); });
function renderPreview() {
  $('#preview').innerHTML = photoHtml({ photo: formPhoto });
  $('#nophoto').hidden = !formPhoto;
  $('#extras').innerHTML = formExtra.map((p, i) => `<div>${photoHtml(p)}<button type="button" class="round" data-act="delextra" data-n="${i}" aria-label="Retirer la photo ${i + 2}">${icon('close')}</button></div>`).join('');
  $('#extras').hidden = !formExtra.length;
  $('#addextra').hidden = formExtra.length >= EXTRA_MAX;
}
// Réduit une image pour qu'elle tienne dans un document Firestore (1 Mio au plus, texte compris).
const PHOTO_MAX = 700000;
// turn : sens de la photo (1 à 8, norme Exif), quand le navigateur ne la redresse pas lui-même.
async function encodePhoto(url, largest = 1200, turn = 1) {
  const img = new Image();
  if (/^https:/.test(url)) img.crossOrigin = 'anonymous'; // photo d'un autre site : à copier, donc à lire
  img.src = url;
  await img.decode();
  for (let side = largest, quality = 0.82; ; side *= 0.8, quality = 0.75) {
    const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
    c.width = turn > 4 ? h : w;
    c.height = turn > 4 ? w : h;
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    if (turn > 1) g.setTransform(...[[-1, 0, 0, 1, w, 0], [-1, 0, 0, -1, w, h], [1, 0, 0, -1, 0, h], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, h, 0], [0, -1, -1, 0, h, w], [0, -1, 1, 0, 0, w]][turn - 2]);
    g.drawImage(img, 0, 0, w, h);
    const data = c.toDataURL('image/jpeg', quality);
    if (data.length <= PHOTO_MAX) return data;
  }
}
async function pickPhoto(e) {
  const extra = e.target.id === 'extra';
  let files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  if (photoBusy) return toast('La photo est encore en préparation.');
  const form = $('#form'), room = extra ? EXTRA_MAX - formExtra.length : 1;
  if (files.length > room) toast(`${EXTRA_MAX} autres photos au plus : les dernières n'ont pas été ajoutées.`);
  files = files.slice(0, room);
  photoBusy = true;
  for (const file of files) {
    const url = URL.createObjectURL(file);
    try {
      const photo = await encodePhoto(url, extra ? 1600 : 1200, window.photoTurn ? await window.photoTurn(file) : 1); // plus fine : une fiche manuscrite doit rester lisible
      if ($('#form') !== form) return; // l'utilisateur a quitté le formulaire entre-temps
      if (extra) formExtra.push({ photo }); else formPhoto = photo;
      formDirty = true;
      renderPreview();
    } catch {
      toast("Cette image n'a pas pu être lue. Essayez-en une autre.");
    } finally { URL.revokeObjectURL(url); }
  }
  if ($('#form') === form) photoBusy = false;
}
/* ----- Import depuis un lien ----- */
// Un navigateur n'a pas le droit de lire la page d'un autre site : ce service public la lit et la renvoie.
const READER = 'https://r.jina.ai/';
// Donne la recette, ou lève une erreur dont le message s'adresse à la personne.
async function readLink(link) {
  let res, html;
  try {
    res = await fetch(READER + link, { headers: { 'X-Return-Format': 'html' }, signal: AbortSignal.timeout?.(45000) });
    html = await res.text();
  } catch { throw new Error("La page n'a pas pu être lue. Vérifiez la connexion, puis réessayez."); }
  if (res.status === 429) throw new Error('Trop de recettes importées à la suite. Réessayez dans une minute.');
  const p = res.ok ? parseRecipePage(html, link) : null;
  if (!p) throw new Error("Pas de recette trouvée à cette adresse. Copiez plutôt le texte de la recette, puis collez-le ici.");
  return p;
}
const formFilled = f => !!(f.title.value || linesText('ingredients').trim() || linesText('steps').trim());
function fillForm(f, p) {
  for (const [name, value] of Object.entries({ title: p.title, servings: p.servings || 4, prep: p.prep || '', cook: p.cook || '',
    notes: p.notes, source: p.source })) f[name].value = value;
  setLines('ingredients', p.ingredients);
  setLines('steps', p.steps);
  if (p.categories?.length) { formTags = new Set(p.categories); renderTags(); }
  formDirty = true;
}
async function importPhoto(form, url) {
  if (!url || formPhoto || photoBusy) return;
  photoBusy = true;
  try {
    const photo = await Promise.race([encodePhoto(url), new Promise((ok, ko) => { setTimeout(() => ko(new Error('trop long')), 20000); })]);
    if ($('#form') !== form) return;
    formPhoto = photo;
    renderPreview();
  } catch {
    if ($('#form') === form) toast("La photo n'a pas pu être récupérée. Vous pouvez en ajouter une.");
  } finally { if ($('#form') === form) photoBusy = false; }
}
async function submitForm(form, old) {
  if (photoBusy) return toast('La photo est encore en préparation.');
  if ($('#newTag').value.trim()) actions.addtag(); // écrite, mais pas encore ajoutée
  if (!formTags.size) {
    $('#tags').scrollIntoView({ block: 'center' });
    return toast('Choisissez au moins une étiquette.');
  }
  const f = {};
  for (const el of Array.from(form.elements)) if (el.name) f[el.name] = el.value;
  const r = cleanRecipe({
    id: old?.id || uid(), title: f.title, categories: [...formTags], temp: f.temp, servings: f.servings, prep: f.prep, cook: f.cook,
    ingredients: splitLines(linesText('ingredients')), steps: splitLines(linesText('steps'), true),
    notes: f.notes.trim(), source: f.source.trim(), photo: formPhoto, favorite: !!old?.favorite, updatedAt: Date.now(),
  }, uid);
  if (!r) return toast('Donnez un titre à la recette.');
  const extra = formExtra, kept = new Set(extra.map(p => p.id));
  await saveRecipe(r, old?.sync.base);
  for (const p of old ? photosOf(r.id) : []) if (!kept.has(p.id)) await persist(tombstone(p));
  for (const [i, p] of extra.entries()) {
    if (p.id) continue;
    const id = uid();
    await persist({ id, photoOf: r.id, at: Date.now() + i, photo: p.photo, sync: { dirty: true, base: '' } });
    p.id = id;
  }
  syncNow();
  delete state.servings[r.id];
  formDirty = false;
  toast('Recette enregistrée');
  location.replace('#/recette/' + r.id);
}

/* ---------- Écran : avec ce que j'ai ---------- */
const have = new Set(); // clés des produits cochés, propres à l'appareil
function showFridge() {
  view.innerHTML = `<header class="bar"><a class="round" href="#/" aria-label="Retour aux recettes">${icon('back')}</a><h1>Avec ce que j'ai</h1></header>
    <p class="meta">Cochez ce que vous avez. Le sel, le poivre et l'eau ne sont pas comptés.</p>
    <label class="search fridge">${icon('search')}<input id="product" type="search" placeholder="Chercher un ingrédient" aria-label="Chercher un ingrédient" autocomplete="off"></label>
    <div id="products"></div><div id="cookable"></div>`;
  $('#product').addEventListener('input', renderFridge);
  renderFridge();
}
function renderFridge() {
  const recipes = [...state.recipes.values()], products = new Map();
  for (const r of recipes) {
    for (const p of new Map(r.ingredients.map(productOf).filter(Boolean).map(p => [p.key, p])).values()) {
      const known = products.get(p.key);
      if (known) known.n++; else products.set(p.key, { ...p, n: 1 });
    }
  }
  const query = normalize($('#product').value), LIMIT = 24;
  const all = [...products.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label, 'fr'));
  const chip = p => `<button data-act="have" data-v="${esc(p.key)}" aria-pressed="${have.has(p.key)}">${esc(p.label)}</button>`;
  const on = all.filter(p => have.has(p.key)), off = all.filter(p => !have.has(p.key) && normalize(p.label).includes(query));
  $('#products').innerHTML = (on.length ? `<div class="row"><h2>J'ai</h2><button class="btn small" data-act="havenone">Tout décocher</button></div><div class="chips wrap">${on.map(chip).join('')}</div>` : '')
    + (off.length ? `<h2>${query ? 'Ingrédients trouvés' : 'Ingrédients de vos recettes'}</h2><div class="chips wrap">${off.slice(0, LIMIT).map(chip).join('')}</div>`
      : query ? '<p class="meta">Aucun autre ingrédient de vos recettes ne correspond.</p>' : '')
    + (off.length > LIMIT ? `<p class="meta">Et ${off.length - LIMIT} de plus : écrivez quelques lettres pour les trouver.</p>` : '');
  const lacks = m => (m.length ? `Il manque ${m.slice(0, 4).join(', ')}${m.length > 4 ? ` et ${m.length - 4} de plus` : ''}` : 'Vous avez tout');
  const found = cookable(recipes, have).slice(0, 30);
  $('#cookable').innerHTML = found.length ? `<h2 class="type">Recettes possibles</h2><ul class="lines">${found.map(({ recipe: r, missing }) => `<li><a href="#/recette/${esc(r.id)}">
      <span class="thumb">${photoHtml(r)}</span><span><strong>${esc(r.title)}</strong><small>${esc(lacks(missing))}</small></span></a></li>`).join('')}</ul>`
    : '<div class="empty"><p>Les recettes apparaîtront ici, en commençant par celles où il manque le moins de choses.</p></div>';
}

/* ---------- Écran : mode cuisine ---------- */
const wide = matchMedia('(min-width: 700px) and (min-height: 500px)'); // tablette : assez de place pour montrer les ingrédients d'office
const COOK_SIZES = ['normale', 'grande', 'très grande'];
let cookSize = 0;
try { cookSize = Math.min(2, Math.max(0, +localStorage.getItem('cookSize') || 0)); } catch { /* indisponible */ }
let cooking = null;
function showCook(r, step) {
  cooking = r;
  const last = r.steps.length - 1;
  step = Math.min(Math.max(0, step), last);
  const text = r.steps[step];
  const open = $('#cookIng')?.open ?? wide.matches, scrolled = $('#cookIng')?.scrollTop || 0;
  view.innerHTML = `<div class="cook size${cookSize}${r.ingredients.length ? '' : ' alone'}">
    <header class="bar"><a class="round" href="#/recette/${esc(r.id)}" aria-label="Quitter le mode cuisine">${icon('close')}</a>
      <p class="mid">${esc(r.title)}</p>
      <button class="round" data-act="cooksize" aria-label="Taille du texte : ${COOK_SIZES[cookSize]}">${icon('size')}</button><span class="count">${step + 1}/${last + 1}</span></header>
    <progress max="${last + 1}" value="${step + 1}" aria-label="Avancement"></progress>
    <p class="now">${esc(text)}</p>
    ${r.ingredients.length ? `<details id="cookIng"${open ? ' open' : ''}><summary>Ingrédients pour ${servingsOf(r)}</summary>${ingredientsHtml(r)}</details>` : ''}
    <footer><button class="btn" data-act="step" data-n="${step - 1}" ${step ? '' : 'disabled'}>Précédente</button>
      ${step < last ? `<button class="btn primary" data-act="step" data-n="${step + 1}">Étape suivante</button>`
    : `<a class="btn primary" href="#/recette/${esc(r.id)}">Terminer</a>`}</footer></div>`;
  if (scrolled) $('#cookIng').scrollTop = scrolled;
}
wide.addEventListener('change', () => { // écran partagé ou tourné pendant la cuisine
  const el = $('#cookIng');
  if (el) el.open = wide.matches;
});
let cookStep = 0, wakeLock = null;
async function keepAwake() {
  if (!location.hash.startsWith('#/cuisiner/') || document.hidden || (wakeLock && !wakeLock.released)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    if (!location.hash.startsWith('#/cuisiner/')) releaseAwake();
  } catch { /* non pris en charge ou économie d'énergie */ }
}
function releaseAwake() { wakeLock?.release().catch(() => {}); wakeLock = null; }

/* ---------- Écran : courses ---------- */
let usual = []; // articles habituels, propres à l'appareil
function showShopping() {
  const items = shopItems(), done = items.filter(i => i.done).length;
  const todo = items.filter(i => !i.done).map(i => ({ ...i, aisle: aisleOf(i.text) }));
  const aisles = [...AISLE_NAMES.map(a => [a, todo.filter(i => i.aisle === a)]), ['Déjà pris', items.filter(i => i.done)]].filter(([, list]) => list.length);
  view.innerHTML = `<header class="bar"><h1>Courses</h1></header>
    ${shared() ? `<div class="segment" role="group" aria-label="Liste affichée">
      <button data-act="listmode" data-v="own" aria-pressed="${lists.mode === 'own'}">Ma liste</button>
      <button data-act="listmode" data-v="shared" aria-pressed="${lists.mode === 'shared'}">Liste familiale</button></div>
      <p class="meta listnote">${lists.mode === 'shared' ? 'Visible et modifiable par toute la famille.' : 'Visible uniquement sur cet appareil.'}</p>` : ''}
    <form id="add" class="addline"><input name="t" placeholder="Ajouter un article" aria-label="Article à ajouter" autocomplete="off" maxlength="200" required><button class="btn primary">Ajouter</button></form>
    <div class="usual">${usual.length ? '<button class="btn small" data-act="addusual">Ajouter mes habituels</button><button class="btn small" data-act="usual" aria-label="Modifier mes courses habituelles">Modifier</button>'
    : '<button class="btn small" data-act="usual">Préparer mes courses habituelles</button>'}</div>
    ${items.length ? `${aisles.map(([name, list]) => `<h2 class="aisle">${esc(name)}</h2><ul class="shop">${list.map(i => `
      <li><label><input type="checkbox" data-id="${esc(i.id)}"${i.done ? ' checked' : ''}><span>${esc(i.text)}</span></label></li>`).join('')}</ul>`).join('')}
      <div class="actions">${done ? '<button class="btn" data-act="cleardone">Retirer les articles cochés</button>' : ''}
      <button class="btn danger" data-act="clearall">Vider la liste</button></div>`
    : '<div class="empty"><h2>Rien à acheter</h2><p>Ajoutez un article ici, ou ouvrez une recette et touchez « Ajouter à la liste de courses ».</p></div>'}`;
  $('#add').addEventListener('submit', async e => {
    e.preventDefault();
    const text = e.target.t.value.trim();
    if (!text) return;
    await saveShopping(mergeShopping(shopItems(), [text], uid));
    showShopping();
    $('#add input').focus();
  });
}

function refreshShopping() {
  const text = $('#add input').value, focused = document.activeElement === $('#add input'), y = scrollY;
  showShopping();
  $('#add input').value = text;
  if (focused) $('#add input').focus({ preventScroll: true });
  scrollTo(0, y);
}

/* ---------- Écran : menu ---------- */
const SLOTS = { midi: 'Midi', soir: 'Soir' };
let weekOffset = 0, pickDay = '', pickSlot = '', ideas = [], ideaAt = 0;
const weekLabel = days => {
  const a = days[0], b = days[6], month = d => d.toLocaleDateString('fr-FR', { month: 'long' });
  return `du ${a.getDate()}${a.getMonth() === b.getMonth() ? '' : ' ' + month(a)}${a.getFullYear() === b.getFullYear() ? '' : ' ' + a.getFullYear()} au ${b.getDate()} ${month(b)} ${b.getFullYear()}`;
};
const whenName = (day, slot) => dayName(new Date(day + 'T12:00')) + (slot ? `, ${slot}` : '');
const dayName = d => { const s = d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }); return s[0].toUpperCase() + s.slice(1); };
const weekDays = () => { const m = addDays(mondayOf(new Date()), 7 * weekOffset); return Array.from({ length: 7 }, (_, i) => addDays(m, i)); };
// Repas affichés, à venir, dont les ingrédients ne sont pas encore dans les courses.
function mealsToBuy() {
  const today = dayKey(new Date()), days = weekDays().map(dayKey);
  return menu.items.filter(i => !i.done && i.day >= today && days.includes(i.day) && state.recipes.get(i.recipe)?.ingredients.length);
}
function showMenu() {
  const days = weekDays(), today = dayKey(new Date()), n = mealsToBuy().length;
  const title = { '-1': 'Semaine dernière', 0: 'Cette semaine', 1: 'Semaine prochaine' }[weekOffset]
    || `Semaine du ${days[0].toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}`;
  view.innerHTML = `<header class="bar"><button class="round" data-act="week" data-n="-1" aria-label="Semaine précédente">${icon('back')}</button>
      <h1 class="mid">${title}</h1><button class="round" data-act="week" data-n="1" aria-label="Semaine suivante">${icon('next')}</button></header>
    <p class="meta">${shared() ? 'Le menu est commun à toute la famille.' : 'Le menu est enregistré sur cet appareil.'}</p>
    <div class="week">${days.map(d => {
    const key = dayKey(d), meals = menu.items.filter(i => i.day === key);
    const list = slot => `<ul>${meals.filter(i => i.slot === slot).map(i => {
      const r = state.recipes.get(i.recipe);
      const info = [r && `${i.servings} portion${i.servings > 1 ? 's' : ''}`, r && i.done && 'ajouté aux courses'].filter(Boolean).join(', ');
      const label = `${esc(r ? r.title : i.text)}${info ? `<small>${info}</small>` : ''}`;
      return `<li>${r ? `<a href="#/recette/${esc(r.id)}">${label}</a>` : `<span>${label}</span>`}
        <button class="round" data-act="unplan" data-id="${esc(i.id)}" aria-label="Retirer ${esc(i.text)} du menu">${icon('close')}</button></li>`;
    }).join('')}</ul>`;
    return `<section class="day${key === today ? ' today' : ''}"><h2>${dayName(d)}</h2>
      ${meals.some(i => !i.slot) ? `<div class="slot"><h3>Repas</h3>${list('')}</div>` : ''}
      ${Object.entries(SLOTS).map(([slot, label]) => `<div class="slot"><h3>${label}</h3>${list(slot)}
        <button class="round" data-act="pick" data-day="${key}" data-slot="${slot}" aria-label="Ajouter un repas, ${whenName(key, slot)}">${icon('plus')}</button></div>`).join('')}</section>`;
  }).join('')}</div>
    <div class="actions"><button class="btn wide" data-act="sharemenu" ${menu.items.some(i => days.some(d => dayKey(d) === i.day)) ? '' : 'disabled'}>Envoyer le menu</button><button class="btn primary wide" data-act="buy" ${n ? '' : 'disabled'}>${n ? `Ajouter ${n > 1 ? `les ${n} repas` : 'le repas'} aux courses` : 'Aucun repas à ajouter aux courses'}</button></div>`;
}
function refreshMenu() { const y = scrollY; showMenu(); scrollTo(0, y); }
async function addMeal(day, slot, text, r, servings) {
  await saveMenu([...menu.items, { id: uid(), day, slot, text, recipe: r ? r.id : '', servings: servings || 1, done: false }]);
}
function openSheet(html) {
  const el = $('#sheet');
  el.className = '';
  el.innerHTML = html;
  if (!el.open) el.showModal();
  el.scrollTop = 0;
  return el;
}
function showIdea() {
  const r = ideas[ideaAt % ideas.length];
  openSheet(`<h2 id="sheetTitle">Une idée pour ${whenName(pickDay, pickSlot).toLowerCase()}</h2>
    <div class="idea"><span class="thumb">${photoHtml(r)}</span><div><strong>${esc(r.title)}</strong><p class="meta">${esc(infos(r))}</p></div></div>
    <button class="btn primary wide" data-act="pickrecipe" data-id="${esc(r.id)}">Ajouter au menu</button>
    ${ideas.length > 1 ? '<button class="btn wide" data-act="nextidea">Une autre idée</button>' : ''}
    <button class="btn wide" data-act="pick" data-day="${pickDay}" data-slot="${pickSlot}">Choisir moi-même</button>
    <button class="btn wide" data-act="closesheet">Annuler</button>`);
}
function renderPicks() {
  const text = $('#pickText').value.trim(), words = normalize(text).split(/\s+/).filter(Boolean);
  const found = [...state.recipes.values()].filter(r => words.every(w => normalize(`${r.title} ${r.categories.join(' ')}`).includes(w)))
    .sort((a, b) => a.title.localeCompare(b.title, 'fr'));
  $('#picks').innerHTML = (text ? `<button class="btn wide" data-act="picktext">Ajouter « ${esc(text)} » sans recette</button>` : '')
    + found.slice(0, 40).map(r => `<button class="btn wide" data-act="pickrecipe" data-id="${esc(r.id)}">${esc(r.title)}</button>`).join('')
    + (found.length > 40 ? '<p class="meta">Écrivez quelques lettres pour voir les autres recettes.</p>' : '')
    + (!text && !found.length ? '<p class="meta">Votre carnet est vide : écrivez simplement le nom du repas.</p>' : '');
}

/* ---------- Écran : corbeille ---------- */
function showTrash() {
  const list = trashed();
  view.innerHTML = `<header class="bar"><a class="round" href="#/reglages" aria-label="Retour aux réglages">${icon('back')}</a><h1>Corbeille</h1></header>
    ${list.length ? `<p class="meta">Les recettes sont effacées définitivement après ${TRASH_DAYS} jours.</p>
    <ul class="trash">${list.map(r => {
    const left = Math.max(1, Math.ceil(TRASH_DAYS - (Date.now() - r.deletedAt) / 86400000));
    return `<li><div>${esc(r.title)}<small>Encore ${left} jour${left > 1 ? 's' : ''}</small></div>
      <button class="btn small" data-act="restore" data-id="${esc(r.id)}" aria-label="Restaurer ${esc(r.title)}">Restaurer</button></li>`;
  }).join('')}</ul>` : `<div class="empty"><h2>La corbeille est vide</h2><p>Une recette supprimée reste ici ${TRASH_DAYS} jours.</p></div>`}`;
}

/* ---------- Écran : réglages ---------- */
function showSettings() {
  const n = state.recipes.size;
  let last = 0;
  try { last = +localStorage.getItem('lastBackup') || 0; } catch { /* indisponible */ }
  view.innerHTML = `<header class="bar"><h1>Réglages</h1></header>${shared() ? `<section class="panel"><h2>Partage familial</h2>
    <p id="syncStatus"></p>
    <button class="btn wide" data-act="sync">Mettre à jour maintenant</button>
    <button class="btn danger wide" data-act="signout">Déconnecter cet appareil</button></section>
    <section class="panel" id="lockPanel" hidden><h2>Verrouillage</h2>
    <p>${lockId ? `L'application demande ${bioName()} à l'ouverture, et après 5 minutes en arrière-plan.` : `Demander ${bioName()} pour ouvrir l'application sur cet appareil. Le mot de passe familial reste utilisable en secours.`}</p>
    <button class="btn wide" data-act="togglelock">${lockId ? 'Désactiver le verrouillage' : 'Activer le verrouillage'}</button></section>` : ''}
    <section class="panel"><h2>Corbeille</h2>
    <p>Une recette supprimée peut être restaurée pendant ${TRASH_DAYS} jours.</p>
    <a class="btn wide" href="#/corbeille">Ouvrir la corbeille${trashed().length ? ` (${trashed().length})` : ''}</a></section>
    <section class="panel"><h2>Sauvegarde</h2>
    <p>${shared() ? "Les recettes sont partagées en ligne et copiées sur chaque appareil. Un export de temps en temps reste une bonne précaution." : "Vos recettes sont enregistrées uniquement sur cet appareil. Supprimer l'application les efface : gardez une copie dans Fichiers ou iCloud Drive."}</p>
    <p class="meta">${n} recette${n > 1 ? 's' : ''}. ${last ? `Dernier export le ${new Date(last).toLocaleDateString('fr-FR', { dateStyle: 'long' })}.` : 'Aucun export pour le moment.'}</p>
    <button class="btn primary wide" data-act="export" ${n ? '' : 'disabled'}>Exporter mes recettes</button>
    <label class="btn wide">Importer un fichier<input id="import" type="file" accept=".json,application/json"></label>
    <p class="meta">L'import ajoute les recettes du fichier. Si une recette existe déjà, la version la plus récente est gardée.</p></section>`;
  if (shared()) {
    renderSync();
    biometricsAvailable().then(ok => { const p = $('#lockPanel'); if (p) p.hidden = !ok && !lockId; });
  }
  $('#import').addEventListener('change', importFile);
}
async function exportAll() {
  if (!canSave) return toast("Cet appareil est trop ancien pour l'export. Faites-le depuis un appareil plus récent.");
  const recipes = [];
  for (const r of state.recipes.values()) {
    const photos = [];
    for (const p of photosOf(r.id)) photos.push({ id: p.id, at: p.at, photo: await loadPhoto(p) });
    recipes.push({ ...cleanRecipe(r, uid), ...(photos.length && { photos }) });
  }
  const data = JSON.stringify({ app: 'recettes', version: 1, recipes });
  const d = new Date(), two = x => String(x).padStart(2, '0');
  const name = `recettes-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.json`;
  const file = new File([data], name, { type: 'application/json' });
  let shared = false;
  if (isIOS && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); shared = true; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (!shared) {
    download(file);
  }
  try { localStorage.setItem('lastBackup', Date.now()); } catch { /* indisponible */ }
  if (location.hash === '#/reglages') showSettings();
}
async function importFile(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let list;
  try {
    const data = JSON.parse(await file.text());
    list = Array.isArray(data) ? data : data.recipes;
    if (!Array.isArray(list)) throw new Error('format');
  } catch { return toast("Ce fichier n'est pas une sauvegarde de recettes."); }
  const fresh = new Map(), extras = new Map();
  let invalid = 0;
  for (const raw of list) {
    const r = cleanRecipe(raw, uid);
    if (!r) { invalid++; continue; }
    const current = fresh.get(r.id) || state.recipes.get(r.id);
    if (!current || r.updatedAt > current.updatedAt) { fresh.set(r.id, r); extras.set(r.id, Array.isArray(raw.photos) ? raw.photos : []); }
  }
  for (const r of fresh.values()) {
    if (r.photo.length > PHOTO_MAX) r.photo = await encodePhoto(r.photo).catch(() => '');
    r.sync = { dirty: true, base: state.records.get(r.id)?.sync.base || '' };
  }
  // Une seule transaction : tout est importé, ou rien.
  await tx('recipes', 'readwrite', s => { for (const r of fresh.values()) s.put(r); });
  for (const r of fresh.values()) remember(r);
  for (const [id, photos] of extras) {
    for (const p of photos) {
      if (!isPhoto(p?.photo) || p.photo.length > PHOTO_MAX || !/^[\w-]{1,64}$/.test(p.id) || photosOf(id).length >= EXTRA_MAX) continue;
      const there = state.records.get(p.id);
      if (there && !(there.deleted && !there.title)) continue;
      await persist({ id: p.id, photoOf: id, at: Number(p.at) || 0, photo: p.photo, sync: { dirty: true, base: there?.sync.base || '' } });
    }
  }

  syncNow();
  const n = fresh.size;
  toast((n ? `${n} recette${n > 1 ? 's' : ''} importée${n > 1 ? 's' : ''}` : 'Aucune nouvelle recette dans ce fichier')
    + (invalid ? `, ${invalid} illisible${invalid > 1 ? 's' : ''}` : ''));
  if (location.hash === '#/reglages') showSettings();
}

/* ---------- Navigation ---------- */
let currentHash = null;
function route() {
  if (shared() && !sync.signedIn() && !formDirty) {
    document.body.dataset.page = 'connexion';
    currentHash = null;
    releaseAwake();
    showLogin();
    return;
  }
  const hash = location.hash || '#/';
  if (hash === currentHash) return;
  if (formDirty && !confirm('Quitter sans enregistrer vos modifications ?')) {
    history.pushState(null, '', currentHash);
    return;
  }
  formDirty = false;
  if (currentHash === '#/') state.listScroll = scrollY;
  currentHash = hash;
  const [, page, id] = hash.split('/');
  const r = state.recipes.get(id);
  document.body.dataset.page = page || 'liste';
  for (const a of document.querySelectorAll('#tabs a')) {
    const tab = page === 'corbeille' ? 'reglages' : ['menu', 'courses', 'reglages'].includes(page) ? page : 'recettes';
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (page !== 'cuisiner') releaseAwake();
  if (page) scrollTo(0, 0);
  if (page === 'nouvelle') showForm();
  else if (page === 'courses') showShopping();
  else if (page === 'menu') { weekOffset = 0; showMenu(); }
  else if (page === 'corbeille') showTrash();
  else if (page === 'frigo') showFridge();
  else if (page === 'reglages') showSettings();
  else if (page === 'recette' && r) showRecipe(r);
  else if (page === 'modifier' && r) showForm(r);
  else if (page === 'cuisiner' && r?.steps.length) { cookStep = 0; showCook(r, 0); keepAwake(); }
  else if (page) location.replace('#/');
  else showList();
}
const currentRecipe = () => state.recipes.get(location.hash.split('/')[2]);

const actions = {
  filter(el) { state.filter = el.dataset.v; renderResults(); },
  quick() { state.quick = !state.quick; renderResults(); },
  async sample() { const r = cleanRecipe(SAMPLE, uid); r.updatedAt = Date.now(); await saveRecipe(r); location.hash = '#/recette/' + r.id; },
  async fav() { const r = currentRecipe(); r.favorite = !r.favorite; await persist(r); showRecipe(r); }, // propre à l'appareil : pas d'envoi
  share() {
    const r = currentRecipe();
    return openShare({ title: 'Partager la recette', text: recipeText(r), make: () => makePdf(r),
      note: `Vos amis n'ont pas besoin de l'application. Les notes et la source sont incluses${photosOf(r.id).length ? ', mais pas les autres photos' : ''}.` });
  },
  sharemenu() {
    const days = weekDays(), week = weekLabel(days);
    const names = (d, slot) => menu.items.filter(i => i.day === dayKey(d) && i.slot === slot).map(i => state.recipes.get(i.recipe)?.title || i.text);
    const list = days.map(d => ({ name: dayName(d), midi: names(d, 'midi'), soir: names(d, 'soir'), autre: names(d, '') }));
    const text = [`Menu de la semaine, ${week}`, ...list.filter(d => d.midi.length + d.soir.length + d.autre.length).map(d =>
      [d.name, d.autre.join(', '), d.midi.length && 'Midi : ' + d.midi.join(', '), d.soir.length && 'Soir : ' + d.soir.join(', ')].filter(Boolean).join('\n'))].join('\n\n');
    return openShare({ title: 'Envoyer le menu', text, note: 'Le PDF tient sur une page, pour le frigo par exemple.',
      make: async () => new File([menuPdf({ title: 'Menu de la semaine', week, days: list })], pdfFileName(`Menu ${week}`), { type: 'application/pdf' }) });
  },
  temp(el) { state.temp = state.temp === el.dataset.v ? '' : el.dataset.v; renderResults(); },
  async zoom(el) {
    const photo = el.dataset.id ? await loadPhoto({ id: el.dataset.id }) : currentRecipe()?.photo;
    if (!photo) return;
    openSheet(`<h2 id="sheetTitle" class="sr">Photo</h2><button class="round" data-act="closesheet" aria-label="Fermer">${icon('close')}</button>
      <div class="scroller"><button data-act="bigger" aria-label="Agrandir ou réduire">${photoHtml({ photo })}</button></div>`).classList.add('viewer');
  },
  bigger(el) {
    const box = el.parentElement;
    box.classList.toggle('big');
    box.scrollTo((box.scrollWidth - box.clientWidth) / 2, (box.scrollHeight - box.clientHeight) / 2);
  },
  async duplicate() {
    const r = currentRecipe(), extra = [];
    for (const p of photosOf(r.id)) extra.push({ photo: await loadPhoto(p) });
    draft = { ...r, title: `${r.title} (variante)`.slice(0, 200), extra: extra.filter(p => p.photo) };
    location.hash = '#/nouvelle';
  },
  async have(el) {
    if (have.has(el.dataset.v)) have.delete(el.dataset.v); else have.add(el.dataset.v);
    renderFridge();
    await kv.set('have', [...have]);
  },
  async havenone() { have.clear(); renderFridge(); await kv.set('have', []); },
  delextra(el) { formExtra.splice(+el.dataset.n, 1); formDirty = true; renderPreview(); },
  closesheet: closeSheet,
  async sharepdf() {
    const file = shareFile;
    if (sendsFiles && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return closeSheet(); } catch (e) { if (e.name === 'AbortError') return; }
    }
    download(file);
    closeSheet();
  },
  async sharetext() {
    const text = shareText;
    closeSheet();
    if (navigator.share) {
      try { return await navigator.share({ text }); } catch (e) { if (e.name === 'AbortError') return; }
    }
    if (!canSave) { location.href = `mailto:?subject=${encodeURIComponent(text.split('\n')[0])}&body=${encodeURIComponent(text)}`; return; }
    try { await navigator.clipboard.writeText(text); toast('Texte copié'); } catch { toast("Le partage n'est pas disponible ici."); }
  },
  less() { const r = currentRecipe(); state.servings[r.id] = Math.max(1, servingsOf(r) - 1); refreshRecipe(r, 'less'); },
  more() { const r = currentRecipe(); state.servings[r.id] = Math.min(999, servingsOf(r) + 1); refreshRecipe(r, 'more'); },
  async shop() {
    const lines = scaledLines(currentRecipe()).filter(l => !l.heading).map(l => l.qty + l.rest);
    await saveShopping(mergeShopping(shopItems(), lines, uid));
    toast(lists.mode === 'shared' ? 'Ingrédients ajoutés à la liste familiale' : 'Ingrédients ajoutés à la liste de courses');
  },
  cancel() { const r = currentRecipe(); location.hash = r ? '#/recette/' + r.id : '#/'; },
  tag(el) {
    const t = el.dataset.v;
    if (!formTags.delete(t)) formTags.add(t);
    el.setAttribute('aria-pressed', formTags.has(t));
    formDirty = true;
  },
  addtag() {
    const box = $('#newTag'), text = box.value.replace(/\s+/g, ' ').trim();
    if (!text) return box.focus();
    const same = Array.from($('#tags').children).map(b => b.dataset.v).find(t => normalize(t) === normalize(text));
    formTags.add(same || text[0].toUpperCase() + text.slice(1));
    box.value = '';
    formDirty = true;
    renderTags();
  },
  portion(el) {
    const box = $('#servings');
    box.value = Math.min(999, Math.max(1, (Math.round(+box.value) || 0) + +el.dataset.n));
    formDirty = true;
  },
  addline(el) {
    const list = $('#' + el.dataset.list), last = list.lastElementChild;
    if (last.firstChild.value.trim()) insertLines(list, last, ['']); else last.firstChild.focus();
  },
  upline(el) {
    const li = el.parentNode, list = li.parentNode;
    list.insertBefore(li, li.previousElementSibling);
    labelLines(list);
    (el.disabled ? li.firstChild : el).focus();
    formDirty = true;
  },
  delline(el) {
    const li = el.parentNode, list = li.parentNode, near = li.nextElementSibling || li.previousElementSibling;
    if (near) list.removeChild(li); else { li.firstChild.value = ''; fitLine(li.firstChild); }
    labelLines(list);
    if (near) near.lastChild.focus(); // pas le champ : le clavier s'ouvrirait
    formDirty = true;
  },
  nophoto() { formPhoto = ''; formDirty = true; renderPreview(); },
  async delete() {
    const r = formRecipe;
    if (!confirm(`Mettre « ${r.title} » à la corbeille${shared() ? ' pour toute la famille' : ''} ? Vous pourrez la restaurer pendant ${TRASH_DAYS} jours, depuis les réglages.`)) return;
    await persist({ ...r, deleted: true, deletedAt: Date.now(), sync: { dirty: true, base: r.sync.base } });
    syncNow();
    formDirty = false;
    toast('Recette mise à la corbeille');
    location.replace('#/');
  },
  cooksize() {
    cookSize = (cookSize + 1) % 3;
    try { localStorage.setItem('cookSize', cookSize); } catch { /* indisponible */ }
    showCook(cooking, cookStep);
    $('[data-act=cooksize]').focus({ preventScroll: true });
  },
  step(el) { cookStep = +el.dataset.n; showCook(cooking, cookStep); scrollTo(0, 0); },
  usual() {
    openSheet(`<h2 id="sheetTitle">Courses habituelles</h2>
      <p class="meta">Ce que vous rachetez souvent, un article par ligne. Cette liste est propre à cet appareil.</p>
      <textarea id="usualText" rows="9" aria-label="Articles habituels" placeholder="Lait&#10;Pain&#10;6 œufs">${esc(usual.join('\n'))}</textarea>
      <button class="btn primary wide" data-act="saveusual">Enregistrer</button>
      <button class="btn wide" data-act="closesheet">Annuler</button>`);
  },
  async saveusual() {
    const list = splitLines($('#usualText').value).map(l => l.slice(0, 200));
    await kv.set('usual', list);
    usual = list;
    closeSheet();
    refreshShopping();
    toast('Courses habituelles enregistrées');
  },
  async addusual() {
    const lines = missingUsual(shopItems(), usual), s = lines.length > 1 ? 's' : '';
    if (!lines.length) return toast('Vos articles habituels sont déjà dans la liste.');
    await saveShopping(mergeShopping(shopItems(), lines, uid));
    refreshShopping();
    toast(`${lines.length} article${s} habituel${s} ajouté${s}`);
  },
  async cleardone() { await saveShopping(shopItems().filter(i => !i.done)); showShopping(); },
  async clearall() { if (confirm(lists.mode === 'shared' ? 'Vider la liste de courses de toute la famille ?' : 'Vider toute la liste de courses ?')) { await saveShopping([]); showShopping(); } },
  async restore(el) {
    const old = state.records.get(el.dataset.id);
    if (old?.deleted && old.title) {
      const r = cleanRecipe({ ...old, updatedAt: Date.now() }, uid);
      await saveRecipe(r, old.sync.base);
      toast(`« ${r.title} » est de retour dans le carnet`);
    }
    showTrash();
  },
  week(el) { weekOffset += +el.dataset.n; showMenu(); scrollTo(0, 0); },
  pick(el) {
    pickDay = el.dataset.day;
    pickSlot = el.dataset.slot;
    openSheet(`<h2 id="sheetTitle">${whenName(pickDay, pickSlot)}</h2>
      ${state.recipes.size ? '<button class="btn primary wide" data-act="idea">Me proposer une idée</button>' : ''}
      <input id="pickText" placeholder="Chercher une recette, ou écrire un repas" aria-label="Recette ou repas" autocomplete="off" maxlength="200">
      <div class="picks" id="picks"></div><button class="btn wide" data-act="closesheet">Annuler</button>`);
    $('#pickText').addEventListener('input', renderPicks);
    renderPicks();
  },
  idea() { ideas = shuffle(mealIdeas([...state.recipes.values()], menu.items, pickDay)); ideaAt = 0; showIdea(); },
  nextidea() { ideaAt++; showIdea(); },
  async picktext() { const text = $('#pickText').value.trim(); closeSheet(); await addMeal(pickDay, pickSlot, text); refreshMenu(); },
  async pickrecipe(el) {
    const r = state.recipes.get(el.dataset.id);
    closeSheet();
    if (r) await addMeal(pickDay, pickSlot, r.title, r, servingsOf(r));
    refreshMenu();
  },
  async unplan(el) { await saveMenu(menu.items.filter(i => i.id !== el.dataset.id)); refreshMenu(); },
  plan() {
    const r = currentRecipe(), n = servingsOf(r);
    openSheet(`<h2 id="sheetTitle">Ajouter au menu</h2><p class="meta">${esc(r.title)}, ${n} portion${n > 1 ? 's' : ''}</p>
      <div class="picks">${Array.from({ length: 14 }, (_, i) => addDays(new Date(), i)).map((d, i) => `<div class="planline"><span>${i ? dayName(d) : "Aujourd'hui"}</span>${Object.entries(SLOTS).map(([slot, label]) =>
    `<button class="btn small" data-act="planday" data-day="${dayKey(d)}" data-slot="${slot}" aria-label="${whenName(dayKey(d), slot)}">${label}</button>`).join('')}</div>`).join('')}</div>
      <button class="btn wide" data-act="closesheet">Annuler</button>`);
  },
  async planday(el) {
    const r = currentRecipe();
    closeSheet();
    if (!r) return;
    await addMeal(el.dataset.day, el.dataset.slot, r.title, r, servingsOf(r));
    toast(`Ajoutée au menu : ${whenName(el.dataset.day, el.dataset.slot).toLowerCase()}`);
  },
  async buy() {
    const meals = mealsToBuy(), ids = new Set(meals.map(i => i.id));
    if (!meals.length) return;
    const lines = meals.flatMap(i => scaledLines(state.recipes.get(i.recipe), i.servings)).filter(l => !l.heading).map(l => l.qty + l.rest);
    await saveShopping(mergeShopping(shopItems(), lines, uid));
    await saveMenu(menu.items.map(i => (ids.has(i.id) ? { ...i, done: true } : i)));
    refreshMenu();
    toast(lists.mode === 'shared' ? 'Ingrédients ajoutés à la liste familiale' : 'Ingrédients ajoutés à votre liste de courses');
  },
  paste() {
    openSheet(`<h2 id="sheetTitle">Importer une recette</h2>
      <p class="meta">Collez le lien d'une recette (Marmiton, 750g, CuisineAZ…) ou son texte complet. Vous pourrez tout corriger avant d'enregistrer.</p>
      <textarea id="pasteText" rows="6" aria-label="Lien ou texte de la recette" placeholder="https://www.marmiton.org/recettes/…"></textarea>
      <p class="error" role="alert"></p>
      <button class="btn primary wide" data-act="fill">Remplir la recette</button>
      <button class="btn wide" data-act="closesheet">Annuler</button>
      <p class="meta">Un lien est transmis au service r.jina.ai, qui lit la page pour l'application.</p>`);
    $('#pasteText').focus();
  },
  async fill(el) {
    const box = $('#pasteText'), form = $('#form'), f = form.elements, link = linkIn(box.value);
    if (link) {
      const error = $('#sheet .error');
      error.textContent = '';
      el.disabled = true;
      el.textContent = 'Lecture de la page…';
      try {
        const p = await readLink(link);
        if ($('#pasteText') !== box || $('#form') !== form) return; // annulé entre-temps
        if (formFilled(f) && !confirm('Remplacer ce qui est déjà écrit ?')) return;
        closeSheet();
        fillForm(f, p);
        importPhoto(form, p.image);
        toast(!p.steps.length ? "Le site ne donne pas les étapes : ajoutez-les avant d'enregistrer."
          : p.categories.length ? "Vérifiez la recette, puis enregistrez-la." : 'Vérifiez la recette, puis choisissez ses étiquettes.');
      } catch (e) {
        error.textContent = e.message;
      } finally {
        el.disabled = false;
        el.textContent = 'Remplir la recette';
      }
      return;
    }
    const p = parseRecipeText(box.value);
    if (!p.title && !p.ingredients.length && !p.steps.length) return toast("Collez d'abord un lien ou le texte d'une recette.");
    if (formFilled(f) && !confirm('Remplacer ce qui est déjà écrit ?')) return;
    closeSheet();
    fillForm(f, p);
    toast(p.ingredients.length && p.steps.length ? 'Vérifiez la recette, puis choisissez ses étiquettes.' : 'Le texte a été mal reconnu. Vérifiez bien les ingrédients et les étapes.');
  },
  export: exportAll,
  sync: syncNow,
  async listmode(el) {
    lists.mode = el.dataset.v;
    await kv.set('listMode', lists.mode);
    updateBadge();
    refreshShopping();
    syncNow();
  },
  async unlock() {
    try {
      if (await checkBiometrics(lockId)) return setLocked(false);
    } catch (e) { console.warn(e); }
    const error = $('#lock .error');
    if (error) error.textContent = "La vérification n'a pas abouti. Réessayez, ou utilisez le mot de passe familial.";
  },
  async togglelock() {
    if (lockId) lockId = null;
    else {
      try { lockId = await createBiometricKey(); } catch (e) {
        console.warn(e);
        return toast("Le verrouillage n'a pas été activé.");
      }
    }
    await kv.set('lock', lockId);
    if (location.hash === '#/reglages') showSettings();
  },
  async signout() {
    const n = sync.pending();
    if (!confirm(`${n ? `Attention : ${n} changement${n > 1 ? 's' : ''} pas encore envoyé${n > 1 ? 's' : ''} ${n > 1 ? 'seront perdus' : 'sera perdu'}. ` : ''}Retirer les recettes de cet appareil ? Elles restent disponibles pour la famille.`)) return;
    await sync.signOut();
    await tx('recipes', 'readwrite', s => s.clear());
    await kv.delete(IDBKeyRange.bound('photo:', 'photo:\uffff'));

    state.records.clear();
    state.recipes.clear();
    lists.mode = 'own';
    lists.shared = { items: [], baseItems: [], base: '' };
    Object.assign(menu, { items: [], baseItems: [], base: '' });
    await kv.set('menu', menu);
    lockId = null;
    await kv.set('listMode', 'own');
    await kv.set('sharedList', lists.shared);
    await kv.set('lock', null);
    updateBadge();
    location.hash = '#/';
    route();
  },
};
function refreshRecipe(r, act) {
  const y = scrollY;
  showRecipe(r);
  scrollTo(0, y);
  $(`[data-act="${act}"]`)?.focus({ preventScroll: true });
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el) actions[el.dataset.act](el);
});
view.addEventListener('change', async e => {
  if (!e.target.matches('.shop input')) return;
  await saveShopping(shopItems().map(i => (i.id === e.target.dataset.id ? { ...i, done: e.target.checked } : i)));
  showShopping();
});
$('#sheet').addEventListener('click', e => { if (e.target === e.currentTarget) closeSheet(); }); // toucher à côté
addEventListener('hashchange', () => { closeSheet(); route(); });

addEventListener('beforeunload', e => { if (formDirty) e.preventDefault(); });
addEventListener('unhandledrejection', e => {
  console.error(e.reason);
  toast(e.reason?.name === 'QuotaExceededError' ? "Il n'y a plus assez de place sur l'appareil." : "L'opération a échoué. Réessayez.");
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (lockId && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER) setLocked(true);
  keepAwake();
  syncNow();
});
addEventListener('online', syncNow);
setInterval(() => { if (!document.hidden) syncNow(); }, 60000);

const SAMPLE = {
  title: 'Crêpes', categories: ['Dessert'], temp: 'chaud', servings: 4, prep: 10, cook: 20,
  ingredients: ['250 g de farine', '4 œufs', '1/2 l de lait', '50 g de beurre fondu', '1 pincée de sel'],
  steps: ['Mettre la farine et le sel dans un saladier, creuser un puits et y casser les œufs.',
    'Mélanger en versant le lait petit à petit, puis ajouter le beurre fondu.',
    'Laisser reposer la pâte 30 min.',
    'Cuire chaque crêpe environ 1 min par face dans une poêle chaude légèrement beurrée.'],
  notes: 'Si la pâte est trop épaisse, ajoutez un peu de lait.',
};

// Les versions précédentes ignoraient « chaud ou froid », « midi ou soir », les photos supplémentaires (1), puis les étiquettes multiples (2) :
// à la première ouverture de celle-ci, tout ce qui vient du serveur est relu une fois.
async function upgrade(recipes, meals) {
  const format = await kv.get('format');
  if (format === 3) return;
  for (const r of recipes) if (r.sync && !r.sync.dirty) r.sync.stale = true;
  if (recipes.length) await tx('recipes', 'readwrite', s => { for (const r of recipes) s.put(r); });
  if (format !== 2 && meals?.base) { meals.base = 'ancienne'; await kv.set('menu', meals); }
  await kv.set('cursor', null);
  await kv.set('format', 3);
}

(async function start() {
  try {
    const [recipes, own, common, mode, lock, meals] = await (window.spare?.hurry || (p => p))(Promise.all([
      tx('recipes', 'readonly', s => s.getAll()), kv.get('shopping'), kv.get('sharedList'), kv.get('listMode'), kv.get('lock'), kv.get('menu'), sync.load()]));
    await upgrade(recipes, meals);
    for (const key of await kv.get('have') || []) have.add(key);
    usual = await kv.get('usual') || [];
    for (const r of recipes) {
      r.sync ||= { dirty: true, base: '' };
      if (r.title) r.categories ||= [r.category || 'Autre']; // enregistrée avant la version 8
      remember(r);
    }
    lists.own = own || [];
    lists.shared = common || lists.shared;
    Object.assign(menu, meals);
    lists.mode = shared() && mode === 'shared' ? 'shared' : 'own';
    lockId = (shared() && lock) || null;
    window.spare?.done();
  } catch (e) {
    console.error(e);
    if (window.spare?.start()) return start();
    view.innerHTML = '<div class="empty"><h2>Recettes inaccessibles</h2><p>Le stockage de cet appareil ne répond pas. Fermez puis rouvrez l\'application, et évitez la navigation privée.</p><p class="meta"></p></div>';
    $('.empty .meta').textContent = `Détail : ${e?.name || ''} ${e?.message || e}`;
    return;
  }
  try { localStorage.removeItem('timers'); } catch { /* indisponible */ } // reste d'une ancienne version
  if (lockId) setLocked(true);
  updateBadge();
  emptyTrash().catch(console.error);
  syncNow();
  route();
  warnMemory();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
})();
