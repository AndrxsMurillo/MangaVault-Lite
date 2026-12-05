/**
 * Monta el backend REAL de Lite (handler + servicio) sobre S3 y Cognito simulados.
 * Lo usan las pruebas del backend y el servidor de simulación para el navegador.
 */
import { createHash } from 'node:crypto';
import { createHandler } from '../src/handler.mjs';
import { LiteService } from '../src/core/service.mjs';
import { JwksCache } from '../src/auth/jwt.mjs';
import { verifyPresigned } from '../src/core/sigv4.mjs';
import { FakeS3 } from './fakeS3.mjs';
import { FakeCognito } from './fakeCognito.mjs';

export const TEST_CREDS = { accessKeyId: 'ASIASIMULADO000000', secretAccessKey: 'clave-simulada-solo-para-pruebas', sessionToken: 'token-de-sesion-simulado' };
export const BUCKET = 'mv-library';

export function createTestEnv({
  limitBytes = 5 * 1024 ** 3, uploadTtl = 900, downloadTtl = 300, versioning = false,
  s3Endpoint = { protocol: 'http:', host: 's3.simulado.local', pathStyle: true },
  issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_SIMULADO', clientId = 'cliente-simulado',
  now = () => Date.now(), requiredGroup = 'owner', allowedOrigin = null, reservationGrace = 3600,
} = {}) {
  const s3 = new FakeS3({ versioning, now });
  const cognito = new FakeCognito({ issuer, clientId, now });
  const service = new LiteService({
    s3, bucket: BUCKET, region: 'us-east-1', credentials: () => TEST_CREDS, s3Endpoint,
    limitBytes, uploadTtl, downloadTtl, now, reservationGrace, stateOptions: { sleep: () => new Promise((r) => setImmediate(r)) },
  });
  const jwks = new JwksCache('memoria://jwks', { fetchFn: async () => ({ ok: true, json: async () => cognito.jwks() }) });
  const handler = createHandler({ service, auth: { issuer, clientId, requiredGroup, jwks, now }, allowedOrigin, log: { info() {}, error() {} } });

  /** Llamada a la API (evento de Function URL v2.0). */
  async function call(token, method, path, body, extraHeaders = {}) {
    const res = await handler({
      rawPath: path, requestContext: { http: { method, path } },
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
  }

  const keyOf = (u) => decodeURIComponent(u.pathname).replace(new RegExp(`^/${BUCKET}/`), '');
  const verify = (method, u, headers, at) => verifyPresigned({
    method, host: u.host, path: decodeURIComponent(u.pathname), query: Object.fromEntries(u.searchParams), headers,
    secretFor: (id) => (id === TEST_CREDS.accessKeyId ? TEST_CREDS.secretAccessKey : null), now: at,
  });

  /** PUT a una URL prefirmada, con las mismas comprobaciones que S3. */
  async function s3Put(url, body, headers = {}, { now: at = new Date(now()) } = {}) {
    const u = new URL(url);
    const buf = Buffer.from(body);
    const h = { 'content-length': String(buf.length), ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
    const v = verify('PUT', u, h, at);
    if (!v.ok) return { status: 403, reason: v.reason };
    try {
      await s3.putObject(keyOf(u), buf, { contentType: h['content-type'], checksumSha256: h['x-amz-checksum-sha256'] });
      return { status: 200 };
    } catch (e) { return { status: e.status ?? 500, reason: e.name }; }
  }

  /** GET a una URL prefirmada o sin firmar (sin firma → 403, como un bucket privado). */
  async function s3Get(url, { now: at = new Date(now()) } = {}) {
    const u = new URL(url);
    if (!u.searchParams.has('X-Amz-Signature')) return { status: 403, reason: 'AccessDenied' };
    const v = verify('GET', u, {}, at);
    if (!v.ok) return { status: 403, reason: v.reason };
    const head = await s3.head(keyOf(u));
    if (!head) return { status: 404 };
    return {
      status: 200, body: await s3.getRange(keyOf(u), 0, head.size - 1),
      headers: { 'content-disposition': u.searchParams.get('response-content-disposition'), 'content-type': u.searchParams.get('response-content-type') ?? head.contentType },
    };
  }

  /** Sube un PDF completo por la API, como lo hace el navegador. */
  async function uploadPdf(token, pdf, { series = 'Manga de prueba', volumeNumber = 1, fileName = 'Manga de prueba Vol 01.pdf', cover = null } = {}) {
    const c = await call(token, 'POST', '/v1/uploads', {
      fileName, series, volumeNumber,
      pdf: { size: pdf.length, sha256: sha256hex(pdf) },
      cover: cover ? { size: cover.length, sha256: sha256hex(cover) } : undefined,
    });
    if (c.status !== 200) return c;
    const p = await s3Put(c.body.pdf.url, pdf, c.body.pdf.headers);
    if (p.status !== 200) return { status: p.status, body: p };
    if (cover) await s3Put(c.body.cover.url, cover, c.body.cover.headers);
    const done = await call(token, 'POST', `/v1/uploads/${c.body.uploadId}/complete`);
    return { ...done, created: c.body };
  }

  return { s3, cognito, service, handler, call, s3Put, s3Get, uploadPdf };
}

export const sha256hex = (b) => createHash('sha256').update(b).digest('hex');

/** PDF sintético mínimo de `size` bytes (cabecera %PDF- + relleno determinista). */
export function fakePdf(size = 4096, seed = 1) {
  const buf = Buffer.alloc(size);
  buf.write('%PDF-1.4\n', 0);
  for (let i = 9; i < size; i++) buf[i] = (i * 31 + seed * 7) % 251;
  return buf;
}
export function fakeJpeg(size = 2048, seed = 1) {
  const buf = Buffer.alloc(size, seed);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff;
  return buf;
}
