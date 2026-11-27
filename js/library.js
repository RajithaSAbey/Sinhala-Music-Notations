// The database as this device sees it: songs, albums, pictures, and keeping them in step with GitHub.
import { Repo } from './github.js';
import { idb, prefs, pictures } from './store.js';
import { Index, tokens, key, similarity, same, hasSinhala, matchSinger } from './phonetic.js';
import { text, utf8, gitBlobSha, uuid, sleep, RateLimited, PermanentError } from './util.js';
import { PUBLIC_BASE, EDIT_URL, ALBUM_URL } from './config.js';

export const NOT_A_SONG = 'NOT-A-SONG';
export const UNTITLED = 'Untitled';

export function parseSong(json, sha = '') {
  const o = typeof json === 'string' ? JSON.parse(json) : json;
  return {
    uid: String(o.uid), title: String(o.title ?? ''), singer: String(o.singer ?? ''), notes: String(o.notes ?? ''),
    createdAt: Number(o.createdAt) || 0, updatedAt: Number(o.updatedAt) || 0, deleted: !!o.deleted,
    pages: (Array.isArray(o.pages) ? o.pages : []).filter((p) => p && typeof p.file === 'string' && p.file && !p.file.includes('/'))
      .map((p) => ({ file: p.file, rotation: ((Number(p.rotation) || 0) % 360 + 360) % 360, hash: typeof p.hash === 'string' ? p.hash : '' })),
    links: (Array.isArray(o.links) ? o.links : []).filter((l) => l && /^https?:\/\//i.test(String(l.url)))
      .map((l) => ({ kind: String(l.kind || 'lyrics'), title: String(l.title || l.url), url: String(l.url) })),
    titleState: Number(o.titleState) === 2 ? 2 : 0, sourceName: String(o.sourceName ?? ''), sha,
  };
}

/** Exactly the shape the Android app writes (so both read each other's files). */
export function songJson(s) {
  return JSON.stringify({
    uid: s.uid, title: s.title, singer: s.singer, notes: s.notes, createdAt: s.createdAt, updatedAt: s.updatedAt, deleted: !!s.deleted,
    pages: s.pages.map((p) => ({ file: p.file, rotation: p.rotation || 0, ...(p.hash ? { hash: p.hash } : {}) })),
    links: s.links.map((l) => ({ kind: l.kind, title: l.title, url: l.url })),
    titleState: s.titleState === 2 ? 2 : 0, sourceName: s.sourceName || '',
  }, null, 2);
}

function prep(s) {
  s._t = new Index(s.title);
  s._g = new Index(s.singer);
  s._n = new Index(s.notes);
  s._k = key(s.title);
  s._sk = key(s.singer);
  return s;
}

export function newSong(title, { singer = '', pages = [], sourceName = '', titleState = 0 } = {}) {
  const now = Date.now();
  return prep({ uid: uuid(), title, singer, notes: '', createdAt: now, updatedAt: now, deleted: false, pages, links: [], titleState, sourceName, sha: '' });
}

export class Library extends EventTarget {
  constructor(cfg) {
    super();
    this.cfg = cfg; // { repo, branch, folder, token, role }
    this.isPublic = cfg.role === 'public';
    this.repo = this.isPublic ? null : new Repo(cfg);
    this.songs = new Map();
    this.albumList = [];
    this.meta = {};
    this.images = new Map(); // in-flight downloads
    this.fileToSong = new Map();
    if (typeof addEventListener === 'function') addEventListener('pagehide', () => this.flushShared());
  }

  get role() { return this.cfg.role; }
  get isAdmin() { return this.cfg.role === 'admin'; }
  get canAdd() { return this.cfg.role === 'admin' || this.cfg.role === 'member'; }
  changed(what = 'songs') { this.dispatchEvent(new CustomEvent('change', { detail: what })); }

  // ---------- loading ----------
  async loadLocal() {
    const [rows, meta] = await Promise.all([idb.allSongs(), idb.getMeta('state')]);
    this.songs.clear();
    for (const r of rows) this.songs.set(r.uid, prep(r));
    this.meta = meta && meta.repo === this.cfg.repo && meta.branch === this.cfg.branch && meta.folder === this.cfg.folder ? meta : {};
    if (!this.meta.repo) { this.songs.clear(); if (rows.length) await idb.clearSongs(); }
    this.albumList = this.isAdmin ? (await idb.getMeta('albums')) || [] : prefs.get('albums.local', []);
    this.reindex();
  }

  reindex() {
    this.fileToSong.clear();
    this.hashes = new Map();
    for (const s of this.songs.values()) {
      if (s.deleted) continue;
      for (const p of s.pages) { this.fileToSong.set(p.file, s.uid); if (p.hash) this.hashes.set(p.hash, s.uid); }
    }
  }

  get isEmpty() { return this.live().length === 0; }
  live() { return [...this.songs.values()].filter((s) => !s.deleted); }
  todo() { return this.live().filter((s) => s.titleState === 2); }
  get(uid) { return this.songs.get(uid); }
  isNotSong(s) { return s.notes.includes(NOT_A_SONG); }

  async saveMeta() { await idb.setMeta('state', { ...this.meta, repo: this.cfg.repo, branch: this.cfg.branch, folder: this.cfg.folder }); }

  // ---------- getting changes from GitHub ----------
  /**
   * Brings this device up to date. onProgress({phase, done, total}).
   * Only changed songs are downloaded: GitHub tells us each song file's id, and we compare with what we have.
   */
  async sync(onProgress = () => {}) {
    if (this.isPublic) return this.syncPublic(onProgress);
    const repo = this.repo;
    onProgress({ phase: 'Checking the database…', done: 0, total: 0 });
    const head = await repo.head();
    const folder = await repo.subtree(head.tree, this.cfg.folder);
    if (!folder) throw new PermanentError('The database folder was not found. The database code may be out of date.');
    const songsEntry = folder.get('songs');
    const songTree = songsEntry ? await repo.tree(songsEntry.sha) : new Map();
    const privEntry = folder.get('private');
    const privTree = privEntry && this.isAdmin ? await repo.tree(privEntry.sha) : new Map();

    const remote = new Map(); // uid -> sha
    for (const [name, e] of songTree) if (e.type === 'blob' && name.endsWith('.json')) remote.set(name.slice(0, -5), e.sha);

    let preloaded = new Map();
    const needed = [...remote].filter(([uid, sha]) => this.songs.get(uid)?.sha !== sha);
    if (needed.length > 40 && this.songs.size < 20) {
      onProgress({ phase: 'Loading the search list…', done: 0, total: 0 });
      preloaded = await this.loadCatalog().catch((e) => { if (e instanceof RateLimited) throw e; return new Map(); });
    }

    const batch = [];
    let toFetch = [];
    for (const [uid, sha] of needed) {
      const c = preloaded.get(uid);
      if (c && c.sha === sha) batch.push(c); else toFetch.push([uid, sha]);
    }
    if (batch.length) { for (const s of batch) this.songs.set(s.uid, prep(s)); await idb.putSongs(batch); }

    let done = 0;
    const total = toFetch.length;
    const failed = [];
    let rate = null;
    const pending = [];
    const flush = async () => { const part = pending.splice(0); await idb.putSongs(part); };
    onProgress({ phase: total ? 'Getting songs…' : 'Up to date', done, total });
    let next = 0;
    const worker = async () => {
      while (next < toFetch.length && !rate) {
        const [uid, sha] = toFetch[next++];
        try {
          const bytes = await repo.blobBytes(sha);
          const s = prep(parseSong(text(bytes), sha));
          this.songs.set(uid, s); pending.push(s);
          if (pending.length >= 100) await flush();
        } catch (e) {
          if (e instanceof RateLimited) { rate = e; return; }
          failed.push(uid);
        }
        onProgress({ phase: 'Getting songs…', done: ++done, total });
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    await flush();

    const gone = [...this.songs.keys()].filter((u) => !remote.has(u));
    if (gone.length) { gone.forEach((u) => this.songs.delete(u)); await idb.deleteSongs(gone); }
    this.reindex();
    this.changed('songs');
    if (rate) throw rate;

    if (this.isAdmin && privTree.get('albums.json')) {
      const sha = privTree.get('albums.json').sha;
      if (sha !== this.meta.albumsSha) {
        const bytes = await repo.blobBytes(sha);
        this.mergeAlbums(JSON.parse(text(bytes)).albums || []);
        await idb.setMeta('albums', this.albumList);
        this.meta.albumsSha = sha;
        this.changed('albums');
      }
    }
    if (!failed.length) { this.meta.commit = head.commit; this.meta.syncedAt = Date.now(); } else this.meta.syncedAt = Date.now();
    await this.saveMeta();
    await this.loadShared();
    return { total, failed: failed.length };
  }

  /** The public library: one search-list file for everything (no key, no limits). */
  async syncPublic(onProgress) {
    onProgress({ phase: 'Getting the song list…', done: 0, total: 0 });
    let res;
    try { res = await fetch(`${PUBLIC_BASE}/catalog.json`, { cache: 'no-cache' }); } catch { throw new Error('No connection. Check your internet and try again.'); }
    if (!res.ok) throw new PermanentError(res.status === 404 ? 'The public library is not published yet. Please try again later.' : `The public library could not be loaded (${res.status}).`);
    const cat = await res.json();
    if (cat.v !== 1 || !Array.isArray(cat.songs)) throw new PermanentError('The public library has an unexpected format.');
    const fresh = new Map();
    for (const c of cat.songs) {
      const s = parseSong({ uid: c.u, title: c.t, singer: c.g, notes: '', createdAt: c.c, updatedAt: c.m, deleted: false, pages: (c.p || []).map(([file, rotation, hash]) => ({ file, rotation, hash })), links: c.l || [], titleState: c.x === 2 ? 2 : 0, sourceName: c.o || '' }, '');
      if (s.titleState === 2 && !s.title) s.title = UNTITLED;
      if (s.pages.length) fresh.set(s.uid, prep(s));
    }
    this.applyPublicEdits(fresh);
    this.songs = fresh;
    await idb.clearSongs(); await idb.putSongs([...fresh.values()]);
    this.reindex();
    this.meta.commit = String(cat.generated || 1); this.meta.syncedAt = Date.now();
    await this.saveMeta();
    this.changed('songs');
    await this.loadShared();
    return { total: fresh.size, failed: 0 };
  }

  /** Name/singer changes this visitor sent are shown at once on this device, until the public list catches up. */
  applyPublicEdits(map = this.songs) {
    const edits = prefs.get('pubEdits', {});
    let dirty = false;
    for (const [uid, e] of Object.entries(edits)) {
      const s = map.get(uid);
      if (!s || Date.now() - e.at > 4 * 86400_000 || (e.flag && s.notes.includes(NOT_A_SONG) && e.seen) || (!e.flag && s.title === e.title && s.singer === e.singer && s.titleState === 0 && e.seen)) { delete edits[uid]; dirty = true; continue; }
      if (e.flag && s.notes.includes(NOT_A_SONG)) { e.seen = true; dirty = true; }
      if (e.flag) { s.notes = NOT_A_SONG; prep(s); continue; }
      if (s.title === e.title && s.singer === e.singer && s.titleState === 0) { e.seen = true; dirty = true; }
      s.title = e.title; s.singer = e.singer; if (e.named) s.titleState = 0; prep(s);
    }
    if (dirty) prefs.set('pubEdits', edits);
  }

  /** Visitors: asks for a new name/singer. It is applied to the database within a few hours (and can be undone by the admin). */
  async suggestEdit(uid, title, singer, { notSong = false } = {}) {
    if (!notSong) singer = this.normalizeSinger(singer);
    let res;
    try { res = await fetch(EDIT_URL, { method: 'POST', body: JSON.stringify(notSong ? { uid, notSong: true } : { uid, title, singer }) }); } catch { throw new Error('No connection. Check your internet and try again.'); }
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).error; } catch { /* no details */ }
      throw new Error(res.status === 429 ? 'Too many changes at once. Please wait a minute and try again.' : msg || 'The change could not be sent. Please try again.');
    }
    const edits = prefs.get('pubEdits', {});
    const s = this.songs.get(uid);
    edits[uid] = notSong ? { flag: true, at: Date.now() } : { title: title.trim(), singer: singer.trim(), at: Date.now(), named: s?.titleState === 2 };
    prefs.set('pubEdits', edits);
    if (s) {
      if (notSong) s.notes = NOT_A_SONG; else { s.title = title.trim(); s.singer = singer.trim(); if (s.titleState === 2) s.titleState = 0; }
      prep(s); await idb.putSongs([s]); this.reindex(); this.changed('songs');
    }
  }

  /** The search list the nightly job prepares (branch web-catalog): all songs in one download. uid -> song */
  async loadCatalog() {
    const bytes = await this.repo.fileBytes('catalog.json', { ref: 'web-catalog' });
    const out = new Map();
    if (!bytes) return out;
    const cat = JSON.parse(text(bytes));
    if (cat.v !== 1 || !Array.isArray(cat.songs)) return out;
    for (const c of cat.songs) {
      out.set(c.u, parseSong({
        uid: c.u, title: c.t, singer: c.g, notes: c.n, createdAt: c.c, updatedAt: c.m, deleted: !!c.d,
        pages: (c.p || []).map(([file, rotation, hash]) => ({ file, rotation, hash })), links: c.l || [], titleState: c.x, sourceName: c.o,
      }, c.s));
    }
    return out;
  }

  // ---------- pictures ----------
  /** A picture as a Blob: from this device if saved, else downloaded (and saved). */
  async image(file, { keep = false } = {}) {
    if (!file || /[\/\\\u0000-\u001f]/.test(file) || file.includes('..')) throw new Error('Bad picture name');
    const have = await pictures.cached(file);
    if (have) { if (keep) pictures.pin(file, true); return have; }
    if (this.images.has(file)) return this.images.get(file);
    const p = (async () => {
      let bytes;
      if (this.isPublic) {
        let r;
        try { r = await fetch(`${PUBLIC_BASE}/images/${encodeURIComponent(file)}`, { cache: 'force-cache' }); } catch { throw new Error('No connection. Check your internet and try again.'); }
        bytes = r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
      } else bytes = await this.repo.fileBytes(this.repo.path(`images/${file}`), { cache: 'force-cache' });
      if (!bytes) throw new PermanentError('This picture is missing from the database.');
      const type = /\.png$/i.test(file) ? 'image/png' : /\.webp$/i.test(file) ? 'image/webp' : 'image/jpeg';
      const blob = new Blob([bytes], { type });
      await pictures.save(file, blob, { pinned: keep }).catch(() => {});
      return blob;
    })().finally(() => this.images.delete(file));
    this.images.set(file, p);
    return p;
  }

  // ---------- changing things ----------
  /**
   * Saves new/changed songs and new pictures in one commit.
   * songs: records; files: [{file, bytes}] new pictures. Updates this device on success.
   */
  async commitChanges(songs, files, message, onProgress) {
    const out = [];
    for (const f of files) out.push({ path: this.repo.path(`images/${f.file}`), bytes: f.bytes });
    const songBytes = songs.map((s) => ({ s, path: this.repo.path(`songs/${s.uid}.json`), bytes: utf8(songJson(s)) }));
    for (const b of songBytes) out.push({ path: b.path, bytes: b.bytes });
    await this.repo.commit(out, message, { onProgress });
    const saved = [];
    for (const b of songBytes) { b.s.sha = await gitBlobSha(b.bytes); prep(b.s); this.songs.set(b.s.uid, b.s); saved.push(b.s); }
    await idb.putSongs(saved);
    for (const f of files) pictures.save(f.file, new Blob([f.bytes], { type: 'image/jpeg' })).catch(() => {});
    this.reindex();
    this.changed('songs');
  }

  /** Changes one song on top of the newest copy on GitHub (so nobody's other change is lost). fn edits the record. */
  async updateSong(uid, fn, message = 'Update a song') {
    const path = this.repo.path(`songs/${uid}.json`);
    const f = await this.repo.fileWithSha(path).catch((e) => { if (e instanceof RateLimited) throw e; return null; });
    const base = f ? parseSong(text(f.bytes), f.sha) : plainCopy(this.songs.get(uid));
    if (!base) throw new Error('This song no longer exists.');
    fn(base);
    base.updatedAt = Math.max(Date.now(), base.updatedAt + 1);
    await this.commitChanges([base], [], message);
    return this.songs.get(uid);
  }

  /**
   * Gives an untitled song its name. If a song with (nearly) that name already exists, the pictures are added to it
   * and this song is retired. Returns { song, merged }.
   */
  async nameSong(uid, title, singer = '') {
    singer = this.normalizeSinger(singer);
    const target = this.findSame(title, uid);
    if (!target) {
      const song = await this.updateSong(uid, (r) => { r.title = title; if (singer) r.singer = singer; r.titleState = 0; }, 'Name a song');
      return { song, merged: false };
    }
    const [tf, mf] = await Promise.all([
      this.repo.fileWithSha(this.repo.path(`songs/${target.uid}.json`)),
      this.repo.fileWithSha(this.repo.path(`songs/${uid}.json`)),
    ]);
    const t = tf ? parseSong(text(tf.bytes), tf.sha) : plainCopy(target);
    const m = mf ? parseSong(text(mf.bytes), mf.sha) : plainCopy(this.songs.get(uid));
    const known = new Set(t.pages.flatMap((p) => [p.file, p.hash].filter(Boolean)));
    for (const p of m.pages) if (!known.has(p.file) && !(p.hash && known.has(p.hash))) t.pages.push(p);
    if (singer && !t.singer) t.singer = singer;
    const now = Date.now();
    t.updatedAt = Math.max(now, t.updatedAt + 1);
    m.pages = []; m.deleted = true; m.updatedAt = Math.max(now, m.updatedAt + 1);
    await this.commitChanges([t, m], [], 'Name a song');
    return { song: this.songs.get(t.uid), merged: true };
  }

  async setNotSong(uid, flag) {
    await this.updateSong(uid, (r) => {
      const rest = r.notes.replace(NOT_A_SONG, '').trim();
      r.notes = flag ? `${NOT_A_SONG} ${rest}`.trim() : rest;
    }, 'Mark a picture');
  }
  async deleteSong(uid) { await this.updateSong(uid, (r) => { r.deleted = true; }, 'Delete a song'); }

  // ---------- albums ----------
  // Albums made here are SHARED: everyone sees them (they are published with the public library). Only the device that made
  // an album holds its secret key, and only that key can change or delete it. Albums that were private before stay private.
  sharedList() {
    const remote = prefs.get('shared.remote', []);
    const pending = prefs.get('shared.pending', {});
    const keys = prefs.get('shared.keys', {});
    const out = new Map();
    for (const r of remote) {
      const p = pending[r.uid];
      if (p?.deleted) continue;
      out.set(r.uid, { uid: r.uid, name: r.name, songs: [...r.songs], updatedAt: r.updatedAt, deleted: false, shared: true, mine: !!keys[r.uid], waiting: !!p });
      if (p) Object.assign(out.get(r.uid), { name: p.name, songs: [...p.songs] });
    }
    for (const [uid, p] of Object.entries(pending)) if (!out.has(uid) && !p.deleted) out.set(uid, { uid, name: p.name, songs: [...p.songs], updatedAt: p.at, deleted: false, shared: true, mine: !!keys[uid], waiting: true });
    return [...out.values()];
  }
  albums() { return [...this.sharedList(), ...this.albumList.filter((a) => !a.deleted)]; }
  album(uid) { return this.sharedList().find((a) => a.uid === uid) || this.albumList.find((a) => a.uid === uid); }

  /** The shared albums everyone can see (published next to the public library). */
  async loadShared() {
    let cat;
    try { const res = await fetch(`${PUBLIC_BASE}/albums.json`, { cache: 'no-cache' }); if (!res.ok) return; cat = await res.json(); } catch { return; }
    if (cat?.v !== 1 || !Array.isArray(cat.albums)) return;
    const remote = cat.albums.map((x) => ({ uid: String(x.u), name: String(x.n), updatedAt: Number(x.m) || 0, songs: (Array.isArray(x.s) ? x.s : []).map(String) }));
    const pending = prefs.get('shared.pending', {});
    const ids = new Map(remote.map((r) => [r.uid, r]));
    for (const [uid, p] of Object.entries(pending)) {
      const r = ids.get(uid);
      if (Date.now() - p.at > 4 * 86400_000 || (p.deleted && !r) || (r && r.updatedAt >= p.at)) delete pending[uid]; // the library caught up (or nobody answered for days)
    }
    prefs.set('shared.pending', pending);
    prefs.set('shared.remote', remote);
    this.changed('albums');
  }

  /** Sends the current state of a shared album (after a short quiet time, so a few quick changes make one request). */
  sendShared(uid, { now = false } = {}) {
    this.sendTimers ??= new Map();
    clearTimeout(this.sendTimers.get(uid));
    const run = async () => {
      this.sendTimers.delete(uid);
      const p = prefs.get('shared.pending', {})[uid];
      const key = prefs.get('shared.keys', {})[uid];
      if (!p || !key) return;
      const body = p.deleted ? { id: uid, op: 'delete', key } : { id: uid, op: 'save', name: p.name, songs: p.songs, key };
      let res;
      try { res = await fetch(ALBUM_URL, { method: 'POST', body: JSON.stringify(body), keepalive: true }); } catch { throw new Error('No connection. Check your internet and try again.'); }
      if (!res.ok) {
        let msg = '';
        try { msg = (await res.json()).error; } catch { /* no details */ }
        throw new Error(res.status === 429 ? 'Too many changes at once. Please wait a minute and try again.' : msg || 'The album could not be sent. Please try again.');
      }
    };
    if (now) return run();
    this.sendTimers.set(uid, setTimeout(() => run().catch(() => { /* the next change sends it again */ }), 1200));
    return Promise.resolve();
  }
  flushShared() { for (const uid of [...(this.sendTimers?.keys() || [])]) this.sendShared(uid, { now: true }).catch(() => {}); }

  setPending(uid, state) {
    const pending = prefs.get('shared.pending', {});
    pending[uid] = { ...state, at: Date.now() };
    prefs.set('shared.pending', pending);
    this.changed('albums');
  }

  /** Order inside an album: a shared album keeps its order for everyone; a private one is kept on this device. */
  albumOrder(a) {
    if (a.shared) return a.songs.map((u) => this.songs.get(u)).filter((s) => s && !s.deleted);
    const order = prefs.get('order.' + a.uid, []);
    const rank = new Map(order.map((u, i) => [u, i]));
    const songs = a.songs.map((u) => this.songs.get(u)).filter((s) => s && !s.deleted);
    return songs.sort((x, y) => (rank.has(x.uid) ? rank.get(x.uid) : 1e9) - (rank.has(y.uid) ? rank.get(y.uid) : 1e9) || x._k.localeCompare(y._k));
  }
  setAlbumOrder(a, uids) {
    if (a.shared) return this.editAlbum(a.uid, (x) => { x.songs = uids; });
    prefs.set('order.' + a.uid, uids);
    return Promise.resolve();
  }
  /** A new album is shared with everyone. */
  async createAlbum(name) {
    const uid = uuid();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const key = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    const keys = prefs.get('shared.keys', {});
    keys[uid] = key; prefs.set('shared.keys', keys);
    this.setPending(uid, { name: name.trim(), songs: [] });
    try { await this.sendShared(uid, { now: true }); } catch (e) {
      const pending = prefs.get('shared.pending', {}); delete pending[uid]; prefs.set('shared.pending', pending);
      delete keys[uid]; prefs.set('shared.keys', keys); this.changed('albums');
      throw e;
    }
    return this.album(uid);
  }
  async editAlbum(uid, fn) {
    const a = this.album(uid); if (!a) return;
    if (!a.shared) { fn(a); a.updatedAt = Date.now(); await this.saveAlbums(); return; }
    if (!a.mine) throw new Error('Only the person who made this album can change it.');
    const copy = { name: a.name, songs: [...a.songs], deleted: false };
    fn(copy);
    this.setPending(uid, copy.deleted ? { name: a.name, songs: a.songs, deleted: true } : { name: String(copy.name).trim() || a.name, songs: copy.songs });
    await this.sendShared(uid, { now: !!copy.deleted });
  }
  async addToAlbum(uid, songUids) { await this.editAlbum(uid, (a) => { for (const s of songUids) if (!a.songs.includes(s)) a.songs.push(s); }); }
  /** The admin can take any shared album off the public list (for example one with a bad name). */
  async removeSharedAsAdmin(uid) {
    if (!this.repo) throw new Error('Only the admin can remove other people\'s albums.');
    const path = this.repo.path('shared/albums.json');
    const f = await this.repo.fileWithSha(path);
    const doc = f ? JSON.parse(text(f.bytes)) : { albums: [] };
    const a = (doc.albums || []).find((x) => x.uid === uid);
    if (a) { a.deleted = true; a.updatedAt = Date.now(); await this.repo.commit([{ path, bytes: utf8(JSON.stringify(doc, null, 1)) }], 'Remove a shared album'); }
    const pending = prefs.get('shared.pending', {}); pending[uid] = { name: '', songs: [], deleted: true, at: Date.now() }; prefs.set('shared.pending', pending);
    this.changed('albums');
  }

  // ---- private albums (the ones made before albums were shared) ----
  mergeAlbums(remote) {
    const by = new Map(this.albumList.map((a) => [a.uid, a]));
    for (const r of remote) {
      const mine = by.get(r.uid);
      if (!mine || r.updatedAt > mine.updatedAt) by.set(r.uid, { uid: r.uid, name: r.name, updatedAt: r.updatedAt, deleted: !!r.deleted, songs: [...(r.songs || [])] });
    }
    this.albumList = [...by.values()];
  }
  async saveAlbums() {
    if (!this.isAdmin) { prefs.set('albums.local', this.albumList); this.changed('albums'); return; }
    await idb.setMeta('albums', this.albumList);
    this.changed('albums');
    try {
      const path = this.repo.path('private/albums.json');
      const f = await this.repo.fileWithSha(path);
      if (f) this.mergeAlbums(JSON.parse(text(f.bytes)).albums || []);
      const body = JSON.stringify({ albums: [...this.albumList].sort((a, b) => a.uid.localeCompare(b.uid)).map((a) => ({ uid: a.uid, name: a.name, updatedAt: a.updatedAt, deleted: a.deleted, songs: [...a.songs].sort() })) }, null, 2);
      await this.repo.commit([{ path, bytes: utf8(body) }], 'Update albums');
      this.meta.albumsSha = await gitBlobSha(utf8(body));
      await this.saveMeta();
    } catch (e) {
      if (e instanceof RateLimited) return; // saved on this device; the next change sends it
      throw e;
    }
  }

  // ---------- search ----------
  search(query, { list = this.live(), limit = Infinity } = {}) {
    const toks = tokens(query);
    if (!toks.length) return list;
    const out = [];
    for (const s of list) {
      if (toks.every((t) => s._t.matches([t]) || s._g.matches([t]) || s._n.matches([t]))) { out.push(s); if (out.length >= limit) break; }
    }
    return out;
  }
  /** Titles that nearly match, for "Did you mean…?" */
  suggest(query, n = 4) {
    const q = key(query);
    if (q.length < 3) return [];
    return this.live().map((s) => [similarity(query, s.title), s]).filter(([sim]) => sim >= 0.5).sort((a, b) => b[0] - a[0]).slice(0, n).map(([, s]) => s);
  }
  /** An existing song with (almost) this title, other than `exceptUid`. */
  findSame(title, exceptUid = '') {
    if (!title || title === UNTITLED) return null;
    let best = null, bestSim = 0;
    for (const s of this.songs.values()) {
      if (s.deleted || s.uid === exceptUid || s.titleState === 2 || !same(title, s.title)) continue;
      const sim = similarity(title, s.title);
      if (sim > bestSim) { best = s; bestSim = sim; }
    }
    return best;
  }
  /** Singers in alphabetical order: names in Sinhala letters first (Sinhala alphabet order), then names in English letters. */
  /**
   * Singer names are kept in Sinhala letters. English spelling is turned into the Sinhala spelling already in the library
   * when it sounds the same ("Amaradeva" -> "අමරදේව"); otherwise it is refused with a plain message.
   * Returns the name to save.
   */
  normalizeSinger(input) {
    const { name, matched, typedOnly } = this.resolveSinger(input);
    if (matched || !typedOnly) return name;
    // a visitor may type the sound in English letters: it is sent as typed and the nightly job finds the Sinhala spelling
    if (this.isPublic) return name;
    throw new Error('Please write the singer\'s name in Sinhala letters. Start typing and pick the singer from the list, or use a Sinhala keyboard.');
  }

  /** What a typed singer name will become: { name, matched } (matched = found in the library), typedOnly = English letters nobody could match. */
  resolveSinger(input) {
    const name = String(input ?? '').replace(/\s+/g, ' ').trim();
    if (!name || !/[A-Za-z]/.test(name)) return { name, matched: false, typedOnly: false };
    const known = this.singers().map((e) => e.name).filter((n) => hasSinhala(n) && !/[A-Za-z]/.test(n));
    const k = key(name).replace(/ /g, '');
    const exact = known.find((n) => key(n).replace(/ /g, '') === k);
    const hit = exact || matchSinger(name, known);
    return hit ? { name: hit, matched: true, typedOnly: false } : { name, matched: false, typedOnly: true };
  }

  singers() {
    const m = new Map();
    for (const s of this.live()) {
      const name = s.singer.trim();
      if (!name || s.titleState === 2) continue;
      const k = s._sk;
      const e = m.get(k) || { name, key: k, songs: [], spellings: new Map() };
      e.songs.push(s);
      e.spellings.set(name, (e.spellings.get(name) || 0) + 1);
      m.set(k, e);
    }
    // the same singer spelled in Sinhala and in English is one tile, shown with the Sinhala spelling when there is one
    for (const e of m.values()) {
      const all = [...e.spellings].sort((a, b) => b[1] - a[1]);
      e.name = (all.find(([n]) => hasSinhala(n)) || all[0])[0];
    }
    return [...m.values()].sort((a, b) => compareSinhala(a.name, b.name));
  }
}

/**
 * Sinhala alphabet order. The Sinhala block of Unicode is already laid out in alphabetical order (vowels, then consonants,
 * each followed by its vowel signs), so comparing letter by letter gives the order a Sinhala reader expects.
 * Names in Sinhala letters come before names in English letters.
 */
export function compareSinhala(a, b) {
  const sa = hasSinhala(a), sb = hasSinhala(b);
  if (sa !== sb) return sa ? -1 : 1;
  if (!sa) return a.localeCompare(b, 'en', { sensitivity: 'base' }) || a.localeCompare(b);
  const strip = (t) => t.replace(/[\u200c\u200d]/g, '').trim();
  const x = strip(a), y = strip(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** A copy of a song without the search helpers. */
export function plainCopy(s) {
  if (!s) return null;
  const { _t, _g, _n, _k, _sk, ...rest } = s;
  return structuredClone(rest);
}

export const wait = sleep;
