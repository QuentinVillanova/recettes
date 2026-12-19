'use strict';

const CATEGORIES = ['Apéritif', 'Entrée', 'Plat', 'Accompagnement', 'Dessert', 'Petit-déjeuner', 'Boisson', 'Sauce', 'Autre'];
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
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

// records : tout ce qui est synchronisé, suppressions comprises. recipes : les recettes visibles.
const state = { records: new Map(), recipes: new Map(), query: '', filter: '', servings: {}, listScroll: 0 };

const kv = {
  get: key => tx('kv', 'readonly', s => s.get(key)),
  set: (key, value) => tx('kv', 'readwrite', s => s.put(value, key)),
};
function remember(r) {
  state.records.set(r.id, r);
  if (r.deleted) state.recipes.delete(r.id); else state.recipes.set(r.id, r);
}
async function persist(r) {
  const before = state.records.get(r.id);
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

/* ---------- Partage familial ---------- */
const shared = () => !!(CONFIG.apiKey && CONFIG.projectId);
const sync = createSync({
  config: CONFIG, http: (...args) => fetch(...args), records: state.records, save: persist, kv, makeId: uid,
  onChange: refreshAfterSync,
  onConflict: title => toast(`« ${title} » a aussi été modifiée ailleurs. Les deux versions sont gardées.`),
  list: {
    active: () => lists.mode === 'shared',
    get: () => lists.shared,
    async save(l, changed) {
      await kv.set('sharedList', l);
      if (!changed) return;
      updateBadge();
      if (location.hash === '#/courses') refreshShopping();
    },
  },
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
  el.textContent = SYNC_TEXT[syncState] + (n && syncState !== 'sync' ? ` ${n} recette${n > 1 ? 's' : ''} à envoyer.` : '');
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
  if (page === 'liste') {
    if ($('#chips') && state.recipes.size) renderResults();
    else { state.listScroll = scrollY; showList(); }
  } else if (page === 'recette' && ids.has(location.hash.split('/')[2])) {
    const r = currentRecipe();
    if (r) { const y = scrollY; showRecipe(r); scrollTo(0, y); } else {
      toast("Cette recette vient d'être supprimée par un autre appareil.");
      location.replace('#/');
    }
  } // formulaire et mode cuisine : on ne dérange pas la personne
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
    }
  });
}
const PASSWORD_ERRORS = {
  password: "Ce mot de passe n'est pas le bon.", attempts: 'Trop d\'essais. Attendez quelques minutes.',
  offline: 'Pas de connexion. Réessayez une fois en ligne.',
};
async function tryPassword(password, errorEl, button) {
  button.disabled = true;
  errorEl.textContent = '';
  try { await sync.signIn(password); return true; } catch (e) {
    console.warn(e);
    errorEl.textContent = PASSWORD_ERRORS[e.kind] || 'La base familiale ne répond pas. Vérifiez les réglages de config.js.';
    return false;
  } finally { button.disabled = false; }
}

/* ---------- Verrou Face ID ---------- */
const LOCK_AFTER = 5 * 60000;
let lockId = null, hiddenAt = 0;
function setLocked(on) {
  const el = $('#lock');
  if (on === !el.hidden) return;
  el.hidden = !on;
  for (const part of [view, $('#tabs'), $('#timers')]) part.inert = on;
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
  minus: '<path d="M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  heart: '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 7.5 2.8C19.500 15.400 12 20 12 20Z"/>',
  share: '<path d="M12 15V4m0 0L8 8m4-4 4 4M6 12v8h12v-8"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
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
    ${state.recipes.size ? `
      <label class="search">${icon('search')}<input id="q" type="search" placeholder="Titre ou ingrédient" aria-label="Rechercher" value="${esc(state.query)}" autocomplete="off"></label>
      <div class="chips" id="chips"></div>` : ''}
    <div id="results"></div>`;
  $('#q')?.addEventListener('input', e => { state.query = e.target.value; renderResults(); });
  renderResults();
  if (shared()) renderSync();
  scrollTo(0, state.listScroll);
}
function renderResults() {
  const all = [...state.recipes.values()].sort((a, b) => a.title.localeCompare(b.title, 'fr'));
  const out = $('#results');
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
  const used = [...new Set([...CATEGORIES, ...all.map(r => r.category)])].filter(c => all.some(r => r.category === c));
  if (state.filter && state.filter !== '*fav' && !used.includes(state.filter)) state.filter = '';
  const chip = (value, label) => `<button data-act="filter" data-v="${esc(value)}" aria-pressed="${state.filter === value}">${esc(label)}</button>`;
  $('#chips').innerHTML = chip('', 'Toutes') + chip('*fav', 'Favoris') + used.map(c => chip(c, c)).join('');

  const words = normalize(state.query).split(/\s+/).filter(Boolean);
  const shown = all.filter(r => {
    if (state.filter === '*fav' ? !r.favorite : state.filter && r.category !== state.filter) return false;
    const hay = normalize([r.title, r.category, ...r.ingredients].join(' '));
    return words.every(w => hay.includes(w));
  });
  out.innerHTML = shown.length ? `<ul class="grid">${shown.map(r => `
    <li><a class="card" href="#/recette/${esc(r.id)}">
      <span class="thumb">${photoHtml(r)}${r.favorite ? `<i class="fav" title="Favori">${icon('heart')}</i>` : ''}</span>
      <strong>${esc(r.title)}</strong>
      <small>${esc([r.category, r.prep + r.cook ? formatMinutes(r.prep + r.cook) : ''].filter(Boolean).join(', '))}</small></a></li>`).join('')}</ul>`
    : '<div class="empty"><p>Aucune recette ne correspond. Essayez un autre mot ou une autre catégorie.</p></div>';
}

/* ---------- Écran : recette ---------- */
const servingsOf = r => state.servings[r.id] || r.servings;
const scaledLines = r => r.ingredients.map(l => {
  if (isHeading(l)) return { heading: l };
  return scaleIngredient(l, servingsOf(r) / r.servings);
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
    <article class="recipe">
      ${r.photo ? `<div class="hero">${photoHtml(r)}</div>` : ''}
      <h1>${esc(r.title)}</h1>
      <p class="meta">${esc([r.category, ...times(r)].join(', '))}</p>
      ${r.steps.length ? `<a class="btn primary wide" href="#/cuisiner/${esc(r.id)}">Commencer à cuisiner</a>` : ''}
      ${r.ingredients.length ? `<section><div class="row"><h2>Ingrédients</h2>
        <div class="stepper"><button data-act="less" aria-label="Moins de portions" ${n <= 1 ? 'disabled' : ''}>${icon('minus')}</button>
          <span aria-live="polite"><b>${n}</b> ${n > 1 ? 'portions' : 'portion'}</span>
          <button data-act="more" aria-label="Plus de portions">${icon('plus')}</button></div></div>
        ${ingredientsHtml(r)}
        <button class="btn wide" data-act="shop">Ajouter à la liste de courses</button></section>` : ''}
      ${r.steps.length ? `<section><h2>Étapes</h2><ol class="steps">${r.steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol></section>` : ''}
      ${r.notes ? `<section><h2>Notes</h2><p class="notes">${esc(r.notes)}</p></section>` : ''}
      ${r.source ? `<p class="meta">Source : ${url ? `<a href="${esc(r.source)}" target="_blank" rel="noopener noreferrer">${esc(r.source)}</a>` : esc(r.source)}</p>` : ''}
    </article>`;
}
function recipeText(r) {
  const n = servingsOf(r);
  return [r.title, [`${n} portion${n > 1 ? 's' : ''}`, ...times(r)].join(', '),
    r.ingredients.length && 'Ingrédients\n' + scaledLines(r).map(l => l.heading || `- ${l.qty}${l.rest}`).join('\n'),
    r.steps.length && 'Étapes\n' + r.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    r.notes && 'Notes\n' + r.notes, r.source && 'Source : ' + r.source].filter(Boolean).join('\n\n');
}

/* ---------- Écran : formulaire ---------- */
let formDirty = false, formPhoto = '', photoBusy = false, formRecipe = null;
function showForm(r) {
  formRecipe = r || null;
  formDirty = false; photoBusy = false;
  formPhoto = r?.photo || '';
  const v = r || { title: '', category: 'Plat', servings: 4, prep: 0, cook: 0, ingredients: [], steps: [], notes: '', source: '' };
  const cats = CATEGORIES.includes(v.category) ? CATEGORIES : [...CATEGORIES, v.category];
  view.innerHTML = `<form id="form" autocomplete="off">
    <header class="bar"><button type="button" class="btn small" data-act="cancel">Annuler</button>
      <h1 class="mid">${r ? 'Modifier' : 'Nouvelle recette'}</h1><button class="btn small primary">Enregistrer</button></header>
    <div class="fields">
      <div class="photo"><div id="preview"></div>
        <label class="btn">Choisir une photo<input id="photo" type="file" accept="image/*"></label>
        <button type="button" class="btn" data-act="nophoto" id="nophoto">Retirer</button></div>
      <label>Titre<input name="title" required maxlength="200" value="${esc(v.title)}"></label>
      <label>Catégorie<select name="category">${cats.map(c => `<option${c === v.category ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
      <div class="three">
        <label>Portions<input name="servings" type="number" inputmode="numeric" min="1" max="999" required value="${v.servings}"></label>
        <label>Prép. (min)<input name="prep" type="number" inputmode="numeric" min="0" max="9999" value="${v.prep || ''}"></label>
        <label>Cuisson (min)<input name="cook" type="number" inputmode="numeric" min="0" max="9999" value="${v.cook || ''}"></label></div>
      <label>Ingrédients<small>Un par ligne, quantité en premier. Une ligne finie par « : » devient un sous-titre.</small>
        <textarea name="ingredients" rows="7" placeholder="250 g de farine&#10;4 œufs&#10;1/2 l de lait">${esc(v.ingredients.join('\n'))}</textarea></label>
      <label>Étapes<small>Une par ligne. Les durées comme « 20 min » deviennent des minuteurs.</small>
        <textarea name="steps" rows="8" placeholder="Mélanger la farine et les œufs.&#10;Laisser reposer 30 min.">${esc(v.steps.join('\n'))}</textarea></label>
      <label>Notes<textarea name="notes" rows="3">${esc(v.notes)}</textarea></label>
      <label>Source<input name="source" placeholder="Lien, livre, personne" value="${esc(v.source)}"></label>
      ${r ? '<button type="button" class="btn danger wide" data-act="delete">Supprimer la recette</button>' : ''}
    </div></form>`;
  const form = $('#form');
  form.addEventListener('input', () => { formDirty = true; });
  form.addEventListener('submit', e => { e.preventDefault(); submitForm(form, r); });
  $('#photo').addEventListener('change', pickPhoto);
  renderPreview();
}
function renderPreview() {
  $('#preview').innerHTML = photoHtml({ photo: formPhoto });
  $('#nophoto').hidden = !formPhoto;
}
// Réduit une image pour qu'elle tienne dans un document Firestore (1 Mio au plus, texte compris).
const PHOTO_MAX = 700000;
async function encodePhoto(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  for (let side = 1200, quality = 0.82; ; side *= 0.8, quality = 0.75) {
    const k = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * k));
    c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    const data = c.toDataURL('image/jpeg', quality);
    if (data.length <= PHOTO_MAX) return data;
  }
}
async function pickPhoto(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const form = $('#form');
  const url = URL.createObjectURL(file);
  photoBusy = true;
  try {
    const photo = await encodePhoto(url);
    if ($('#form') !== form) return; // l'utilisateur a quitté le formulaire entre-temps
    formPhoto = photo;
    formDirty = true;
    renderPreview();
  } catch {
    toast("Cette image n'a pas pu être lue. Essayez-en une autre.");
  } finally {
    if ($('#form') === form) photoBusy = false;
    URL.revokeObjectURL(url);
  }
}
async function submitForm(form, old) {
  if (photoBusy) return toast('La photo est encore en préparation.');
  const f = Object.fromEntries(new FormData(form));
  const r = cleanRecipe({
    id: old?.id || uid(), title: f.title, category: f.category, servings: f.servings, prep: f.prep, cook: f.cook,
    ingredients: splitLines(f.ingredients), steps: splitLines(f.steps, true),
    notes: f.notes.trim(), source: f.source.trim(), photo: formPhoto, favorite: !!old?.favorite, updatedAt: Date.now(),
  }, uid);
  if (!r) return toast('Donnez un titre à la recette.');
  await saveRecipe(r, old?.sync.base);
  delete state.servings[r.id];
  formDirty = false;
  toast('Recette enregistrée');
  location.replace('#/recette/' + r.id);
}

/* ---------- Écran : mode cuisine ---------- */
let cooking = null;
function showCook(r, step) {
  cooking = r;
  const last = r.steps.length - 1;
  step = Math.min(Math.max(0, step), last);
  const text = r.steps[step];
  const open = $('#cookIng')?.open;
  view.innerHTML = `<div class="cook">
    <header class="bar"><a class="round" href="#/recette/${esc(r.id)}" aria-label="Quitter le mode cuisine">${icon('close')}</a>
      <p class="mid">${esc(r.title)}</p><span class="count">${step + 1}/${last + 1}</span></header>
    <progress max="${last + 1}" value="${step + 1}" aria-label="Avancement"></progress>
    <p class="now">${esc(text)}</p>
    <div class="timerbtns">${findDurations(text).map(s => `<button class="btn" data-act="timer" data-s="${s}">Minuteur ${formatDuration(s)}</button>`).join('')}
      <form id="custom"><input type="number" inputmode="numeric" min="1" max="1440" required placeholder="min" aria-label="Durée en minutes"><button class="btn">Lancer</button></form></div>
    ${r.ingredients.length ? `<details id="cookIng"${open ? ' open' : ''}><summary>Ingrédients pour ${servingsOf(r)}</summary>${ingredientsHtml(r)}</details>` : ''}
    <footer><button class="btn" data-act="step" data-n="${step - 1}" ${step ? '' : 'disabled'}>Précédente</button>
      ${step < last ? `<button class="btn primary" data-act="step" data-n="${step + 1}">Étape suivante</button>`
    : `<a class="btn primary" href="#/recette/${esc(r.id)}">Terminer</a>`}</footer></div>`;
  $('#custom').addEventListener('submit', e => {
    e.preventDefault();
    const input = $('input', e.target);
    startTimer(Math.round(input.value * 60), `${r.title}, étape ${step + 1}`);
    input.value = '';
    input.blur();
  });
}
let cookStep = 0, wakeLock = null;
async function keepAwake() {
  if (!location.hash.startsWith('#/cuisiner/') || document.hidden || (wakeLock && !wakeLock.released)) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    if (!location.hash.startsWith('#/cuisiner/')) releaseAwake();
  } catch { /* non pris en charge ou économie d'énergie */ }
}
function releaseAwake() { wakeLock?.release().catch(() => {}); wakeLock = null; }

/* ---------- Minuteurs ---------- */
let timers = [], tick = null, audio = null;
const storeTimers = () => { try { localStorage.setItem('timers', JSON.stringify(timers)); } catch { /* plein */ } };
function unlockAudio() {
  // iOS n'autorise le son qu'après un toucher.
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  audio ||= new Ctx();
  if (audio.state !== 'running') audio.resume().catch(() => {});
}
function beep() {
  if (audio?.state !== 'running') return;
  for (const [at, hz] of [[0, 880], [0.2, 1175], [0.4, 880]]) {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + at;
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.35, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    o.connect(g).connect(audio.destination);
    o.start(t);
    o.stop(t + 0.2);
  }
}
function startTimer(seconds, label) {
  unlockAudio();
  timers.push({ id: uid(), end: Date.now() + seconds * 1000, label });
  runTimers();
}
function runTimers() {
  storeTimers();
  renderTimers();
  if (timers.length && !tick) tick = setInterval(renderTimers, 1000);
}
function renderTimers() {
  const box = $('#timers');
  if (!timers.length) { clearInterval(tick); tick = null; box.replaceChildren(); return; }
  if (box.children.length !== timers.length || timers.some((t, i) => box.children[i].dataset.id !== t.id)) {
    box.innerHTML = timers.map(t => `<div class="timer" data-id="${esc(t.id)}"><b></b><span>${esc(t.label)}</span>
      <button data-act="stoptimer" data-id="${esc(t.id)}"></button></div>`).join('');
  }
  let ringing = false;
  timers.forEach((t, i) => {
    const left = Math.max(0, Math.ceil((t.end - Date.now()) / 1000)), el = box.children[i];
    el.classList.toggle('done', !left);
    $('b', el).textContent = left ? formatClock(left) : 'Terminé';
    $('button', el).textContent = left ? 'Annuler' : 'OK';
    ringing ||= !left;
  });
  if (ringing) { beep(); navigator.vibrate?.(300); }
}

/* ---------- Écran : courses ---------- */
function showShopping() {
  const items = shopItems(), done = items.filter(i => i.done).length;
  view.innerHTML = `<header class="bar"><h1>Courses</h1></header>
    ${shared() ? `<div class="segment" role="group" aria-label="Liste affichée">
      <button data-act="listmode" data-v="own" aria-pressed="${lists.mode === 'own'}">Ma liste</button>
      <button data-act="listmode" data-v="shared" aria-pressed="${lists.mode === 'shared'}">Liste familiale</button></div>
      <p class="meta listnote">${lists.mode === 'shared' ? 'Visible et modifiable par toute la famille.' : 'Visible uniquement sur cet appareil.'}</p>` : ''}
    <form id="add" class="addline"><input name="t" placeholder="Ajouter un article" aria-label="Article à ajouter" autocomplete="off" maxlength="200" required><button class="btn primary">Ajouter</button></form>
    ${items.length ? `<ul class="shop">${[...items.filter(i => !i.done), ...items.filter(i => i.done)].map(i => `
      <li><label><input type="checkbox" data-id="${esc(i.id)}"${i.done ? ' checked' : ''}><span>${esc(i.text)}</span></label></li>`).join('')}</ul>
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
    <section class="panel"><h2>Sauvegarde</h2>
    <p>${shared() ? "Les recettes sont partagées en ligne et copiées sur chaque appareil. Un export de temps en temps protège d'une suppression par erreur." : "Vos recettes sont enregistrées uniquement sur cet appareil. Supprimer l'application les efface : gardez une copie dans Fichiers ou iCloud Drive."}</p>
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
  const data = JSON.stringify({ app: 'recettes', version: 1, recipes: [...state.recipes.values()].map(r => cleanRecipe(r, uid)) });
  const d = new Date(), two = x => String(x).padStart(2, '0');
  const name = `recettes-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.json`;
  const file = new File([data], name, { type: 'application/json' });
  let shared = false;
  if (isIOS && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); shared = true; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (!shared) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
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
  const fresh = new Map();
  let invalid = 0;
  for (const raw of list) {
    const r = cleanRecipe(raw, uid);
    if (!r) { invalid++; continue; }
    const current = fresh.get(r.id) || state.recipes.get(r.id);
    if (!current || r.updatedAt > current.updatedAt) fresh.set(r.id, r);
  }
  for (const r of fresh.values()) {
    if (r.photo.length > PHOTO_MAX) r.photo = await encodePhoto(r.photo).catch(() => '');
    r.sync = { dirty: true, base: state.records.get(r.id)?.sync.base || '' };
  }
  // Une seule transaction : tout est importé, ou rien.
  await tx('recipes', 'readwrite', s => { for (const r of fresh.values()) s.put(r); });
  for (const r of fresh.values()) remember(r);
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
    const tab = ['courses', 'reglages'].includes(page) ? page : 'recettes';
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (page !== 'cuisiner') releaseAwake();
  if (page) scrollTo(0, 0);
  if (page === 'nouvelle') showForm();
  else if (page === 'courses') showShopping();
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
  async sample() { const r = cleanRecipe(SAMPLE, uid); r.updatedAt = Date.now(); await saveRecipe(r); location.hash = '#/recette/' + r.id; },
  async fav() { const r = currentRecipe(); r.favorite = !r.favorite; await persist(r); showRecipe(r); }, // propre à l'appareil : pas d'envoi
  async share() {
    const text = recipeText(currentRecipe());
    if (navigator.share) {
      try { return await navigator.share({ text }); } catch (e) { if (e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(text); toast('Recette copiée'); } catch { toast("Le partage n'est pas disponible ici."); }
  },
  less() { const r = currentRecipe(); state.servings[r.id] = Math.max(1, servingsOf(r) - 1); refreshRecipe(r, 'less'); },
  more() { const r = currentRecipe(); state.servings[r.id] = Math.min(999, servingsOf(r) + 1); refreshRecipe(r, 'more'); },
  async shop() {
    const lines = scaledLines(currentRecipe()).filter(l => !l.heading).map(l => l.qty + l.rest);
    await saveShopping(mergeShopping(shopItems(), lines, uid));
    toast(lists.mode === 'shared' ? 'Ingrédients ajoutés à la liste familiale' : 'Ingrédients ajoutés à la liste de courses');
  },
  cancel() { const r = currentRecipe(); location.hash = r ? '#/recette/' + r.id : '#/'; },
  nophoto() { formPhoto = ''; formDirty = true; renderPreview(); },
  async delete() {
    const r = formRecipe;
    if (!confirm(`Supprimer « ${r.title} »${shared() ? ' pour toute la famille' : ''} ? Cette action est définitive.`)) return;
    await persist({ id: r.id, deleted: true, sync: { dirty: true, base: r.sync.base } });
    syncNow();
    formDirty = false;
    toast('Recette supprimée');
    location.replace('#/');
  },
  step(el) { cookStep = +el.dataset.n; showCook(cooking, cookStep); scrollTo(0, 0); },
  timer(el) { startTimer(+el.dataset.s, `${cooking.title}, étape ${cookStep + 1}`); },
  stoptimer(el) { timers = timers.filter(t => t.id !== el.dataset.id); runTimers(); },
  async cleardone() { await saveShopping(shopItems().filter(i => !i.done)); showShopping(); },
  async clearall() { if (confirm(lists.mode === 'shared' ? 'Vider la liste de courses de toute la famille ?' : 'Vider toute la liste de courses ?')) { await saveShopping([]); showShopping(); } },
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
    if (!confirm(`${n ? `Attention : ${n} recette${n > 1 ? 's' : ''} pas encore envoyée${n > 1 ? 's' : ''} ${n > 1 ? 'seront perdues' : 'sera perdue'}. ` : ''}Retirer les recettes de cet appareil ? Elles restent disponibles pour la famille.`)) return;
    await sync.signOut();
    await tx('recipes', 'readwrite', s => s.clear());
    state.records.clear();
    state.recipes.clear();
    lists.mode = 'own';
    lists.shared = { items: [], baseItems: [], base: '' };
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
  if (timers.length) unlockAudio();
  const el = e.target.closest('[data-act]');
  if (el) actions[el.dataset.act](el);
});
view.addEventListener('change', async e => {
  if (!e.target.matches('.shop input')) return;
  await saveShopping(shopItems().map(i => (i.id === e.target.dataset.id ? { ...i, done: e.target.checked } : i)));
  showShopping();
});
addEventListener('hashchange', route);
addEventListener('beforeunload', e => { if (formDirty) e.preventDefault(); });
addEventListener('unhandledrejection', e => {
  console.error(e.reason);
  toast(e.reason?.name === 'QuotaExceededError' ? "Il n'y a plus assez de place sur l'appareil." : "L'opération a échoué. Réessayez.");
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (lockId && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER) setLocked(true);
  keepAwake();
  renderTimers();
  syncNow();
});
addEventListener('online', syncNow);
setInterval(() => { if (!document.hidden) syncNow(); }, 60000);

const SAMPLE = {
  title: 'Crêpes', category: 'Dessert', servings: 4, prep: 10, cook: 20,
  ingredients: ['250 g de farine', '4 œufs', '1/2 l de lait', '50 g de beurre fondu', '1 pincée de sel'],
  steps: ['Mettre la farine et le sel dans un saladier, creuser un puits et y casser les œufs.',
    'Mélanger en versant le lait petit à petit, puis ajouter le beurre fondu.',
    'Laisser reposer la pâte 30 min.',
    'Cuire chaque crêpe environ 1 min par face dans une poêle chaude légèrement beurrée.'],
  notes: 'Si la pâte est trop épaisse, ajoutez un peu de lait.',
};

(async function start() {
  try {
    const [recipes, own, common, mode, lock] = await Promise.all([
      tx('recipes', 'readonly', s => s.getAll()), kv.get('shopping'), kv.get('sharedList'), kv.get('listMode'), kv.get('lock'), sync.load()]);
    for (const r of recipes) { r.sync ||= { dirty: true, base: '' }; remember(r); }
    lists.own = own || [];
    lists.shared = common || lists.shared;
    lists.mode = shared() && mode === 'shared' ? 'shared' : 'own';
    lockId = (shared() && lock) || null;
  } catch (e) {
    console.error(e);
    view.innerHTML = '<div class="empty"><h2>Recettes inaccessibles</h2><p>Le stockage de cet appareil ne répond pas. Fermez puis rouvrez l\'application, et évitez la navigation privée.</p></div>';
    return;
  }
  try { timers = (JSON.parse(localStorage.getItem('timers')) || []).filter(t => t.end > Date.now() - 3600000); } catch { timers = []; }
  if (lockId) setLocked(true);
  runTimers();
  updateBadge();
  syncNow();
  route();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
})();
