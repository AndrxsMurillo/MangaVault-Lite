/**
 * Cognito SIMULADO (sólo pruebas): emite tokens RS256 con los mismos claims que un
 * User Pool real, publica un JWKS, implementa TOTP (RFC 6238) y el flujo OAuth 2.0
 * Authorization Code + PKCE (S256) con registro público DESACTIVADO.
 */
import { generateKeyPairSync, createSign, createHmac, createHash, randomUUID, randomBytes } from 'node:crypto';

const b64url = (b) => Buffer.from(b).toString('base64url');

// ------------------------------------------------------------- TOTP (RFC 6238)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Decode(s) {
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totp(secretB32, timeMs = Date.now(), step = 30, digits = 6) {
  const counter = Math.floor(timeMs / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits).toString().padStart(digits, '0');
  return code;
}
export function verifyTotp(secretB32, code, timeMs = Date.now()) {
  return [-1, 0, 1].some((w) => totp(secretB32, timeMs + w * 30000) === String(code));
}

// ------------------------------------------------------------- Emisor de tokens
export class FakeCognito {
  constructor({ issuer, clientId, accessTtl = 900, refreshTtl = 43200, now = () => Date.now() }) {
    this.issuer = issuer;
    this.clientId = clientId;
    this.accessTtl = accessTtl;
    this.refreshTtl = refreshTtl;
    this.now = now;
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.kid = randomUUID();
    this.privateKey = privateKey;
    this.publicJwk = { ...publicKey.export({ format: 'jwk' }), kid: this.kid, alg: 'RS256', use: 'sig' };
    this.users = new Map();        // username → { sub, password, totpSecret, groups, enabled }
    this.codes = new Map();        // code → { username, challenge, redirectUri, authTime, exp }
    this.refresh = new Map();      // refresh token → { username, originJti, authTime, exp, revoked }
    this.revokedOrigins = new Set();
    this.selfSignUpEnabled = false;
    this.events = [];
  }

  jwks() { return { keys: [this.publicJwk] }; }

  addUser(username, password, { groups = ['owner'], totpSecret } = {}) {
    const secret = totpSecret ?? Array.from(randomBytes(20), (b) => B32[b % 32]).join('');
    const u = { sub: randomUUID(), username, password, totpSecret: secret, groups, enabled: true };
    this.users.set(username, u);
    return u;
  }

  sign(claims, header = {}) {
    const h = b64url(JSON.stringify({ alg: 'RS256', kid: this.kid, ...header }));
    const p = b64url(JSON.stringify(claims));
    const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(this.privateKey);
    return `${h}.${p}.${b64url(s)}`;
  }

  /** Emite tokens como Cognito (access + id + refresh). */
  issue(user, { originJti = randomUUID(), authTime } = {}) {
    const iat = Math.floor(this.now() / 1000);
    authTime ??= iat;
    const base = { sub: user.sub, iss: this.issuer, iat, exp: iat + this.accessTtl, auth_time: authTime, origin_jti: originJti, 'cognito:groups': user.groups };
    const access_token = this.sign({ ...base, token_use: 'access', client_id: this.clientId, scope: 'openid email', jti: randomUUID(), username: user.username, event_id: randomUUID() });
    const id_token = this.sign({ ...base, token_use: 'id', aud: this.clientId, 'cognito:username': user.username, jti: randomUUID() });
    const refresh_token = b64url(randomBytes(48));
    this.refresh.set(refresh_token, { username: user.username, originJti, authTime, exp: this.now() + this.refreshTtl * 1000, revoked: false });
    return { access_token, id_token, refresh_token, token_type: 'Bearer', expires_in: this.accessTtl };
  }

  // ---- OAuth 2.0 (endpoints)
  authenticate(username, password, code) {
    const u = this.users.get(username);
    if (!u || !u.enabled || u.password !== password) { this.events.push(['login-failed', username]); return { error: 'Usuario o contraseña incorrectos' }; }
    if (!verifyTotp(u.totpSecret, code, this.now())) { this.events.push(['mfa-failed', username]); return { error: 'Código de verificación incorrecto' }; }
    this.events.push(['login', username]);
    return { user: u };
  }

  createCode(user, { challenge, method, redirectUri, clientId }) {
    if (clientId !== this.clientId) throw new Error('invalid_client');
    if (method !== 'S256' || !challenge) throw new Error('PKCE S256 obligatorio');
    const code = b64url(randomBytes(24));
    this.codes.set(code, { username: user.username, challenge, redirectUri, authTime: Math.floor(this.now() / 1000), exp: this.now() + 60_000 });
    return code;
  }

  exchangeCode({ code, verifier, redirectUri, clientId }) {
    const c = this.codes.get(code);
    this.codes.delete(code); // un solo uso
    if (!c || c.exp < this.now()) return { status: 400, body: { error: 'invalid_grant' } };
    if (clientId !== this.clientId || redirectUri !== c.redirectUri) return { status: 400, body: { error: 'invalid_grant' } };
    const challenge = createHash('sha256').update(String(verifier ?? '')).digest('base64url');
    if (challenge !== c.challenge) return { status: 400, body: { error: 'invalid_grant', error_description: 'PKCE' } };
    return { status: 200, body: this.issue(this.users.get(c.username), { authTime: c.authTime }) };
  }

  refreshTokens({ refreshToken, clientId }) {
    const r = this.refresh.get(refreshToken);
    if (!r || r.revoked || r.exp < this.now() || clientId !== this.clientId || this.revokedOrigins.has(r.originJti)) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }
    const u = this.users.get(r.username);
    const t = this.issue(u, { originJti: r.originJti, authTime: r.authTime });
    // Como Cognito: el refresh token no rota; se mantiene el mismo.
    this.refresh.delete(t.refresh_token);
    delete t.refresh_token;
    return { status: 200, body: t };
  }

  revoke({ token, clientId }) {
    const r = this.refresh.get(token);
    if (r && clientId === this.clientId) { r.revoked = true; this.revokedOrigins.add(r.originJti); }
    return { status: 200, body: {} };
  }
}
