import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { presign, verifyPresigned, hexToBase64 } from '../src/core/sigv4.mjs';

const EXAMPLE = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };

test('SigV4: vector oficial de la documentación de S3 (URL prefirmada GET)', () => {
  const r = presign({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', expires: 86400, region: 'us-east-1', credentials: EXAMPLE, now: new Date(Date.UTC(2013, 4, 24)) });
  assert.equal(r.signature, 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  assert.match(r.url, /X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request/);
});

test('SigV4: coincide con la librería independiente aws4 (PUT con cabeceras firmadas y token de sesión)', (t) => {
  let aws4;
  try { aws4 = createRequire('/opt/npm-tools/node_modules/')('aws4'); } catch { return t.skip('aws4 no disponible'); }
  const creds = { ...EXAMPLE, sessionToken: 'TOKEN/de+sesion=' };
  const now = new Date(Date.UTC(2026, 11, 2, 12, 30, 0));
  const headers = { 'content-length': '12345', 'content-type': 'application/pdf', 'x-amz-checksum-sha256': hexToBase64('ab'.repeat(32)) };
  const mine = presign({ method: 'PUT', host: 'mv-library.s3.us-east-1.amazonaws.com', path: '/staging/sub-1/up 1.pdf', headers, expires: 300, region: 'us-east-1', credentials: creds, now });
  // aws4 firma con la hora del sistema: se fija Date para que coincida.
  const RealDate = Date;
  globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [now.getTime()])); } static now() { return now.getTime(); } };
  let theirs;
  try {
    theirs = aws4.sign({
      host: 'mv-library.s3.us-east-1.amazonaws.com', path: `/staging/sub-1/up%201.pdf?X-Amz-Expires=300`, service: 's3', region: 'us-east-1',
      method: 'PUT', headers: { 'Content-Length': '12345', 'Content-Type': 'application/pdf', 'X-Amz-Checksum-Sha256': headers['x-amz-checksum-sha256'] },
      signQuery: true,
    }, creds);
  } finally { globalThis.Date = RealDate; }
  const sig = new URLSearchParams(theirs.path.split('?')[1]).get('X-Amz-Signature');
  assert.equal(mine.signature, sig);
});

test('SigV4: verificación del simulador acepta la URL y rechaza manipulaciones y caducidad', () => {
  const now = new Date(Date.UTC(2026, 11, 2));
  const r = presign({ method: 'PUT', host: 's3.local', path: '/b/k.pdf', headers: { 'content-length': 10 }, expires: 60, region: 'us-east-1', credentials: EXAMPLE, now });
  const u = new URL(r.url);
  const base = { method: 'PUT', host: 's3.local', path: '/b/k.pdf', query: Object.fromEntries(u.searchParams), secretFor: (id) => (id === EXAMPLE.accessKeyId ? EXAMPLE.secretAccessKey : null) };
  assert.equal(verifyPresigned({ ...base, headers: { 'content-length': '10' }, now }).ok, true);
  assert.equal(verifyPresigned({ ...base, headers: { 'content-length': '11' }, now }).reason, 'SignatureDoesNotMatch');
  assert.equal(verifyPresigned({ ...base, path: '/b/otra.pdf', headers: { 'content-length': '10' }, now }).reason, 'SignatureDoesNotMatch');
  assert.match(verifyPresigned({ ...base, headers: { 'content-length': '10' }, now: new Date(now.getTime() + 61_000) }).reason, /expired/);
  assert.equal(verifyPresigned({ ...base, method: 'GET', headers: { 'content-length': '10' }, now }).reason, 'SignatureDoesNotMatch');
});
