/**
 * API de Cognito SIMULADA (sólo pruebas): InitiateAuth / RespondToAuthChallenge / RevokeToken
 * con el protocolo JSON 1.1 de AWS (cabecera X-Amz-Target), como cognito-idp.<región>.amazonaws.com.
 *
 * - USER_SRP_AUTH con un servidor SRP-6a real (verificador, B, comprobación de la firma).
 *   Implementado con node:crypto, sin compartir código con js/auth/srp.js.
 * - REFRESH_TOKEN_AUTH, RevokeToken.
 * - USER_PASSWORD_AUTH NO está habilitado para el cliente (igual que la plantilla).
 * - Bloqueo por intentos fallidos como Cognito: a partir del 5.º fallo, 2^(n-5) s («Password attempts exceeded»).
 * - Usuarios con contraseña temporal → reto NEW_PASSWORD_REQUIRED (política: ≥14, mayúscula, minúscula, número).
 * - PreventUserExistenceErrors: un usuario inexistente recibe un reto falso y después el mismo error.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const N_HEX = 'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f14374fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7edee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf0598da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3be39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf6955817183995497cea956ae515d2261898fa051015728e5a8aaac42dad33170d04507a33a85521abdf1cba64ecfb850458dbef0a8aea71575d060c7db3970f85a6e1e4c7abf5ae8cdb0933d71e8c94e04a25619dcee3d2261ad2ee6bf12ffa06d98a0864d87602733ec86a64521f2b18177b200cbbe117577a615d6c770988c0bad946e208e24fa074e5ab3143db5bfce0fd108e4b82d120a93ad2caffffffffffffffff';
const N = BigInt('0x' + N_HEX);
const g = 2n;
const pad = (v) => { let h = typeof v === 'bigint' ? v.toString(16) : v; if (h.length % 2) h = '0' + h; else if (/^[89a-f]/i.test(h)) h = '00' + h; return h; };
const H = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const big = (hex) => BigInt('0x' + hex);
function powmod(b, e, m) { let r = 1n; b = ((b % m) + m) % m; while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
const k = big(H('00' + N_HEX + '02'));

export class SrpServer {
  constructor(userPoolId) { this.poolName = userPoolId.split('_')[1]; }
  /** Registro: sal + verificador v = g^x (Cognito guarda esto, nunca la contraseña). */
  register(userId, password) {
    const salt = randomBytes(16).toString('hex');
    return { userId, salt, v: powmod(g, this.#x(userId, password, salt), N) };
  }
  #x(userId, password, salt) {
    const inner = createHash('sha256').update(`${this.poolName}${userId}:${password}`, 'utf8').digest('hex');
    return big(H(pad(salt) + inner));
  }
  start(rec, srpA) {
    const A = big(srpA);
    if (A % N === 0n) throw Object.assign(new Error('Invalid SRP_A'), { type: 'InvalidParameterException' });
    const b = big(randomBytes(128).toString('hex')) % N;
    const B = (k * rec.v + powmod(g, b, N)) % N;
    return { A, b, B, SRP_B: B.toString(16), SALT: rec.salt, SECRET_BLOCK: randomBytes(1024).toString('base64'), USER_ID_FOR_SRP: rec.userId };
  }
  verify(rec, ch, resp) {
    if (!resp || resp.PASSWORD_CLAIM_SECRET_BLOCK !== ch.SECRET_BLOCK) return false;
    const u = big(H(pad(ch.A) + pad(ch.B)));
    const S = powmod(ch.A * powmod(rec.v, u, N), ch.b, N);
    const prk = createHmac('sha256', Buffer.from(pad(u), 'hex')).update(Buffer.from(pad(S), 'hex')).digest();
    const key = createHmac('sha256', prk).update(Buffer.concat([Buffer.from('Caldera Derived Key'), Buffer.from([1])])).digest().subarray(0, 16);
    const expected = createHmac('sha256', key).update(Buffer.concat([
      Buffer.from(this.poolName), Buffer.from(rec.userId), Buffer.from(ch.SECRET_BLOCK, 'base64'), Buffer.from(String(resp.TIMESTAMP ?? '')),
    ])).digest();
    const got = Buffer.from(String(resp.PASSWORD_CLAIM_SIGNATURE ?? ''), 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  }
}

const TS = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]) \d\d:\d\d:\d\d UTC \d{4}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function parseTs(ts) {
  const [, mon, day, hms, , year] = String(ts).split(' ');
  const [hh, mm, ss] = hms.split(':').map(Number);
  return Date.UTC(Number(year), MONTHS.indexOf(mon), Number(day), hh, mm, ss);
}
const err = (type, message, status = 400) => ({ status, body: { __type: type, message } });

export class CognitoIdp {
  /**
   * @param {object} o
   * @param {import('../../backend/testing/fakeCognito.mjs').FakeCognito} o.cognito  emisor de tokens compartido con el flujo alojado
   * @param {string} o.userPoolId
   */
  constructor({ cognito, userPoolId, now = () => Date.now() }) {
    this.cognito = cognito;
    this.userPoolId = userPoolId;
    this.srp = new SrpServer(userPoolId);
    this.now = now;
    this.records = new Map();     // username → { rec, failures, lockedUntil, forceChange }
    this.challenges = new Map();  // id → { username, ch, exp }
    this.sessions = new Map();    // Session (NEW_PASSWORD_REQUIRED) → { username, exp }
    this.lockScale = 1000;        // ms por «segundo» de bloqueo (las pruebas pueden acortarlo)
    this.calls = [];              // [target, flujo/reto, resultado] — nunca contraseñas
    this.down = false;
  }

  /** Da de alta (o sincroniza) la contraseña de un usuario del emisor de tokens. */
  enroll(username, { forceChange = false } = {}) {
    const u = this.cognito.users.get(username);
    this.records.set(username, { rec: this.srp.register(username, u.password), failures: 0, lockedUntil: 0, forceChange });
  }

  #fail(username) {
    const r = this.records.get(username);
    if (!r) return;
    r.failures += 1;
    if (r.failures >= 5) r.lockedUntil = this.now() + 2 ** (r.failures - 5) * this.lockScale;
  }

  #tokens(username) {
    const t = this.cognito.issue(this.cognito.users.get(username));
    return { AuthenticationResult: { AccessToken: t.access_token, IdToken: t.id_token, RefreshToken: t.refresh_token, ExpiresIn: t.expires_in, TokenType: 'Bearer' }, ChallengeParameters: {} };
  }

  handle(target, body) {
    const op = String(target ?? '').replace(/^AWSCognitoIdentityProviderService\./, '');
    let r;
    try { r = this.#dispatch(op, body ?? {}); } catch (e) { r = err(e.type ?? 'InternalErrorException', e.message); }
    this.calls.push([op, body?.AuthFlow ?? body?.ChallengeName ?? '', r.status === 200 ? 'ok' : r.body.__type]);
    return r;
  }

  #dispatch(op, b) {
    if (b.ClientId !== this.cognito.clientId) return err('ResourceNotFoundException', 'User pool client does not exist.');
    if (op === 'InitiateAuth') return this.#initiate(b);
    if (op === 'RespondToAuthChallenge') return this.#respond(b);
    if (op === 'RevokeToken') {
      this.cognito.revoke({ token: b.Token, clientId: b.ClientId });
      return { status: 200, body: {} };
    }
    return err('UnknownOperationException', `Operación no simulada: ${op}`);
  }

  #initiate(b) {
    const p = b.AuthParameters ?? {};
    if (b.AuthFlow === 'USER_SRP_AUTH') {
      const username = String(p.USERNAME ?? '');
      if (!p.SRP_A) return err('InvalidParameterException', 'Missing required parameter SRP_A');
      const r = this.records.get(username);
      const user = this.cognito.users.get(username);
      // Usuario inexistente o deshabilitado: reto falso (PreventUserExistenceErrors).
      const rec = r && user?.enabled ? r.rec : this.srp.register(username || 'x', randomUUID());
      const ch = this.srp.start(rec, p.SRP_A);
      const id = randomUUID();
      this.challenges.set(id, { username, ch, rec, real: !!(r && user?.enabled), exp: this.now() + 180_000 });
      return { status: 200, body: { ChallengeName: 'PASSWORD_VERIFIER', Session: undefined, ChallengeParameters: {
        SALT: ch.SALT, SECRET_BLOCK: ch.SECRET_BLOCK, SRP_B: ch.SRP_B, USERNAME: username, USER_ID_FOR_SRP: ch.USER_ID_FOR_SRP } } };
    }
    if (b.AuthFlow === 'REFRESH_TOKEN_AUTH' || b.AuthFlow === 'REFRESH_TOKEN') {
      const r = this.cognito.refreshTokens({ refreshToken: p.REFRESH_TOKEN, clientId: b.ClientId });
      if (r.status !== 200) return err('NotAuthorizedException', 'Invalid Refresh Token');
      return { status: 200, body: { AuthenticationResult: { AccessToken: r.body.access_token, IdToken: r.body.id_token, ExpiresIn: r.body.expires_in, TokenType: 'Bearer' }, ChallengeParameters: {} } };
    }
    if (b.AuthFlow === 'USER_PASSWORD_AUTH') return err('InvalidParameterException', 'USER_PASSWORD_AUTH flow not enabled for this client');
    return err('InvalidParameterException', `AuthFlow no permitido: ${b.AuthFlow}`);
  }

  #respond(b) {
    const resp = b.ChallengeResponses ?? {};
    if (b.ChallengeName === 'PASSWORD_VERIFIER') {
      // Cognito identifica el reto por el SECRET_BLOCK; el simulador usa el mismo dato.
      const entry = [...this.challenges.entries()].find(([, c]) => c.ch.SECRET_BLOCK === resp.PASSWORD_CLAIM_SECRET_BLOCK);
      if (!entry) return err('NotAuthorizedException', 'Incorrect username or password.');
      const [id, c] = entry;
      this.challenges.delete(id); // un solo uso
      if (c.exp < this.now()) return err('NotAuthorizedException', 'Invalid session for the user, session is expired.');
      if (!TS.test(String(resp.TIMESTAMP ?? ''))) return err('InvalidParameterException', 'TIMESTAMP format');
      if (Math.abs(parseTs(resp.TIMESTAMP) - this.now()) > 5 * 60_000) return err('NotAuthorizedException', 'Timestamp out of range');
      const r = this.records.get(c.username);
      if (r && r.lockedUntil > this.now()) return err('NotAuthorizedException', 'Password attempts exceeded');
      if (!c.real || !this.srp.verify(c.rec, c.ch, resp)) {
        this.#fail(c.username);
        this.cognito.events.push(['login-failed', c.username]);
        return err('NotAuthorizedException', 'Incorrect username or password.');
      }
      r.failures = 0; r.lockedUntil = 0;
      if (r.forceChange) {
        const session = randomBytes(32).toString('base64');
        this.sessions.set(session, { username: c.username, exp: this.now() + 180_000 });
        return { status: 200, body: { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: session, ChallengeParameters: { USER_ID_FOR_SRP: c.username, requiredAttributes: '[]', userAttributes: '{"email":"owner@example.com"}' } } };
      }
      this.cognito.events.push(['login-srp', c.username]);
      return { status: 200, body: this.#tokens(c.username) };
    }
    if (b.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
      const s = this.sessions.get(b.Session);
      if (!s || s.exp < this.now()) return err('NotAuthorizedException', 'Invalid session for the user, session is expired.');
      const pw = String(resp.NEW_PASSWORD ?? '');
      if (pw.length < 14 || !/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw)) {
        return err('InvalidPasswordException', 'Password does not conform to policy: Password not long enough');
      }
      this.sessions.delete(b.Session);
      const user = this.cognito.users.get(s.username);
      user.password = pw;
      this.records.get(s.username).rec = this.srp.register(s.username, pw);
      this.records.get(s.username).forceChange = false;
      this.cognito.events.push(['new-password', s.username]);
      return { status: 200, body: this.#tokens(s.username) };
    }
    return err('InvalidParameterException', `Reto no simulado: ${b.ChallengeName}`);
  }
}
