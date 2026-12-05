/**
 * SRP de Cognito: el módulo del navegador (js/auth/srp.js) debe dar exactamente los mismos
 * valores que una referencia independiente escrita según pycognito (tests/srp/reference_pycognito.py),
 * con muchos valores fijos (incluidos casos límite de relleno), y debe acordar la clave con un
 * servidor SRP-6a (el del simulador de Cognito).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSrpClient, padHex, cognitoTimestamp, kValue, N, modPow, G } from '../../js/auth/srp.js';
import { SrpServer } from '../mock-aws/cognitoIdp.mjs';

const PY = process.env.PYTHON || 'python3';
const ref = (o) => JSON.parse(execFileSync(PY, ['tests/srp/reference_pycognito.py', JSON.stringify(o)], { encoding: 'utf8' }));

test('k coincide con el valor conocido de Cognito', async () => {
  assert.equal((await kValue()).toString(16), '538282c4354742d7cbbde2359fcf67f9f5b3a6b08791e5011b43b8a5b66d9ee6');
});

test('N es el grupo de 3072 bits de RFC 5054 (extremos y longitud)', () => {
  const h = N.toString(16);
  assert.equal(h.length, 768);
  assert.ok(h.startsWith('ffffffffffffffffc90fdaa2') && h.endsWith('a93ad2caffffffffffffffff'));
});

test('padHex: longitud par y 00 delante si el primer dígito es ≥ 8', () => {
  assert.deepEqual([padHex(0xfn), padHex(0x7fn), padHex(0x80n), padHex(0xffffn), padHex(0x1000n), padHex('abc')], ['0f', '7f', '0080', '00ffff', '1000', '0abc']);
});

test('fecha de Cognito: inglés, UTC y día sin cero inicial', () => {
  assert.equal(cognitoTimestamp(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))), 'Fri Jan 2 03:04:05 UTC 2026');
  assert.equal(cognitoTimestamp(new Date(Date.UTC(2026, 11, 24, 23, 59, 9))), 'Thu Dec 24 23:59:09 UTC 2026');
});

test('20 vectores aleatorios + casos límite: idénticos a la referencia pycognito', async () => {
  const cases = [];
  for (let i = 0; i < 20; i++) {
    cases.push({
      poolId: 'us-east-1_' + randomBytes(6).toString('hex'), userId: ['owner', 'andres', 'Ñandú-ü', 'a@b.co', 'x'][i % 5],
      password: ['Clave-De-Prueba-1', 'ñ€ü 🙂 «pw»', 'x'.repeat(256), 'A1b2C3d4E5f6G7', ''][i % 5],
      a: randomBytes(128).toString('hex'), B: (BigInt('0x' + randomBytes(384).toString('hex')) % N).toString(16),
      salt: randomBytes(i % 2 ? 16 : 15).toString('hex'), secretBlock: randomBytes(100 + i).toString('base64'),
      timestamp: cognitoTimestamp(new Date(Date.UTC(2026, i % 12, 1 + i, i, 5, 7))),
    });
  }
  // Casos límite de relleno: sal con primer dígito alto, B pequeño, sal con ceros delante
  cases.push({ ...cases[0], salt: 'f0' + '11'.repeat(15), B: 'abc' });
  cases.push({ ...cases[1], salt: '00ab' + '22'.repeat(14), B: '8' + '0'.repeat(700) });
  for (const c of cases) {
    const r = ref(c);
    const cl = createSrpClient(c.poolId, BigInt('0x' + c.a));
    assert.equal(cl.srpA, r.A, 'A');
    const key = await cl.passwordAuthenticationKey({ userId: c.userId, password: c.password, srpB: c.B, salt: c.salt });
    assert.equal(Buffer.from(key).toString('hex'), r.hkdf, 'HKDF');
    const claim = await cl.computeClaim({ userId: c.userId, password: c.password, srpB: c.B, salt: c.salt, secretBlock: c.secretBlock, timestamp: c.timestamp });
    assert.equal(claim.PASSWORD_CLAIM_SIGNATURE, r.signature, 'firma');
    assert.equal(claim.TIMESTAMP, c.timestamp);
  }
});

test('cliente y servidor SRP-6a acuerdan la clave; contraseña errónea → firma rechazada', async () => {
  const poolId = 'us-east-1_MockPool1';
  const server = new SrpServer(poolId);
  const rec = server.register('owner', 'Clave-De-Prueba-1');
  for (const [pw, ok] of [['Clave-De-Prueba-1', true], ['Clave-de-prueba-1', false]]) {
    const cl = createSrpClient(poolId);
    const ch = server.start(rec, cl.srpA);
    const claim = await cl.computeClaim({ userId: 'owner', password: pw, srpB: ch.SRP_B, salt: ch.SALT, secretBlock: ch.SECRET_BLOCK });
    assert.equal(server.verify(rec, ch, claim), ok);
  }
});

test('A siempre en [1, N) y distinto en cada intento', () => {
  const a1 = createSrpClient('us-east-1_X').srpA; const a2 = createSrpClient('us-east-1_X').srpA;
  assert.notEqual(a1, a2);
  const A = BigInt('0x' + a1);
  assert.ok(A > 0n && A < N);
  assert.equal(modPow(G, 0n, N), 1n);
});
