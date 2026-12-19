'use strict';
// Synchronisation avec Firestore (API REST, sans bibliothèque).
// Chaque appareil garde une copie complète et travaille dessus, même hors ligne.
// Un enregistrement local porte sync = { dirty, base } :
//   dirty : modifié ici, pas encore envoyé ; base : version serveur dont il part ('' si aucune).
// L'envoi est refusé par le serveur si sa version a changé depuis « base » : rien n'est écrasé en silence.

class SyncError extends Error {
  constructor(kind, detail = '') { super(`${kind} ${detail}`.trim()); this.kind = kind; }
}

// Une photo supplémentaire est un enregistrement à part, { id, photoOf: recette, at, photo } : créée ou supprimée, jamais modifiée.
const recipeData = r => JSON.stringify(r.photoOf ? { photoOf: r.photoOf, at: r.at } : {
  title: r.title, categories: r.categories, category: r.categories?.[0], // la seconde pour les appareils pas encore à jour
  temp: r.temp || undefined, servings: r.servings, prep: r.prep, cook: r.cook,
  ingredients: r.ingredients, steps: r.steps, notes: r.notes, source: r.source, updatedAt: r.updatedAt,
  deletedAt: r.deletedAt, // seulement dans la corbeille
});

// Fusion à trois de la liste de courses : base commune, version d'ici, version du serveur.
function mergeLists(base, mine, theirs) {
  const index = list => new Map(list.map(i => [i.id, i]));
  const B = index(base), M = index(mine), T = index(theirs);
  const same = (a, b) => a === b || (!!a && !!b && a.text === b.text && a.done === b.done);
  const out = [];
  for (const id of new Set([...T.keys(), ...M.keys()])) {
    const b = B.get(id), m = M.get(id), t = T.get(id);
    let r;
    if (same(m, b)) r = t;
    else if (same(t, b)) r = m;
    else if (!m || !t || !b) r = m || t; // modifié d'un côté, retiré de l'autre : on garde
    else r = { ...t, text: m.text !== b.text ? m.text : t.text, done: m.done !== b.done ? m.done : t.done };
    if (r) out.push(r);
  }
  return out;
}

function createSync({ config, http, records, save, kv, makeId, loadPhoto = r => r.photo, lists = [], onChange = () => {}, onConflict = () => {}, pageSize = 300 }) {
  let auth = null, token = '', tokenEnd = 0, running = null, again = false;
  const root = () => `projects/${config.projectId}/databases/(default)/documents`;
  const docName = id => `${root()}/recipes/${id}`;

  async function call(url, options) {
    let res;
    try {
      res = await http(url, { ...options, signal: AbortSignal.timeout?.(60000) });
    } catch (e) { throw new SyncError('offline', e.message); }
    let body = null;
    try { body = await res.json(); } catch { /* réponse vide ou illisible */ }
    if (res.ok && body === null) throw new SyncError('offline', 'réponse illisible');
    const error = Array.isArray(body) ? body[0]?.error : body?.error;
    return { ok: res.ok, code: res.status, body, error };
  }
  const json = data => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

  /* ----- Connexion ----- */
  async function useAuth(refreshToken, idToken, seconds) {
    token = idToken;
    tokenEnd = Date.now() + (Number(seconds) - 120) * 1000;
    if (auth?.refreshToken !== refreshToken) {
      auth = { refreshToken };
      await kv.set('auth', auth);
    }
  }
  async function signIn(password) {
    const r = await call(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(config.apiKey)}`,
      json({ email: config.email, password, returnSecureToken: true }));
    if (!r.ok) {
      const msg = r.error?.message || '';
      if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|MISSING_PASSWORD|EMAIL_NOT_FOUND/.test(msg)) throw new SyncError('password');
      if (/TOO_MANY_ATTEMPTS/.test(msg)) throw new SyncError('attempts');
      throw new SyncError('server', msg || r.code);
    }
    await useAuth(r.body.refreshToken, r.body.idToken, r.body.expiresIn);
  }
  async function getToken() {
    if (!auth) throw new SyncError('auth');
    if (token && Date.now() < tokenEnd) return token;
    const used = auth;
    const r = await call(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(config.apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(used.refreshToken)}`,
    });
    if (auth !== used) throw new SyncError('auth');
    if (!r.ok) {
      // Mot de passe changé ou compte désactivé : il faut se reconnecter. Toute autre erreur est passagère.
      if (/TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN/.test(r.error?.message || '')) {
        auth = null; token = '';
        await kv.set('auth', null);
        throw new SyncError('auth');
      }
      throw new SyncError('server', r.error?.message || r.code);
    }
    await useAuth(r.body.refresh_token, r.body.id_token, r.body.expires_in);
    return token;
  }

  /* ----- Firestore ----- */
  async function store(method, body, accept = []) {
    for (let attempt = 0; ; attempt++) {
      const bearer = await getToken();
      const options = json(body);
      options.headers.Authorization = `Bearer ${bearer}`;
      const r = await call(`https://firestore.googleapis.com/v1/${root()}:${method}`, options);
      if (r.ok) return r;
      const status = r.error?.status || '';
      if (r.code === 401 && !attempt) { token = ''; continue; }
      if (accept.includes(status)) return { ...r, status };
      throw new SyncError({ PERMISSION_DENIED: 'rights', RESOURCE_EXHAUSTED: 'quota' }[status] || 'server', status || r.code);
    }
  }
  const idOf = doc => doc.name.slice(doc.name.lastIndexOf('/') + 1);

  async function fetchDocs(ids) {
    const r = await store('batchGet', { documents: ids.map(docName) });
    return r.body.filter(x => x.found).map(({ found }) => ({
      id: idOf(found), base: found.updateTime, deleted: found.fields.deleted?.booleanValue === true,
      data: found.fields.data?.stringValue || '', photo: found.fields.photo?.stringValue || '',
    }));
  }
  async function applyRemote(doc) {
    const old = records.get(doc.id);
    let raw = null;
    try { raw = JSON.parse(doc.data); } catch { /* vide ou abîmé */ }
    const clean = raw && cleanRecipe({ ...raw, id: doc.id, photo: doc.photo, favorite: old?.favorite === true }, makeId);
    if (doc.deleted) {
      // À la corbeille, la recette garde son contenu ; ensuite il ne reste que la trace de sa suppression.
      const trash = clean && { ...clean, deletedAt: Number(raw.deletedAt) || 0 };
      await save({ ...(trash || {}), id: doc.id, deleted: true, sync: { dirty: false, base: doc.base } });
      return true;
    }
    if (!clean && raw && /^[\w-]{1,64}$/.test(raw.photoOf) && isPhoto(doc.photo)) {
      await save({ id: doc.id, photoOf: raw.photoOf, at: Number(raw.at) || 0, photo: doc.photo, sync: { dirty: false, base: doc.base } });
      return true;
    }
    if (!clean) return false;
    clean.sync = { dirty: false, base: doc.base };
    await save(clean);
    return true;
  }

  async function settle(rec, base) {
    const now = records.get(rec.id);
    if (now === rec) rec.sync.dirty = false;
    now.sync.base = base; // modifié pendant l'envoi : reste à envoyer, à partir de cette version
    await save(now);
    if (now !== rec) again = true;
  }

  async function push() {
    const changed = new Set();
    let failure = null;
    for (const rec of [...records.values()]) {
      if (!rec.sync.dirty || records.get(rec.id) !== rec) continue;
      const photo = rec.photoOf ? await loadPhoto(rec) : rec.photo;
      if (rec.photoOf && !photo) continue; // illisible sur cet appareil
      const full = rec.title || rec.photoOf; // sinon : suppression définitive
      const fields = {
        data: { stringValue: full ? recipeData(rec) : '' },
        photo: { stringValue: full ? photo : '' },
        deleted: { booleanValue: !!rec.deleted },
      };
      const r = await store('commit', { writes: [{
        update: { name: docName(rec.id), fields },
        updateTransforms: [{ fieldPath: 'syncedAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: rec.sync.base ? { updateTime: rec.sync.base } : { exists: false },
      }] }, ['ALREADY_EXISTS', 'FAILED_PRECONDITION', 'NOT_FOUND', 'INVALID_ARGUMENT']);
      if (r.ok) { await settle(rec, r.body.writeResults?.[0]?.updateTime || r.body.commitTime); continue; }
      if (r.status === 'INVALID_ARGUMENT') { failure = new SyncError('refused', rec.title); continue; }

      // Le serveur a une autre version que celle dont on est parti.
      const [remote] = await fetchDocs([rec.id]);
      const now = records.get(rec.id);
      if (!remote) { now.sync.base = ''; await save(now); again = true; continue; }
      const same = remote.deleted === !!rec.deleted && remote.data === fields.data.stringValue && remote.photo === fields.photo.stringValue;
      if (same) { await settle(rec, remote.base); continue; } // déjà reçu : seule la réponse s'était perdue
      if (remote.deleted) { now.sync.base = remote.base; await save(now); again = true; continue; } // une modification l'emporte sur une suppression
      if (!now.deleted && !now.photoOf) {
        const copy = { ...now, id: makeId(), title: `${now.title} (autre version)`, favorite: false, sync: { dirty: true, base: '' } };
        await save(copy);
        changed.add(copy.id);
        again = true;
        onConflict(now.title);
      }
      now.sync.dirty = false;
      await applyRemote(remote);
      changed.add(rec.id);
    }
    if (changed.size) onChange(changed);
    if (failure) throw failure;
  }

  async function pull() {
    // Relit un peu avant le dernier repère, au cas où deux envois se seraient croisés.
    const saved = await kv.get('cursor');
    let page = saved ? { since: new Date(Date.parse(saved.replace(/(\.\d{3})\d+/, '$1')) - 120000).toISOString() } : {};
    for (;;) {
      const query = {
        from: [{ collectionId: 'recipes' }],
        select: { fields: [{ fieldPath: 'syncedAt' }, { fieldPath: 'deleted' }] },
        orderBy: [{ field: { fieldPath: 'syncedAt' } }, { field: { fieldPath: '__name__' } }],
        limit: pageSize,
      };
      if (page.after) query.startAt = { values: page.after, before: false };
      else if (page.since) query.startAt = { values: [{ timestampValue: page.since }], before: true };
      const list = (await store('runQuery', { structuredQuery: query })).body.filter(x => x.document).map(x => x.document);

      const wanted = list.filter(d => {
        const here = records.get(idOf(d));
        return !here || !here.sync.dirty && (here.sync.stale || here.sync.base !== d.updateTime); // stale : à relire après une mise à jour
      }).map(idOf);
      for (let i = 0; i < wanted.length; i += 8) {
        const changed = new Set();
        for (const doc of await fetchDocs(wanted.slice(i, i + 8))) {
          if (records.get(doc.id)?.sync.dirty) continue; // modifié entre-temps : réglé au prochain envoi
          if (await applyRemote(doc)) changed.add(doc.id);
        }
        if (changed.size) onChange(changed);
      }
      const last = list[list.length - 1];
      if (last) {
        await kv.set('cursor', last.fields.syncedAt.timestampValue);
        page = { after: [last.fields.syncedAt, { referenceValue: last.name }] };
      }
      if (list.length < pageSize) return;
    }
  }

  // Listes communes (courses, menu) : un document chacune. list = { doc, clean, active(), get(), save(l, changed) },
  // avec l = { items, baseItems, base }.
  async function syncList(list) {
    if (!list.active()) return;
    const listName = () => `${root()}/lists/${list.doc}`;
    for (let attempt = 0; attempt < 6; attempt++) {
      const found = (await store('batchGet', { documents: [listName()] })).body.find(x => x.found)?.found;
      const l = list.get();
      if ((found?.updateTime || '') !== l.base) {
        let theirs = [];
        try { theirs = list.clean(JSON.parse(found?.fields.data?.stringValue || '[]')); } catch { /* abîmée : vide */ }
        const before = JSON.stringify(l.items);
        l.items = found ? mergeLists(l.baseItems, l.items, theirs) : l.items;
        l.baseItems = theirs;
        l.base = found?.updateTime || '';
        await list.save(l, JSON.stringify(l.items) !== before);
      }
      const sent = l.items, data = JSON.stringify(sent);
      if (data === JSON.stringify(l.baseItems)) return;
      const r = await store('commit', { writes: [{
        update: { name: listName(), fields: { data: { stringValue: data } } },
        updateTransforms: [{ fieldPath: 'syncedAt', setToServerValue: 'REQUEST_TIME' }],
        currentDocument: l.base ? { updateTime: l.base } : { exists: false },
      }] }, ['ALREADY_EXISTS', 'FAILED_PRECONDITION', 'NOT_FOUND']);
      if (!r.ok) continue; // quelqu'un a écrit entre-temps : on relit, on fusionne, on renvoie
      l.base = r.body.writeResults?.[0]?.updateTime || r.body.commitTime;
      l.baseItems = sent;
      await list.save(l, false);
      if (l.items === sent) return;
    }
    again = true;
  }

  async function cycle() {
    let refused = null;
    do {
      again = false;
      refused = null;
      try { await push(); } catch (e) { if (e.kind !== 'refused') throw e; refused = e; }
      await pull();
      for (const list of lists) await syncList(list);
    } while (again);
    if (refused) throw refused;
  }

  return {
    signIn,
    signedIn: () => !!auth,
    async load() { auth = (await kv.get('auth')) || null; },
    pending: () => [...records.values()].filter(r => r.sync.dirty).length,
    run() {
      if (running) { again = true; return running; }
      return (running = cycle().finally(() => { running = null; }));
    },
    async signOut() {
      auth = null; token = '';
      await running?.catch(() => {});
      await kv.set('auth', null);
      await kv.set('cursor', null);
    },
  };
}
