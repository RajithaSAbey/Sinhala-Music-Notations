import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/intake.js';

const ORIGIN = 'https://rajithasabey.github.io';
const jpeg = (n = 5000) => { const b = new Uint8Array(n); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return b; };
const G = '123e4567-e89b-42d3-a456-426614174000';
function env({ limitOk = true } = {}) {
  const store = new Map();
  return { store, ACCEPTING: 'yes', LIMITER: { limit: async () => ({ success: limitOk }) }, INTAKE: { head: async (k) => store.get(k) || null, put: async (k, v, o) => { store.set(k, { v: typeof v === 'string' ? new TextEncoder().encode(v) : v, o }); } } };
}
const post = (e, { body = jpeg(), headers = {}, origin = ORIGIN } = {}) => worker.fetch(new Request('https://w/upload', { method: 'POST', body, headers: { origin, 'x-group': G, 'x-index': '0', 'x-pages': '2', 'x-name': encodeURIComponent('Sanda Walawan.jpg'), ...headers } }), e);

test('accepts a JPEG and stores it privately with its name', async () => {
  const e = env(); const r = await post(e);
  assert.equal(r.status, 200); assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  const o = e.store.get(`uploads/${G}/000.jpg`);
  assert.equal(o.o.customMetadata.name, 'Sanda Walawan.jpg'); assert.equal(o.o.customMetadata.pages, '2');
});
test('the same picture twice is stored once', async () => {
  const e = env(); await post(e); const first = e.store.get(`uploads/${G}/000.jpg`); await post(e, { body: jpeg(6000) });
  assert.equal(e.store.get(`uploads/${G}/000.jpg`), first);
});
test('refuses other web sites, non-JPEG, too small, too large, bad ids, and too many', async () => {
  assert.equal((await post(env(), { origin: 'https://evil.example' })).status, 403);
  const png = new Uint8Array(5000); png[0] = 0x89; assert.equal((await post(env(), { body: png })).status, 415);
  assert.equal((await post(env(), { body: jpeg(100) })).status, 415);
  assert.equal((await post(env(), { body: jpeg(16 * 1024 * 1024) })).status, 413);
  assert.equal((await post(env(), { headers: { 'x-group': '../../etc' } })).status, 400);
  assert.equal((await post(env(), { headers: { 'x-index': '5', 'x-pages': '2' } })).status, 400);
  assert.equal((await post(env({ limitOk: false }))).status, 429);
  const paused = env(); paused.ACCEPTING = 'no'; assert.equal((await post(paused)).status, 503);
});
const edit = (e, body, origin = ORIGIN) => worker.fetch(new Request('https://w/edit', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { origin } }), e);
const U = '123e4567-e89b-42d3-a456-426614174000';
test('a name/singer change is queued, cleaned, and never touches the library directly', async () => {
  const e = env();
  const r = await edit(e, { uid: U, title: '  Sanda   Walawan \n', singer: 'Nanda\u0000 Malini' });
  assert.equal(r.status, 200);
  const [[k, v]] = [...e.store];
  assert.match(k, /^edits\/\d+-[0-9a-f]{8}\.json$/);
  const o = JSON.parse(new TextDecoder().decode(v.v));
  assert.deepEqual([o.uid, o.title, o.singer], [U, 'Sanda Walawan', 'Nanda Malini']);
  assert.match(v.o.customMetadata.who, /^[0-9a-f]{16}$/);
});
test('a visitor can flag a to-do picture as not a song', async () => {
  const e = env();
  assert.equal((await edit(e, { uid: U, notSong: true })).status, 200);
  assert.deepEqual(Object.keys(JSON.parse(new TextDecoder().decode([...e.store.values()][0].v))).sort(), ['at', 'notSong', 'uid']);
});
test('edit requests are checked', async () => {
  assert.equal((await edit(env(), { uid: U, title: '', singer: 'x' })).status, 400);
  assert.equal((await edit(env(), { uid: '../x', title: 'T' })).status, 400);
  assert.equal((await edit(env(), { uid: U, title: 'Buy now www.spam.com' })).status, 400);
  assert.equal((await edit(env(), { uid: U, title: 'T', singer: 'http://x' })).status, 400);
  assert.equal((await edit(env(), 'not json')).status, 400);
  assert.equal((await edit(env(), { uid: U, title: 'T' }, 'https://evil.example')).status, 403);
  assert.equal((await edit(env({ limitOk: false }), { uid: U, title: 'T' })).status, 429);
  const long = env(); await edit(long, { uid: U, title: 'x'.repeat(500) });
  assert.equal(JSON.parse(new TextDecoder().decode([...long.store.values()][0].v)).title.length, 200);
});
const sendFix = (e, body, origin = ORIGIN) => worker.fetch(new Request('https://w/fix', { method: 'POST', body: JSON.stringify(body), headers: { origin } }), e);
test('review corrections are stored privately and only the owner can read them', async () => {
  const e = env(); e.READ_TOKEN = 'secret';
  e.INTAKE.get = async (k) => { const v = e.store.get(k); return v ? { text: async () => new TextDecoder().decode(v.v) } : null; };
  e.INTAKE.list = async ({ prefix }) => ({ objects: [...e.store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
  e.INTAKE.delete = async (k) => { e.store.delete(k); };
  const r = await sendFix(e, { sheet: 'song-1', who: 'Kamal', answers: [{ id: 'R1.B2', status: 'fix', fix: 'ම ග ස —', note: 'n', latin: 'M G S —' }, { id: 'R2.B1', status: 'ok' }, { id: '../x', status: 'ok' }, { id: 'R3.B1', status: 'weird' }] });
  assert.equal(r.status, 200); assert.equal((await r.json()).saved, 2);
  assert.equal((await sendFix(e, { sheet: '../x', answers: [] })).status, 400);
  assert.equal((await sendFix(e, { sheet: 'song-1', answers: [{ id: 'R1.B1', status: 'ok' }] }, 'https://evil.example')).status, 403);
  assert.equal((await worker.fetch(new Request('https://w/fixes?sheet=song-1'), e)).status, 401);
  assert.equal((await worker.fetch(new Request('https://w/fixes?sheet=song-1', { headers: { authorization: 'Bearer nope' } }), e)).status, 401);
  const list = await (await worker.fetch(new Request('https://w/fixes?sheet=song-1', { headers: { authorization: 'Bearer secret' } }), e)).json();
  assert.equal(list.submissions.length, 1); assert.equal(list.submissions[0].who, 'Kamal'); assert.equal(list.submissions[0].answers[0].fix, 'ම ග ස —'); assert.equal(list.submissions[0].answers[0].latin, 'M G S —'); assert.equal(list.submissions[0].answers[1].latin, undefined);
  const del = await worker.fetch(new Request(`https://w/fixes?key=${encodeURIComponent(list.submissions[0].key)}`, { method: 'DELETE', headers: { authorization: 'Bearer secret' } }), e);
  assert.equal(del.status, 200); assert.equal(e.store.size, 0);
});
test('cannot read, list or delete through the worker', async () => {
  const e = env();
  for (const m of ['GET', 'DELETE', 'PUT']) assert.equal((await worker.fetch(new Request('https://w/upload', { method: m, headers: { origin: ORIGIN } }), e)).status, 404);
  assert.equal((await worker.fetch(new Request('https://w/uploads/x', { method: 'GET' }), e)).status, 404);
  const pre = await worker.fetch(new Request('https://w/upload', { method: 'OPTIONS', headers: { origin: ORIGIN } }), e);
  assert.equal(pre.status, 204);
});

const album = (e, body, origin = ORIGIN) => worker.fetch(new Request('https://w/album', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { origin } }), e);
const KEY = 'k'.repeat(24);
test('a shared album is queued with only a hash of its secret key', async () => {
  const e = env();
  const r = await album(e, { id: U, name: '  Sunday   set ', songs: [U, U, 'not-a-uid', '123e4567-e89b-42d3-a456-426614174111'], key: KEY });
  assert.equal(r.status, 200);
  const [[k, v]] = [...e.store];
  assert.match(k, /^albums\/\d+-[0-9a-f]{8}\.json$/);
  const o = JSON.parse(new TextDecoder().decode(v.v));
  assert.equal(o.name, 'Sunday set'); assert.equal(o.op, 'save');
  assert.deepEqual(o.songs, [U, '123e4567-e89b-42d3-a456-426614174111']);
  assert.match(o.keyHash, /^[0-9a-f]{64}$/); assert.ok(!JSON.stringify(o).includes(KEY));
});
test('a shared album can be deleted by its key, and requests are checked', async () => {
  const e = env();
  assert.equal((await album(e, { id: U, op: 'delete', key: KEY })).status, 200);
  assert.equal(JSON.parse(new TextDecoder().decode([...e.store.values()][0].v)).op, 'delete');
  assert.equal((await album(env(), { id: U, name: '', key: KEY })).status, 400);
  assert.equal((await album(env(), { id: U, name: 'A', key: 'short' })).status, 400);
  assert.equal((await album(env(), { id: '../x', name: 'A', key: KEY })).status, 400);
  assert.equal((await album(env(), { id: U, name: 'see www.spam.com', key: KEY })).status, 400);
  assert.equal((await album(env(), { id: U, name: 'A', key: KEY }, 'https://evil.example')).status, 403);
  assert.equal((await album(env({ limitOk: false }), { id: U, name: 'A', key: KEY })).status, 429);
  assert.equal((await album(env(), 'nope')).status, 400);
});
