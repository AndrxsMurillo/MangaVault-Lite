#!/usr/bin/env node
/**
 * SIMULADOR LOCAL DE AWS para pruebas (no es parte del producto ni se despliega).
 *
 * En un único origen (http://127.0.0.1:<puerto>) sirve:
 *   /                     la app (con /app-config.json apuntando a los simuladores)
 *   /mock-cognito/...     inicio de sesión OAuth 2.0 + PKCE + TOTP, token, revoke, logout, JWKS
 *   /mock-api/v1/...      la API REAL de Lite (backend/src/handler.mjs) sobre S3 simulado
 *   /mock-s3/<bucket>/... S3 privado: sólo URLs prefirmadas válidas; SHA-256; Content-Disposition
 *   /__mock/...           control para las pruebas (estado, ajustes)
 *
 * Uso: node tests/mock-aws/server.mjs [puerto] [--upload-ttl=s] [--download-ttl=s] [--limit=bytes]
 * Sólo escucha en 127.0.0.1. Usuarios de prueba (ficticios): owner, otra, intruso.
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestEnv, TEST_CREDS } from '../../backend/testing/env.mjs';
import { verifyPresigned } from '../../backend/src/core/sigv4.mjs';
import { CognitoIdp } from './cognitoIdp.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const args = Object.fromEntries(process.argv.slice(3).map((a) => a.replace(/^--/, '').split('=')));
const PORT = Number(process.argv[2] || 8090);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const CLIENT_ID = 'mangavault-web-simulado';
const ISSUER = `${ORIGIN}/mock-cognito`;

const env = createTestEnv({
  issuer: ISSUER, clientId: CLIENT_ID,
  s3Endpoint: { protocol: 'http:', host: `127.0.0.1:${PORT}`, pathStyle: true, basePath: '/mock-s3' },
  uploadTtl: Number(args['upload-ttl'] ?? 900), downloadTtl: Number(args['download-ttl'] ?? 300),
  limitBytes: Number(args.limit ?? 5 * 1024 ** 3), allowedOrigin: ORIGIN,
});
const USER_POOL_ID = 'us-east-1_MockPool1';
// API de Cognito simulada (formulario integrado v4.7). Comparte usuarios y tokens con el flujo alojado.
const idp = new CognitoIdp({ cognito: env.cognito, userPoolId: USER_POOL_ID });
let LOGIN_MODE = args['login-mode'] === 'hosted' ? 'hosted' : 'integrated';
// Secretos TOTP fijos y públicos (sólo para pruebas locales).
const USERS = {
  owner: env.cognito.addUser('owner', 'Clave-De-Prueba-1', { groups: ['owner'], totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' }),
  otra: env.cognito.addUser('otra', 'Clave-De-Prueba-2', { groups: ['owner'], totpSecret: 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU' }),
  intruso: env.cognito.addUser('intruso', 'Clave-De-Prueba-3', { groups: [], totpSecret: 'MFRGGZDFMZTWQ2LKMFRGGZDFMZTWQ2LK' }),
  temporal: env.cognito.addUser('temporal', 'Temporal-12345-Xy', { groups: ['owner'], totpSecret: 'NBSWY3DPEB3W64TMMQQQNBSWY3DPEB3W' }),
};
for (const name of Object.keys(USERS)) idp.enroll(name, { forceChange: name === 'temporal' });
const stats = { s3GetBytes: 0, s3Gets: 0, s3Puts: 0, s3Denied: 0, apiCalls: 0 };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf' };
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };

const readBody = (req, limit = 2.2 * 1024 ** 3) => new Promise((ok, ko) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > limit) { ko(new Error('demasiado grande')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => ok(Buffer.concat(chunks)));
  req.on('error', ko);
});
const send = (res, status, body, headers = {}) => {
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, { ...SEC, 'content-type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json', ...headers });
  res.end(isBuf || typeof body === 'string' ? body : JSON.stringify(body));
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loginPage(q, error = '') {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Iniciar sesión · Cognito (simulado)</title><link rel="icon" href="/assets/favicon.svg"><style>body{font-family:system-ui;background:#0b0b10;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
form{background:#15151f;padding:28px;border-radius:14px;width:min(340px,90vw);display:grid;gap:12px;border:1px solid #2a2a3a}input{padding:10px;border-radius:8px;border:1px solid #333;background:#0f0f16;color:#eee}
button{padding:11px;border:0;border-radius:8px;background:#8b5cf6;color:#fff;font-weight:700}.err{color:#f87171}.m{color:#9090a6;font-size:.85rem}</style></head><body>
<form method="post" action="/mock-cognito/oauth2/authorize" id="login">
<h1 style="margin:0;font-size:1.2rem">MangaVault · inicio de sesión</h1>
<p class="m">Cognito SIMULADO para pruebas locales. El registro público está desactivado.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
${['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'response_type'].map((k) => `<input type="hidden" name="${k}" value="${esc(q.get(k))}">`).join('')}
<label>Usuario<br><input name="username" id="username" autocomplete="username" required></label>
<label>Contraseña<br><input name="password" id="password" type="password" autocomplete="current-password" required></label>
<label>Código de verificación (MFA)<br><input name="totp" id="totp" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required></label>
<button type="submit" id="signin">Iniciar sesión</button></form></body></html>`;
}

async function cognito(req, res, url) {
  const p = url.pathname.replace('/mock-cognito', '');
  if (p === '/.well-known/jwks.json') return send(res, 200, env.cognito.jwks());
  if (p === '/signup' || p === '/oauth2/signup') return send(res, 404, 'Registro público desactivado');
  if (p === '/oauth2/authorize' && req.method === 'GET') {
    if (url.searchParams.get('client_id') !== CLIENT_ID) return send(res, 400, 'cliente no válido');
    return send(res, 200, loginPage(url.searchParams));
  }
  if (p === '/oauth2/authorize' && req.method === 'POST') {
    const f = new URLSearchParams((await readBody(req, 10_000)).toString());
    const r = env.cognito.authenticate(f.get('username'), f.get('password'), f.get('totp'));
    if (r.error) return send(res, 200, loginPage(f, r.error));
    const redirectUri = f.get('redirect_uri');
    if (!redirectUri?.startsWith(`${ORIGIN}/`)) return send(res, 400, 'redirect_uri no permitida');
    try {
      const code = env.cognito.createCode(r.user, { challenge: f.get('code_challenge'), method: f.get('code_challenge_method'), redirectUri, clientId: f.get('client_id') });
      const to = new URL(redirectUri);
      to.searchParams.set('code', code);
      to.searchParams.set('state', f.get('state') ?? '');
      res.writeHead(302, { ...SEC, location: to.toString() });
      return res.end();
    } catch (e) { return send(res, 400, esc(e.message)); }
  }
  if (p === '/oauth2/token' && req.method === 'POST') {
    const f = new URLSearchParams((await readBody(req, 10_000)).toString());
    stats[`grant_${f.get('grant_type')}`] = (stats[`grant_${f.get('grant_type')}`] ?? 0) + 1;
    const r = f.get('grant_type') === 'authorization_code'
      ? env.cognito.exchangeCode({ code: f.get('code'), verifier: f.get('code_verifier'), redirectUri: f.get('redirect_uri'), clientId: f.get('client_id') })
      : f.get('grant_type') === 'refresh_token'
        ? env.cognito.refreshTokens({ refreshToken: f.get('refresh_token'), clientId: f.get('client_id') })
        : { status: 400, body: { error: 'unsupported_grant_type' } };
    return send(res, r.status, r.body, { 'cache-control': 'no-store' });
  }
  if (p === '/oauth2/revoke' && req.method === 'POST') {
    const f = new URLSearchParams((await readBody(req, 10_000)).toString());
    const r = env.cognito.revoke({ token: f.get('token'), clientId: f.get('client_id') });
    env.cognito.events.push(['revoke', r.status]);
    return send(res, r.status, r.body);
  }
  if (p === '/logout') {
    const to = url.searchParams.get('logout_uri') ?? '/';
    if (!to.startsWith(`${ORIGIN}/`)) return send(res, 400, 'logout_uri no permitida');
    env.cognito.events.push(['logout']);
    res.writeHead(302, { ...SEC, location: to });
    return res.end();
  }
  return send(res, 404, { error: 'NotFound' });
}

async function api(req, res, url) {
  stats.apiCalls++;
  const body = ['POST', 'PUT'].includes(req.method) ? (await readBody(req, 512 * 1024)).toString('utf8') : undefined;
  const r = await env.handler({
    rawPath: url.pathname.replace('/mock-api', ''), rawQueryString: url.search.slice(1),
    requestContext: { http: { method: req.method, path: url.pathname.replace('/mock-api', '') } },
    headers: req.headers, body,
  });
  res.writeHead(r.statusCode, { ...SEC, ...r.headers });
  res.end(r.body ?? '');
}

async function s3(req, res, url) {
  const path = decodeURIComponent(url.pathname);
  const key = path.replace(/^\/mock-s3\/mv-library\//, '');
  const h = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const v = verifyPresigned({
    method: req.method === 'HEAD' ? 'HEAD' : req.method, host: h.host, path, query: Object.fromEntries(url.searchParams), headers: h,
    secretFor: (id) => (id === TEST_CREDS.accessKeyId ? TEST_CREDS.secretAccessKey : null),
  });
  const xml = (code, msg) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${esc(msg)}</Message></Error>`;
  // Bucket privado: sin una firma válida (o caducada) → 403, como S3 con bloqueo de acceso público.
  if (!v.ok) { stats.s3Denied++; return send(res, 403, xml('AccessDenied', v.reason), { 'content-type': 'application/xml' }); }
  if (req.method === 'PUT') {
    const buf = await readBody(req);
    try {
      await env.s3.putObject(key, buf, { contentType: h['content-type'], checksumSha256: h['x-amz-checksum-sha256'] });
      stats.s3Puts++;
      return send(res, 200, '', { etag: '"simulado"' });
    } catch (e) { return send(res, e.status ?? 500, xml(e.name, e.message), { 'content-type': 'application/xml' }); }
  }
  const head = await env.s3.head(key);
  if (!head) return send(res, 404, xml('NoSuchKey', 'No existe'), { 'content-type': 'application/xml' });
  const extra = {};
  for (const [q, hdr] of [['response-content-type', 'content-type'], ['response-content-disposition', 'content-disposition'], ['response-cache-control', 'cache-control']]) {
    if (url.searchParams.has(q)) extra[hdr] = url.searchParams.get(q);
  }
  // Lecturas por rangos (Range: bytes=a-b), como S3: 206 + Content-Range.
  const m = /^bytes=(\d+)-(\d*)$/.exec(h.range ?? '');
  if (m && req.method !== 'HEAD') {
    const start = Number(m[1]);
    const end = Math.min(head.size - 1, m[2] ? Number(m[2]) : head.size - 1);
    if (start > end) return send(res, 416, xml('InvalidRange', 'Rango no válido'), { 'content-type': 'application/xml', 'content-range': `bytes */${head.size}` });
    const part = await env.s3.getRange(key, start, end);
    stats.s3Gets++; stats.s3GetBytes += part.length;
    return send(res, 206, part, { 'content-type': head.contentType, ...extra, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${head.size}`, 'accept-ranges': 'bytes' });
  }
  const all = req.method === 'HEAD' ? Buffer.alloc(0) : await env.s3.getRange(key, 0, head.size - 1);
  stats.s3Gets++; stats.s3GetBytes += all.length;
  return send(res, 200, all, { 'content-type': head.contentType, ...extra, 'content-length': String(head.size), 'accept-ranges': 'bytes' });
}

/** API pública de Cognito simulada (protocolo JSON 1.1, X-Amz-Target), con CORS como la real. */
async function cognitoIdp(req, res) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,x-amz-target,x-amz-user-agent', 'access-control-allow-methods': 'POST' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (idp.down) { req.socket.destroy(); return; }            // simula «sin conexión»
  if (req.method !== 'POST') return send(res, 405, { __type: 'MethodNotAllowed' }, cors);
  let body = {};
  try { body = JSON.parse((await readBody(req, 64_000)).toString() || '{}'); } catch { return send(res, 400, { __type: 'SerializationException' }, cors); }
  const r = idp.handle(req.headers['x-amz-target'], body);
  return send(res, r.status, r.body, { ...cors, 'content-type': 'application/x-amz-json-1.1', 'cache-control': 'no-store' });
}

async function control(req, res, url) {
  const p = url.pathname;
  if (p === '/__mock/state') {
    const states = Object.fromEntries(env.s3.keys('state/').map((k) => [k, JSON.parse(env.s3.store.get(k).at(-1).body.toString())]));
    const users = Object.fromEntries(Object.entries(USERS).map(([n, u]) => [n, { sub: u.sub, totpSecret: u.totpSecret, password: u.password }]));
    return send(res, 200, {
      stats, users,
      objects: env.s3.keys().map((k) => ({ key: k, size: env.s3.store.get(k)?.at(-1)?.body?.length ?? 0 })),
      states,
      cognitoEvents: env.cognito.events,
      idpCalls: idp.calls,
      loginMode: LOGIN_MODE,
      refreshTokens: [...env.cognito.refresh.values()].map((r) => ({ username: r.username, revoked: r.revoked })),
    });
  }
  if (p === '/__mock/config' && req.method === 'POST') {
    const c = JSON.parse((await readBody(req, 10_000)).toString() || '{}');
    if (c.downloadTtl) env.service.downloadTtl = c.downloadTtl;
    if (c.uploadTtl) env.service.uploadTtl = c.uploadTtl;
    if (c.limitBytes) env.service.limitBytes = c.limitBytes;
    if (c.orphanAge != null) env.service.orphanAgeMs = c.orphanAge * 1000;
    if (c.accessTtl) env.cognito.accessTtl = c.accessTtl;
    if (c.resetStats) for (const k of Object.keys(stats)) stats[k] = 0;
    if (c.loginMode) LOGIN_MODE = c.loginMode === 'hosted' ? 'hosted' : 'integrated';
    if (c.idpDown != null) idp.down = !!c.idpDown;
    if (c.lockScaleMs != null) idp.lockScale = c.lockScaleMs;
    if (c.resetLocks) for (const r of idp.records.values()) { r.failures = 0; r.lockedUntil = 0; }
    if (c.resetTemporal) { USERS.temporal.password = 'Temporal-12345-Xy'; idp.enroll('temporal', { forceChange: true }); }
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'NotFound' });
}

async function staticFile(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/app-config.json') {
    return send(res, 200, {
      mode: 'remote',
      region: 'us-east-1',
      apiUrl: `${ORIGIN}/mock-api`,
      cognito: { domain: `${ORIGIN}/mock-cognito`, clientId: CLIENT_ID, redirectUri: `${ORIGIN}/`, logoutUri: `${ORIGIN}/`, scopes: ['openid', 'email'],
        userPoolId: USER_POOL_ID, idpEndpoint: `${ORIGIN}/mock-cognito-idp/` },
      loginMode: LOGIN_MODE,
      simulated: true,
    }, { 'cache-control': 'no-store' });
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = normalize(join(ROOT, pathname));
  const rel = file.slice(ROOT.length + 1);
  if (!file.startsWith(ROOT + sep) || /^(tests|backend|infra|docs|node_modules)(\/|$)/.test(rel) || rel.split(sep).some((s) => s.startsWith('.'))) return send(res, 403, 'Prohibido');
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error();
    res.writeHead(200, { ...SEC, 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(await readFile(file));
  } catch { send(res, 404, 'No encontrado'); }
}

createServer(async (req, res) => {
  const url = new URL(req.url, ORIGIN);
  try {
    if (url.pathname === '/mock-cognito-idp' || url.pathname.startsWith('/mock-cognito-idp/')) return await cognitoIdp(req, res);
    if (url.pathname.startsWith('/mock-cognito/')) return await cognito(req, res, url);
    if (url.pathname.startsWith('/mock-api/')) return await api(req, res, url);
    if (url.pathname.startsWith('/mock-s3/')) return await s3(req, res, url);
    if (url.pathname.startsWith('/__mock/')) return await control(req, res, url);
    return await staticFile(req, res, url);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'MockError', message: e.message });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Simulador AWS en ${ORIGIN}`));
