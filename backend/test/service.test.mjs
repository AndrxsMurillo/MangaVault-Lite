import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestEnv, fakePdf, fakeJpeg, sha256hex } from '../testing/env.mjs';
import { contentDisposition } from '../src/core/service.mjs';

const MB = 1024 * 1024;
const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);

function setup(opts = {}) {
  let clock = T0;
  const env = createTestEnv({ now: () => clock, ...opts });
  const owner = env.cognito.addUser('owner', 'pw');
  const other = env.cognito.addUser('otra', 'pw');
  const intruder = env.cognito.addUser('intruso', 'pw', { groups: [] });
  const tok = (u) => env.cognito.issue(u).access_token;
  return { env, owner, other, intruder, tok, advance: (ms) => { clock += ms; }, now: () => clock };
}
const lib = async (env, t) => (await env.call(t, 'GET', '/v1/library')).body;
const invariant = (q) => assert.equal(q.used + q.reserved + q.available, q.limit, JSON.stringify(q));

// ======================================================= AUTENTICACIÓN / AUTORIZACIÓN
test('autenticación: sin token 401, token basura 401, ID token 401, otro grupo 403, válido 200', async () => {
  const { env, tok, owner, intruder } = setup();
  assert.equal((await env.call(null, 'GET', '/v1/library')).status, 401);
  assert.equal((await env.call('basura', 'GET', '/v1/library')).status, 401);
  assert.equal((await env.call(env.cognito.issue(owner).id_token, 'GET', '/v1/library')).status, 401);
  assert.equal((await env.call(tok(intruder), 'GET', '/v1/library')).status, 403);
  const r = await env.call(tok(owner), 'GET', '/v1/library');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.volumes, []);
  assert.equal(r.body.quota.limit, 5 * 1024 ** 3);
});

test('descargas sin autenticación: la API exige token y S3 rechaza URLs sin firma, manipuladas o caducadas', async () => {
  const { env, tok, owner, advance } = setup();
  const t = tok(owner);
  const pdf = fakePdf(9000);
  const up = await env.uploadPdf(t, pdf);
  const id = up.body.volumeId;
  assert.equal((await env.call(null, 'GET', `/v1/volumes/${id}/download`)).status, 401);
  const d = (await env.call(t, 'GET', `/v1/volumes/${id}/download`)).body;
  const ok = await env.s3Get(d.url);
  assert.equal(ok.status, 200);
  assert.equal(sha256hex(ok.body), sha256hex(pdf));
  // Sin firma (acceso "público") → 403
  const bare = new URL(d.url); bare.search = '';
  assert.equal((await env.s3Get(bare.toString())).status, 403);
  // Firma válida usada para OTRO objeto → 403
  const other = new URL(d.url); other.pathname = other.pathname.replace(/pdf-[0-9a-f]+\.pdf$/, 'otro.pdf');
  assert.equal((await env.s3Get(other.toString())).status, 403);
  // Intento de leer el estado privado con la firma de un PDF → 403
  const state = new URL(d.url); state.pathname = `/mv-library/state/${owner.sub}.json`;
  assert.equal((await env.s3Get(state.toString())).status, 403);
  // Caducada (5 min) → 403
  advance(301_000);
  assert.equal((await env.s3Get(d.url)).status, 403);
});

test('autorización: un usuario no ve, descarga, edita ni borra archivos de otro', async () => {
  const { env, tok, owner, other } = setup();
  const a = tok(owner), b = tok(other);
  const up = await env.uploadPdf(a, fakePdf(8192));
  const id = up.body.volumeId;
  assert.equal((await lib(env, b)).volumes.length, 0);
  assert.equal((await env.call(b, 'GET', `/v1/volumes/${id}/download`)).status, 404);
  assert.equal((await env.call(b, 'POST', `/v1/volumes/${id}/meta`, { series: 'Robado', volumeNumber: 1 })).status, 404);
  const del = await env.call(b, 'POST', '/v1/volumes/delete', { ids: [id] });
  assert.deepEqual(del.body.deleted, []);
  assert.equal((await lib(env, a)).volumes.length, 1, 'el tomo de A sigue intacto');
  assert.equal(env.s3.keys(`library/${owner.sub}/`).length, 1);
  // Completar o cancelar la subida de otro usuario no es posible
  const c = await env.call(a, 'POST', '/v1/uploads', { fileName: 'x.pdf', series: 'X', volumeNumber: 1, pdf: { size: 10, sha256: sha256hex(Buffer.from('y')) } });
  assert.equal((await env.call(b, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 404);
});

test('entradas manipuladas: ids, rutas, nombres y tamaños no válidos se rechazan', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  assert.equal((await env.call(t, 'GET', '/v1/volumes/..%2Fstate/download')).status, 404);
  assert.equal((await env.call(t, 'GET', '/v1/nada')).status, 404);
  assert.equal((await env.call(t, 'POST', '/v1/volumes/delete', { ids: ['../x'] })).status, 400);
  assert.equal((await env.call(t, 'POST', '/v1/volumes/delete', { ids: [] })).status, 400);
  const base = { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: 100, sha256: 'a'.repeat(64) } };
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { ...base, fileName: 'virus.exe' })).status, 400);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { ...base, series: '' })).status, 400);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { ...base, pdf: { size: 0, sha256: 'a'.repeat(64) } })).status, 400);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { ...base, pdf: { size: 3 * 1024 ** 3, sha256: 'a'.repeat(64) } })).status, 400);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { ...base, pdf: { size: 100, sha256: 'xyz' } })).status, 400);
  const big = await env.handler({ rawPath: '/v1/uploads', requestContext: { http: { method: 'POST' } }, headers: { authorization: `Bearer ${t}` }, body: 'x'.repeat(70 * 1024) });
  assert.equal(big.statusCode, 413);
});

test('origen: la API rechaza peticiones de otro origen', async () => {
  const { env, tok, owner } = setup({ allowedOrigin: 'https://mi-app.example' });
  assert.equal((await env.call(tok(owner), 'GET', '/v1/library', undefined, { origin: 'https://malo.example' })).status, 403);
  assert.equal((await env.call(tok(owner), 'GET', '/v1/library', undefined, { origin: 'https://mi-app.example' })).status, 200);
});

test('cierre de sesión: el token deja de valer en el servidor aunque no haya caducado', async () => {
  const { env, owner } = setup();
  const s1 = env.cognito.issue(owner);
  const s2 = env.cognito.issue(owner);
  assert.equal((await env.call(s1.access_token, 'POST', '/v1/session/logout')).status, 200);
  assert.equal((await env.call(s1.access_token, 'GET', '/v1/library')).status, 401);
  assert.equal((await env.call(s2.access_token, 'GET', '/v1/library')).status, 200, 'otra sesión sigue activa');
});

// ======================================================= SUBIDA, DESCARGA E INTEGRIDAD
test('subida y descarga: el PDF descargado es idéntico (SHA-256) y conserva el nombre original', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(3 * MB, 7);
  const cover = fakeJpeg(30_000);
  const name = 'Señorita «Café» Vol 02.pdf';
  const up = await env.uploadPdf(t, pdf, { fileName: name, series: 'Señorita Café', volumeNumber: 2, cover });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.cover, true);
  const l = await lib(env, t);
  assert.equal(l.volumes[0].series, 'Señorita Café');
  assert.equal(l.volumes[0].sha256, sha256hex(pdf));
  assert.ok(l.volumes[0].coverUrl);
  assert.equal(sha256hex((await env.s3Get(l.volumes[0].coverUrl)).body), sha256hex(cover));
  const d = (await env.call(t, 'GET', `/v1/volumes/${up.body.volumeId}/download`)).body;
  const got = await env.s3Get(d.url);
  assert.equal(sha256hex(got.body), sha256hex(pdf));
  assert.equal(got.headers['content-type'], 'application/pdf');
  assert.match(got.headers['content-disposition'], /^attachment; filename="Senorita Cafe Vol 02\.pdf"; filename\*=UTF-8''Se%C3%B1orita%20%C2%ABCaf%C3%A9%C2%BB%20Vol%2002\.pdf$/);
  assert.equal(env.s3.keys('staging/').length, 0, 'no quedan restos en staging/');
});

test('integridad: tamaño distinto, SHA-256 distinto o formato falso se rechazan y liberan la reserva', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(5000);
  const start = async (buf, declared = buf) => env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: declared.length, sha256: sha256hex(declared) } });
  // 1) S3 rechaza un cuerpo cuyo SHA-256 no coincide con el firmado
  let c = await start(pdf);
  const tampered = Buffer.from(pdf); tampered[100] ^= 1;
  assert.equal((await env.s3Put(c.body.pdf.url, tampered, c.body.pdf.headers)).status, 400);
  // 2) …y uno de otro tamaño (Content-Length firmado)
  assert.equal((await env.s3Put(c.body.pdf.url, pdf.subarray(0, 4000), { ...c.body.pdf.headers })).status, 403);
  await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/cancel`);
  // 3) Un archivo que no es PDF pero con huella y tamaño "correctos" se rechaza al confirmar
  const fake = Buffer.alloc(5000, 65);
  c = await start(fake);
  assert.equal((await env.s3Put(c.body.pdf.url, fake, c.body.pdf.headers)).status, 200);
  const r = await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`);
  assert.equal(r.status, 422); assert.equal(r.body.error, 'BadFormat');
  // 4) Un objeto sustituido en staging por otro medio (p. ej. fallo) no pasa la verificación
  c = await start(pdf);
  await env.s3.putObject(`staging/${owner.sub}/${c.body.uploadId}/pdf`, fakePdf(5000, 9));
  assert.equal((await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).body.error, 'ChecksumMismatch');
  const l = await lib(env, t);
  assert.equal(l.volumes.length, 0);
  assert.equal(l.quota.used + l.quota.reserved, 0, 'toda la cuota reservada se ha liberado');
  assert.equal(env.s3.keys('library/').length + env.s3.keys('staging/').length, 0);
});

test('portada opcional: si falta o no es JPEG, el PDF se guarda igualmente sin portada', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(4000);
  const bad = Buffer.alloc(800, 1);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: pdf.length, sha256: sha256hex(pdf) }, cover: { size: bad.length, sha256: sha256hex(bad) } });
  await env.s3Put(c.body.pdf.url, pdf, c.body.pdf.headers);
  await env.s3Put(c.body.cover.url, bad, c.body.cover.headers);
  const r = await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`);
  assert.equal(r.status, 200); assert.equal(r.body.cover, false);
  const l = await lib(env, t);
  assert.equal(l.volumes[0].coverUrl, null);
  assert.equal(l.quota.used, pdf.length, 'la portada rechazada no cuenta');
});

test('duplicados: el servidor rechaza un PDF con el mismo SHA-256 aunque cambie el nombre', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(6000);
  assert.equal((await env.uploadPdf(t, pdf, { fileName: 'Uno.pdf' })).status, 200);
  const r = await env.uploadPdf(t, pdf, { fileName: 'Otro nombre.pdf', series: 'Otra' });
  assert.equal(r.status, 409); assert.equal(r.body.error, 'Duplicate');
  // También mientras el primero aún se está subiendo
  const p2 = fakePdf(6000, 2);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: p2.length, sha256: sha256hex(p2) } });
  assert.equal(c.status, 200);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { fileName: 'b.pdf', series: 'B', volumeNumber: 1, pdf: { size: p2.length, sha256: sha256hex(p2) } })).status, 409);
});

// ======================================================= CUOTA Y CONCURRENCIA
test('cuota: 40 reservas concurrentes nunca superan el límite (exactamente las que caben)', async () => {
  const { env, tok, owner } = setup({ limitBytes: 10 * MB });
  const t = tok(owner);
  const reqs = Array.from({ length: 40 }, (_, i) => env.call(t, 'POST', '/v1/uploads', {
    fileName: `v${i}.pdf`, series: 'C', volumeNumber: i, pdf: { size: MB, sha256: sha256hex(Buffer.from(`f${i}`)) },
  }));
  const res = await Promise.all(reqs);
  assert.equal(res.filter((r) => r.status === 200).length, 10);
  assert.equal(res.filter((r) => r.status === 413).length, 30);
  const q = (await lib(env, t)).quota;
  assert.equal(q.reserved, 10 * MB); invariant(q);
  assert.ok((env.s3.preconditionFailures ?? 0) > 0, 'hubo escrituras concurrentes resueltas con If-Match (412 + reintento)');
});

test('cuota: subidas completas concurrentes respetan el límite y el uso es exacto', async () => {
  const { env, tok, owner } = setup({ limitBytes: 5 * MB });
  const t = tok(owner);
  const pdfs = Array.from({ length: 8 }, (_, i) => fakePdf(MB, i + 1));
  const res = await Promise.all(pdfs.map((p, i) => env.uploadPdf(t, p, { fileName: `v${i}.pdf`, volumeNumber: i })));
  assert.equal(res.filter((r) => r.status === 200).length, 5);
  assert.ok(res.filter((r) => r.status === 413).every((r) => r.body.error === 'QuotaExceeded'));
  const l = await lib(env, t);
  assert.equal(l.volumes.length, 5);
  assert.equal(l.quota.used, 5 * MB); invariant(l.quota);
  assert.equal(env.s3.totalBytes(`library/${owner.sub}/`), 5 * MB, 'S3 contiene exactamente lo contabilizado');
});

test('cuota: las reservas abandonadas caducan y devuelven el espacio', async () => {
  const { env, tok, owner, advance } = setup({ limitBytes: 2 * MB });
  const t = tok(owner);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: 2 * MB, sha256: 'b'.repeat(64) } });
  assert.equal(c.status, 200);
  assert.equal((await env.call(t, 'POST', '/v1/uploads', { fileName: 'b.pdf', series: 'B', volumeNumber: 1, pdf: { size: MB, sha256: 'c'.repeat(64) } })).status, 413);
  advance(900_000 + 3_600_000 + 1);
  const t2 = tok(owner); // el token anterior ya caducó
  const l = await lib(env, t2);
  assert.equal(l.quota.reserved, 0);
  assert.equal((await env.call(t2, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 404, 'una reserva caducada ya no se puede confirmar');
});

test('cuota: límite de 5 GB por defecto y validado en el servidor (no en el cliente)', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const q = (await lib(env, t)).quota;
  assert.equal(q.limit, 5 * 1024 ** 3);
  // 3 PDF de 2 GB (máximo por archivo): sólo caben 2
  const r = [];
  for (let i = 0; i < 3; i++) r.push(await env.call(t, 'POST', '/v1/uploads', { fileName: `g${i}.pdf`, series: 'G', volumeNumber: i, pdf: { size: 2 * 1024 ** 3, sha256: String(i).repeat(64) } }));
  assert.deepEqual(r.map((x) => x.status), [200, 200, 413]);
  assert.equal(r[2].body.details.requested, 2 * 1024 ** 3);
});

// ======================================================= BORRADO DEFINITIVO
test('borrado: individual y múltiple eliminan PDF y portada y recuperan el espacio', async () => {
  const { env, tok, owner } = setup({ limitBytes: 3 * MB });
  const t = tok(owner);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await env.uploadPdf(t, fakePdf(MB - 10_000, i + 1), { fileName: `v${i}.pdf`, volumeNumber: i, cover: fakeJpeg(9_000, i + 1) })).body.volumeId);
  assert.equal((await env.uploadPdf(t, fakePdf(MB, 9))).status, 413, 'lleno');
  const one = await env.call(t, 'POST', '/v1/volumes/delete', { ids: [ids[0]] });
  assert.deepEqual(one.body.deleted, [ids[0]]);
  assert.equal(one.body.freedBytes, MB - 10_000 + 9_000);
  const many = await env.call(t, 'POST', '/v1/volumes/delete', { ids: [ids[1], ids[2], 'no-existe'] });
  assert.deepEqual(many.body.deleted.sort(), [ids[1], ids[2]].sort());
  assert.deepEqual(many.body.alreadyGone, ['no-existe']);
  assert.equal(many.body.quota.used, 0);
  assert.equal(env.s3.keys(`library/${owner.sub}/`).length, 0, 'no queda ningún objeto del usuario');
  assert.equal((await env.uploadPdf(t, fakePdf(MB, 9))).status, 200, 'el espacio liberado se puede volver a usar');
  // Idempotente
  assert.deepEqual((await env.call(t, 'POST', '/v1/volumes/delete', { ids })).body.deleted, []);
});

test('borrado: con versionado activado se eliminan TODAS las versiones', async () => {
  const { env, tok, owner } = setup({ versioning: true });
  const t = tok(owner);
  const id = (await env.uploadPdf(t, fakePdf(5000))).body.volumeId;
  await env.s3.deleteSimple(`library/${owner.sub}/${id}/x`); // marcador de borrado extra
  await env.call(t, 'POST', '/v1/volumes/delete', { ids: [id] });
  assert.equal((await env.s3.listVersions(`library/${owner.sub}/${id}/`)).length, 0);
});

test('borrado: una URL de subida pendiente NO puede restaurar el archivo eliminado', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(7000);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: pdf.length, sha256: sha256hex(pdf) } });
  await env.s3Put(c.body.pdf.url, pdf, c.body.pdf.headers);
  assert.equal((await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 200);
  const id = c.body.volumeId;
  await env.call(t, 'POST', '/v1/volumes/delete', { ids: [id] });
  // El atacante (o una pestaña antigua) reutiliza la URL de subida aún vigente
  assert.equal((await env.s3Put(c.body.pdf.url, pdf, c.body.pdf.headers)).status, 200, 'S3 acepta el PUT… pero en staging/');
  assert.equal((await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 404);
  assert.equal(env.s3.keys(`library/${owner.sub}/`).length, 0, 'nada vuelve a library/');
  assert.equal((await lib(env, t)).volumes.length, 0);
  assert.equal((await env.call(t, 'GET', `/v1/volumes/${id}/download`)).status, 404);
});

test('borrado concurrente con una cancelación: la confirmación no deja nada en library/', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const pdf = fakePdf(9000);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: pdf.length, sha256: sha256hex(pdf) } });
  await env.s3Put(c.body.pdf.url, pdf, c.body.pdf.headers);
  // La copia a library/ está en curso cuando el usuario cancela
  env.s3.failNext('copy', null, () => true, 0);
  const done = env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`);
  const cancel = env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/cancel`);
  const [r1] = await Promise.all([done, cancel]);
  const l = await lib(env, t);
  if (r1.status === 200) assert.equal(l.volumes.length, 1);
  else { assert.equal(l.volumes.length, 0); assert.equal(env.s3.keys('library/').length, 0); }
  assert.equal(l.quota.reserved, 0); invariant(l.quota);
});

test('recuperación: un fallo de S3 a mitad del borrado se reanuda y la cuota se libera una sola vez', async () => {
  const { env, tok, owner, advance } = setup();
  const t = tok(owner);
  const id = (await env.uploadPdf(t, fakePdf(8000), { cover: fakeJpeg() })).body.volumeId;
  env.s3.failNext('delete');
  const r = await env.call(t, 'POST', '/v1/volumes/delete', { ids: [id] });
  assert.equal(r.status, 500);
  let l = await lib(env, t);
  assert.equal(l.volumes.length, 0, 'en borrado: ya no se muestra');
  assert.ok(l.quota.used > 0, 'la cuota aún no se libera (los archivos siguen en S3)');
  assert.equal((await env.call(t, 'GET', `/v1/volumes/${id}/download`)).status, 404, 'ni se puede descargar');
  advance(61_000);
  l = await lib(env, t); // reanuda los borrados interrumpidos (token aún vigente)
  assert.equal(l.quota.used, 0);
  assert.equal(env.s3.keys('library/').length, 0);
  invariant(l.quota);
});

test('recuperación: fallo al copiar o al escribir el estado no deja archivos ni reservas', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  env.s3.failNext('copy');
  const r1 = await env.uploadPdf(t, fakePdf(5000));
  assert.equal(r1.status, 500);
  const pdf = fakePdf(6000, 3);
  const c = await env.call(t, 'POST', '/v1/uploads', { fileName: 'a.pdf', series: 'A', volumeNumber: 1, pdf: { size: pdf.length, sha256: sha256hex(pdf) } });
  await env.s3Put(c.body.pdf.url, pdf, c.body.pdf.headers);
  env.s3.failNext('put', undefined, (k) => k.startsWith('state/'));
  assert.equal((await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 500);
  assert.equal(env.s3.keys('library/').length, 0, 'lo copiado sin confirmar se borra');
  // El reintento funciona
  assert.equal((await env.call(t, 'POST', `/v1/uploads/${c.body.uploadId}/complete`)).status, 404);
  assert.equal((await env.uploadPdf(t, pdf)).status, 200);
});

test('reconciliación: borra objetos huérfanos antiguos y respeta los referenciados y recientes', async () => {
  const { env, tok, owner, advance } = setup();
  const t = tok(owner);
  await env.uploadPdf(t, fakePdf(4000));
  await env.s3.putObject(`library/${owner.sub}/huerfano/pdf-x.pdf`, fakePdf(100));
  advance(16 * 60_000);
  await env.s3.putObject(`library/${owner.sub}/reciente/pdf-y.pdf`, fakePdf(100));
  const r = await env.call(tok(owner), 'POST', '/v1/reconcile');
  assert.equal(r.body.removed, 1);
  assert.equal(env.s3.keys(`library/${owner.sub}/`).length, 2);
});

// ======================================================= ORGANIZACIÓN
test('organización: cambiar manga y tomo; la biblioteca sale ordenada por manga y número', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const a = (await env.uploadPdf(t, fakePdf(3000, 1), { series: 'Zeta', volumeNumber: 2, fileName: 'z2.pdf' })).body.volumeId;
  await env.uploadPdf(t, fakePdf(3000, 2), { series: 'Alfa', volumeNumber: 1, fileName: 'a1.pdf' });
  await env.uploadPdf(t, fakePdf(3000, 3), { series: 'Zeta', volumeNumber: 1, fileName: 'z1.pdf' });
  assert.equal((await env.call(t, 'POST', `/v1/volumes/${a}/meta`, { series: 'Alfa', volumeNumber: 2, title: 'Edición especial' })).status, 200);
  const l = await lib(env, t);
  assert.deepEqual(l.volumes.map((v) => `${v.series} ${v.volumeNumber}`), ['Alfa 1', 'Alfa 2', 'Zeta 1']);
  assert.equal(l.volumes[1].title, 'Edición especial');
  assert.equal((await env.call(t, 'POST', `/v1/volumes/${a}/meta`, { series: '', volumeNumber: 1 })).status, 400);
});

test('estado en S3: escrituras condicionales evitan perder cambios simultáneos', async () => {
  const { env, tok, owner } = setup();
  const t = tok(owner);
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await env.uploadPdf(t, fakePdf(2000, i + 1), { fileName: `v${i}.pdf`, volumeNumber: i })).body.volumeId);
  // 6 ediciones simultáneas de tomos distintos: ninguna se pierde
  await Promise.all(ids.map((id, i) => env.call(t, 'POST', `/v1/volumes/${id}/meta`, { series: `Serie ${i}`, volumeNumber: i })));
  const l = await lib(env, t);
  assert.deepEqual(l.volumes.map((v) => v.series).sort(), ids.map((_, i) => `Serie ${i}`).sort());
});

test('seguimiento: marcar leídos (uno o varios), desmarcar y fecha de la última descarga', async () => {
  const { env, tok, owner, other, advance, now } = setup();
  let t = tok(owner);
  const ids = [];
  for (let i = 1; i <= 3; i++) ids.push((await env.uploadPdf(t, fakePdf(5000 + i, i), { fileName: `S ${i}.pdf`, series: 'S', volumeNumber: i })).body.volumeId);
  const byId = async () => Object.fromEntries((await lib(env, (t = tok(owner)))).volumes.map((v) => [v.id, v]));
  let v = await byId();
  assert.ok(ids.every((id) => v[id].readAt === null && v[id].downloadedAt === null), 'nuevo: ni leído ni descargado');

  // Varios a la vez
  advance(60_000);
  const r = await env.call(t, 'POST', '/v1/volumes/read', { ids: [ids[0], ids[1]], read: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed.sort(), [ids[0], ids[1]].sort());
  v = await byId();
  assert.equal(v[ids[0]].readAt, now()); assert.equal(v[ids[1]].readAt, now()); assert.equal(v[ids[2]].readAt, null);
  // Repetir no cambia la fecha (idempotente)
  advance(60_000);
  assert.deepEqual((await env.call(t, 'POST', '/v1/volumes/read', { ids: [ids[0]], read: true })).body.changed, []);
  assert.equal((await byId())[ids[0]].readAt, now() - 60_000);
  // Desmarcar
  await env.call(t, 'POST', '/v1/volumes/read', { ids: [ids[1]], read: false });
  assert.equal((await byId())[ids[1]].readAt, null);
  // Editar manga/tomo conserva la marca
  await env.call(t, 'POST', `/v1/volumes/${ids[0]}/meta`, { series: 'Otra', volumeNumber: 9 });
  assert.ok((await byId())[ids[0]].readAt);

  // Descarga: se anota la fecha (y se actualiza en cada descarga)
  advance(3_600_000);
  t = tok(owner);
  const d1 = await env.call(t, 'GET', `/v1/volumes/${ids[2]}/download`);
  assert.equal(d1.body.downloadedAt, now());
  assert.equal((await byId())[ids[2]].downloadedAt, now());
  advance(86_400_000);
  t = tok(owner);
  await env.call(t, 'GET', `/v1/volumes/${ids[2]}/download`);
  assert.equal((await byId())[ids[2]].downloadedAt, now());
  assert.equal((await byId())[ids[0]].downloadedAt, null);

  // Otra cuenta no puede marcar mis tomos (sus ids no existen en su biblioteca) ni ver mis marcas
  const o = tok(other);
  assert.deepEqual((await env.call(o, 'POST', '/v1/volumes/read', { ids: [ids[2]], read: true })).body.changed, []);
  assert.equal((await byId())[ids[2]].readAt, null);
  assert.equal((await env.call(o, 'GET', `/v1/volumes/${ids[2]}/download`)).status, 404);
  assert.equal((await byId())[ids[2]].downloadedAt, now(), 'un intento ajeno no cambia la fecha');

  // Entradas no válidas
  for (const body of [{ ids: [ids[0]] }, { ids: [ids[0]], read: 'si' }, { ids: [], read: true }, { ids: ['../x'], read: true }]) {
    assert.equal((await env.call(t, 'POST', '/v1/volumes/read', body)).status, 400, JSON.stringify(body));
  }
  // Las marcas no ocupan cuota
  const q = (await lib(env, t)).quota;
  assert.equal(q.used, (await lib(env, t)).volumes.reduce((a, x) => a + x.size, 0));
});

test('estado del manga: completo / en curso / pausado, por nombre sin tildes ni mayúsculas', async () => {
  const { env, tok, owner, other } = setup();
  const t = tok(owner);
  await env.uploadPdf(t, fakePdf(5000, 1), { fileName: 'Café 1.pdf', series: 'El Café', volumeNumber: 1 });
  const set = (series, status, tk = t) => env.call(tk, 'POST', '/v1/series/status', { series, status });
  assert.equal((await set('el cafe', 'complete')).status, 200, 'misma clave que el navegador');
  assert.deepEqual((await lib(env, t)).series, { 'el cafe': { status: 'complete' } });
  assert.equal((await set('El Café', 'paused')).body.status, 'paused');
  assert.equal((await lib(env, t)).series['el cafe'].status, 'paused');
  assert.equal((await set('El Café', null)).status, 200);
  assert.deepEqual((await lib(env, t)).series, {});
  assert.equal((await set('No existe', 'complete')).status, 404);
  for (const st of ['done', '', 1, undefined]) assert.equal((await set('El Café', st)).status, 400, String(st));
  assert.equal((await env.call(t, 'POST', '/v1/series/status', { status: 'complete' })).status, 400);
  // Otra cuenta no puede tocar mis mangas (no existen en su biblioteca)
  assert.equal((await set('El Café', 'complete', tok(other))).status, 404);
});

test('cambiar portada: URL de lectura sin descarga anotada, JPEG verificado, cuota y borrado de la anterior', async () => {
  const { env, tok, owner, other } = setup();
  const t = tok(owner);
  const pdf = fakePdf(9000, 2);
  const id = (await env.uploadPdf(t, pdf, { cover: fakeJpeg(3000, 1) })).body.volumeId;
  const v0 = (await lib(env, t)).volumes[0];
  const oldKey = env.s3.keys('library/').find((k) => k.includes('/cover-'));

  // Lectura para elegir página: devuelve el PDF, no anota descarga
  const src = await env.call(t, 'GET', `/v1/volumes/${id}/source`);
  assert.equal(src.status, 200);
  assert.equal(src.body.size, pdf.length);
  const got = await env.s3Get(src.body.url);
  assert.equal(sha256hex(got.body), sha256hex(pdf));
  assert.equal(got.headers['content-disposition'], null, 'sin «descargar como archivo»');
  assert.equal((await lib(env, t)).volumes[0].downloadedAt, null);

  // Portada nueva
  const jpg = fakeJpeg(5000, 7);
  const spec = { size: jpg.length, sha256: sha256hex(jpg) };
  const c = await env.call(t, 'POST', `/v1/volumes/${id}/cover`, spec);
  assert.equal(c.status, 200);
  assert.equal((await env.call(t, 'POST', `/v1/volumes/${id}/cover/${c.body.coverId}/complete`, spec)).body.error, 'NotUploaded');
  assert.equal((await env.s3Put(c.body.put.url, jpg, c.body.put.headers)).status, 200);
  const done = await env.call(t, 'POST', `/v1/volumes/${id}/cover/${c.body.coverId}/complete`, spec);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const v1 = (await lib(env, t)).volumes[0];
  assert.notEqual(v1.coverUrl, v0.coverUrl);
  assert.equal(sha256hex((await env.s3Get(v1.coverUrl)).body), spec.sha256);
  assert.ok(!env.s3.keys('library/').includes(oldKey), 'la portada anterior se borra');
  assert.equal(env.s3.keys('staging/').length, 0, 'no queda nada en staging');
  assert.equal((await lib(env, t)).quota.used, pdf.length + jpg.length, 'la cuota cuenta la portada nueva, no la vieja');
  // Repetir la confirmación es inofensivo
  assert.notEqual((await env.call(t, 'POST', `/v1/volumes/${id}/cover/${c.body.coverId}/complete`, spec)).status, 500);

  // Un archivo que no es JPEG se rechaza y no cambia nada
  const fake = fakePdf(4000, 3);
  const fspec = { size: fake.length, sha256: sha256hex(fake) };
  const c2 = await env.call(t, 'POST', `/v1/volumes/${id}/cover`, fspec);
  await env.s3Put(c2.body.put.url, fake, c2.body.put.headers);
  const bad = await env.call(t, 'POST', `/v1/volumes/${id}/cover/${c2.body.coverId}/complete`, fspec);
  assert.equal(bad.status, 422); assert.equal(bad.body.error, 'BadFormat');
  assert.equal(sha256hex((await env.s3Get((await lib(env, t)).volumes[0].coverUrl)).body), spec.sha256);
  assert.equal(env.s3.keys('staging/').length, 0);

  // Demasiado grande, otra cuenta o tomo inexistente
  assert.equal((await env.call(t, 'POST', `/v1/volumes/${id}/cover`, { size: 3 * 1024 ** 2, sha256: spec.sha256 })).status, 400);
  const o = tok(other);
  assert.equal((await env.call(o, 'GET', `/v1/volumes/${id}/source`)).status, 404);
  assert.equal((await env.call(o, 'POST', `/v1/volumes/${id}/cover`, spec)).status, 404);
  assert.equal((await env.call(o, 'POST', `/v1/volumes/${id}/cover/${c.body.coverId}/complete`, spec)).status, 409, 'su staging no tiene esa portada');
  assert.equal(sha256hex((await env.s3Get((await lib(env, t)).volumes[0].coverUrl)).body), spec.sha256);

  // Si el tomo se borra, su portada nueva también
  await env.call(t, 'POST', '/v1/volumes/delete', { ids: [id] });
  assert.equal(env.s3.keys('library/').length, 0);
});

test('Content-Disposition seguro para cualquier nombre de archivo', () => {
  assert.equal(contentDisposition('a"b\\c.pdf'), `attachment; filename="a_b_c.pdf"; filename*=UTF-8''a%22b%5Cc.pdf`);
  assert.match(contentDisposition('日本語.pdf'), /^attachment; filename="\.pdf"; filename\*=UTF-8''%E6%97%A5/);
});
