import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Sha256, digestBlob, sha256Hex } from '../../js/core/hash.js';
import { formatBytes, normalize, parseFileName, seriesKey, debounce } from '../../js/core/utils.js';
import { groupSeries, search, planUploads, volumeLabel, featuredSeries } from '../../js/core/library.js';
import { validateAppConfig } from '../../js/core/appConfig.js';

const node = (d) => createHash('sha256').update(d).digest('hex');

// ---------------------------------------------------------------- SHA-256 (duplicados e integridad)
test('SHA-256: vectores oficiales (FIPS 180-2)', () => {
  assert.equal(sha256Hex(new TextEncoder().encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
});

test('SHA-256 incremental coincide con Node en bordes de bloque y troceado aleatorio', () => {
  for (const n of [1, 55, 56, 63, 64, 65, 119, 120, 128, 4097, 100003]) {
    const d = randomBytes(n);
    const s = new Sha256();
    for (let i = 0; i < n;) { const k = 1 + Math.floor(Math.random() * 97); s.update(d.subarray(i, i + k)); i += k; }
    assert.equal(s.hex(), node(d), `n=${n}`);
  }
});

test('digestBlob procesa por trozos de 4 MB (memoria constante)', async () => {
  const d = randomBytes(9 * 1024 * 1024 + 123);
  let calls = 0;
  const r = await digestBlob(new Blob([d]), () => calls++);
  assert.equal(r.sha256, node(d));
  assert.equal(r.size, d.length);
  assert.equal(calls, 3);
});

// ---------------------------------------------------------------- utilidades
test('formatBytes y normalize', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(normalize('  Capítulo_Ñandú-Ácido  '), 'capitulo nandu acido');
  assert.equal(seriesKey('Estrellas del Café'), seriesKey('estrellas DEL cafe'));
});

test('parseFileName deduce manga y tomo del nombre del archivo', () => {
  const cases = [
    ['Demo Ronin Vol 01.pdf', 'Demo Ronin', 1],
    ['estrellas_del_cafe_tomo_1.pdf', 'Estrellas Del Cafe', 1],
    ['Mi Manga - Tomo 3.pdf', 'Mi Manga', 3],
    ['Mi Manga v05.pdf', 'Mi Manga', 5],
    ['Mi Manga Volumen 7 (2024).pdf', 'Mi Manga', 7],
    ['[Grupo] Mi Manga 12.pdf', 'Mi Manga', 12],
    ['Historia.PDF', 'Historia', 1],
  ];
  for (const [file, series, volume] of cases) assert.deepEqual(parseFileName(file), { series, volume }, file);
});

test('debounce agrupa llamadas', async () => {
  let n = 0;
  const f = debounce(() => n++, 10);
  f(); f(); f();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(n, 1);
});

// ---------------------------------------------------------------- organización y búsqueda
const V = (id, series, n, extra = {}) => ({ id, series, volumeNumber: n, fileName: `${series} ${n}.pdf`, size: 100 * n, sha256: id.padEnd(64, '0'), createdAt: n, coverUrl: null, ...extra });
const vols = [V('a', 'Zeta', 2), V('b', 'Alfa', 1, { coverUrl: 'c1' }), V('c', 'zeta', 1, { title: 'El comienzo' }), V('d', 'Álfa', 10)];

test('groupSeries agrupa por manga (sin tildes/mayúsculas) y ordena tomos', () => {
  const g = groupSeries(vols);
  assert.deepEqual(g.map((s) => s.volumes.map((v) => v.id)), [['b', 'd'], ['c', 'a']]);
  assert.equal(g[0].size, 1100);
  assert.equal(g[0].cover, 'c1');
  assert.equal(volumeLabel({ volumeNumber: 2.5 }), 'Tomo 2,5');
});

test('búsqueda instantánea: varias palabras, sin tildes, por título, archivo o número', () => {
  assert.deepEqual(search(vols, 'alfa').map((v) => v.id), ['b', 'd']);
  assert.deepEqual(search(vols, 'ZETA tomo 1').map((v) => v.id), ['c']);
  assert.deepEqual(search(vols, 'comienzo').map((v) => v.id), ['c']);
  assert.equal(search(vols, '   ').length, 4);
  assert.equal(search(vols, 'inexistente').length, 0);
  const many = Array.from({ length: 5000 }, (_, i) => V(`x${i}`, `Serie ${i % 300}`, i));
  const t0 = performance.now();
  search(many, 'serie 42 tomo');
  assert.ok(performance.now() - t0 < 50, 'menos de 50 ms con 5.000 tomos');
});

test('planUploads detecta duplicados (biblioteca y lote) y falta de espacio', () => {
  const plan = planUploads([
    { sha256: vols[0].sha256, size: 10 },
    { sha256: 'n1', size: 60 },
    { sha256: 'n1', size: 60 },
    { sha256: 'n2', size: 50 },
  ], vols, 100);
  assert.deepEqual(plan.map((p) => p.status), ['duplicate', 'ok', 'duplicate-batch', 'no-space']);
  assert.equal(plan[0].duplicateOf.id, 'a');
});

// ---------------------------------------------------------------- configuración pública
test('app-config: exige HTTPS, rechaza secretos y no configurada → null', () => {
  const ok = { mode: 'remote', apiUrl: 'https://x.lambda-url.eu-west-1.on.aws/', cognito: { domain: 'https://d.auth.eu-west-1.amazoncognito.com', clientId: 'abc123', redirectUri: 'https://d1.cloudfront.net/' } };
  assert.equal(validateAppConfig(ok).apiUrl, 'https://x.lambda-url.eu-west-1.on.aws');
  assert.throws(() => validateAppConfig({ ...ok, apiUrl: 'http://evil.example' }), /HTTPS/);
  assert.throws(() => validateAppConfig({ ...ok, cognito: { ...ok.cognito, clientSecret: 's' } }), /secreto/);
  assert.equal(validateAppConfig({ mode: 'not-configured' }), null);
});

test('seguimiento: filtro leídos/no leídos, progreso por manga y fecha corta', async () => {
  const { groupSeries, filterRead, filterSeries } = await import('../../js/core/library.js');
  const { shortDate } = await import('../../js/core/utils.js');
  const v = (id, series, n, readAt = null) => ({ id, series, volumeNumber: n, fileName: `${series} ${n}.pdf`, size: 10, readAt });
  const vols = [v('a', 'Uno', 1, 1), v('b', 'Uno', 2), v('c', 'Dos', 1, 5), v('d', 'Dos', 2, 6)];
  assert.deepEqual(filterRead(vols, 'read').map((x) => x.id), ['a', 'c', 'd']);
  assert.deepEqual(filterRead(vols, 'unread').map((x) => x.id), ['b']);
  assert.equal(filterRead(vols, 'all').length, 4);
  const s = groupSeries(vols);
  assert.deepEqual(s.map((x) => [x.title, x.readCount, x.volumes.length]), [['Dos', 2, 2], ['Uno', 1, 2]]);
  assert.deepEqual(filterSeries(s, 'read').map((x) => x.title), ['Dos'], 'leído = todos sus tomos leídos');
  assert.deepEqual(filterSeries(s, 'unread').map((x) => x.title), ['Uno'], 'no leído = algún tomo pendiente');
  const now = Date.UTC(2026, 11, 3, 12);
  assert.equal(shortDate(null), null);
  assert.match(shortDate(Date.UTC(2026, 11, 3, 12), now), /^3 dic$/);
  assert.match(shortDate(Date.UTC(2025, 0, 15, 12), now), /^15 ene 2025$/);
});

test('tomos que faltan: huecos entre 1 y el mayor; los especiales con decimales no cuentan', async () => {
  const { missingVolumes, missingLabel, groupSeries, statusLabel } = await import('../../js/core/library.js');
  const v = (n) => ({ id: `v${n}`, series: 'S', volumeNumber: n, fileName: `S ${n}.pdf`, size: 1 });
  const [s] = groupSeries([v(1), v(2), v(4), v(7), v(7.5)]);
  assert.deepEqual(missingVolumes(s), [3, 5, 6]);
  assert.equal(missingLabel([3, 5, 6]), '3, 5 y 6');
  assert.equal(missingLabel([3]), '3');
  assert.equal(missingLabel([1, 2, 3, 4, 5, 6, 7, 8]), '1, 2, 3, 4, 5, 6 y 2 más');
  assert.deepEqual(missingVolumes(groupSeries([v(3)])[0]), [1, 2], 'empieza en el tomo 1');
  assert.deepEqual(missingVolumes(groupSeries([v(1), v(2)])[0]), []);
  assert.deepEqual(missingVolumes(groupSeries([v(0)])[0]), [], 'tomo 0 (especial) no genera huecos');
  assert.deepEqual(missingVolumes(groupSeries([v(1), v(5000)])[0]), [], 'numeraciones absurdas no se calculan');
  assert.equal(statusLabel('complete'), 'Completo'); assert.equal(statusLabel('x'), '');
});

test('featuredSeries: el último manga leído; si no hay lecturas, el último subido', () => {
  const v = (series, n, extra = {}) => ({ id: `${series}${n}`, series, volumeNumber: n, fileName: `${series} ${n}.pdf`, size: 1, createdAt: 0, ...extra });
  assert.equal(featuredSeries([]), null);
  const sinLeer = groupSeries([v('A', 1, { createdAt: 10 }), v('B', 1, { createdAt: 30 }), v('C', 1, { createdAt: 20 })]);
  assert.deepEqual([featuredSeries(sinLeer).series.title, featuredSeries(sinLeer).reason], ['B', 'recent']);
  const leidos = groupSeries([v('A', 1, { readAt: 500 }), v('A', 2), v('B', 1, { createdAt: 900 }), v('C', 1, { readAt: 700 })]);
  assert.deepEqual([featuredSeries(leidos).series.title, featuredSeries(leidos).reason], ['C', 'read']);
});
