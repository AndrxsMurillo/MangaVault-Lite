import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto';
import { verifyAccessToken, JwksCache } from '../src/auth/jwt.mjs';
import { FakeCognito, totp, verifyTotp } from '../testing/fakeCognito.mjs';

const ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_TEST';
const cog = new FakeCognito({ issuer: ISS, clientId: 'app' });
const owner = cog.addUser('owner', 'pw', { groups: ['owner'] });
let jwksFetches = 0;
const jwks = new JwksCache('memoria://', { fetchFn: async () => { jwksFetches++; return { ok: true, json: async () => cog.jwks() }; } });
const cfg = { issuer: ISS, clientId: 'app', requiredGroup: 'owner', jwks };
const access = () => cog.issue(owner).access_token;
const claimsOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));
const forge = (claims, header = {}) => cog.sign({ ...claimsOf(access()), ...claims }, header);

test('acepta un token de acceso válido y devuelve el sub', async () => {
  const c = await verifyAccessToken(access(), cfg);
  assert.equal(c.sub, owner.sub);
});

test('rechaza tokens manipulados, de otro emisor, otro cliente, ID token y caducados', async () => {
  const t = access();
  const [h, p, s] = t.split('.');
  const p2 = Buffer.from(JSON.stringify({ ...claimsOf(t), sub: randomUUID() })).toString('base64url');
  await assert.rejects(verifyAccessToken(`${h}.${p2}.${s}`, cfg), /Firma no válida/);
  await assert.rejects(verifyAccessToken(forge({ iss: 'https://evil.example' }), cfg), /Emisor/);
  await assert.rejects(verifyAccessToken(forge({ client_id: 'otro' }), cfg), /Cliente/);
  await assert.rejects(verifyAccessToken(cog.issue(owner).id_token, cfg), /token de acceso/);
  await assert.rejects(verifyAccessToken(forge({ exp: Math.floor(Date.now() / 1000) - 120 }), cfg), /caducado/);
  await assert.rejects(verifyAccessToken(forge({ iat: Math.floor(Date.now() / 1000) + 3600 }), cfg), /futuro/);
  await assert.rejects(verifyAccessToken('no.es.jwt', cfg), /mal formado/);
  await assert.rejects(verifyAccessToken('', cfg), /inválido/);
});

test('rechaza alg "none"/HS256 y claves de firma ajenas', async () => {
  const c = claimsOf(access());
  const none = `${Buffer.from(JSON.stringify({ alg: 'none', kid: cog.kid })).toString('base64url')}.${Buffer.from(JSON.stringify(c)).toString('base64url')}.`;
  await assert.rejects(verifyAccessToken(none, cfg), /Algoritmo/);
  await assert.rejects(verifyAccessToken(forge({}, { alg: 'HS256' }), cfg), /Algoritmo/);
  // Firmado con otra clave privada pero con el kid correcto
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: cog.kid })).toString('base64url');
  const p = Buffer.from(JSON.stringify(c)).toString('base64url');
  const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey).toString('base64url');
  await assert.rejects(verifyAccessToken(`${h}.${p}.${s}`, cfg), /Firma no válida/);
  await assert.rejects(verifyAccessToken(forge({}, { kid: 'desconocido' }), cfg), /Clave de firma desconocida/);
});

test('exige el grupo configurado (403) y respeta la revocación de sesión', async () => {
  const intruder = cog.addUser('intruso', 'pw', { groups: [] });
  await assert.rejects(verifyAccessToken(cog.issue(intruder).access_token, cfg), (e) => e.status === 403);
  const t = access();
  const revoked = new Set([claimsOf(t).origin_jti]);
  await assert.rejects(verifyAccessToken(t, { ...cfg, isRevoked: async (id) => revoked.has(id) }), /Sesión cerrada/);
});

test('el JWKS se cachea (no se descarga en cada petición)', async () => {
  const before = jwksFetches;
  for (let i = 0; i < 20; i++) await verifyAccessToken(access(), cfg);
  assert.ok(jwksFetches - before <= 1, `descargas: ${jwksFetches - before}`);
});

test('TOTP (RFC 6238): vector oficial SHA-1 y ventana de ±30 s', () => {
  // RFC 6238, apéndice B: secreto ASCII "12345678901234567890", T = 59 s → 94287082 (8 dígitos)
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totp(secret, 59_000, 30, 8), '94287082');
  assert.equal(totp(secret, 1111111109_000, 30, 8), '07081804');
  const now = Date.now();
  assert.ok(verifyTotp(secret, totp(secret, now - 30_000), now));
  assert.ok(!verifyTotp(secret, totp(secret, now - 120_000), now));
});
