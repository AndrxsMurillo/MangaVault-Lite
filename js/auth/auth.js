/**
 * Autenticación con Amazon Cognito (inicio de sesión gestionado).
 * OAuth 2.0 Authorization Code + PKCE (S256), cliente público SIN secreto.
 *
 * Seguridad:
 *  - Los tokens viven SÓLO en memoria (nunca en LocalStorage/IndexedDB). Una pestaña
 *    nueva puede pedirlos a otra pestaña abierta del mismo origen por BroadcastChannel.
 *  - El "state" y el "code_verifier" se guardan en sessionStorage sólo durante la
 *    redirección y se borran al volver (un solo uso).
 *  - El access token se renueva con el refresh token antes de caducar.
 *  - Cerrar sesión: revoca la sesión en la API (lista de revocados), revoca el refresh
 *    token en Cognito, borra la memoria y cierra la sesión del dominio de Cognito.
 */
const FLOW_KEY = 'mangavault.oauth';
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomString = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export function decodeJwt(token) {
  try {
    const p = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(p + '==='.slice((p.length + 3) % 4)))));
  } catch { return null; }
}

import { createSrpClient } from './srp.js';
import { idpCall, IdpError } from './cognitoIdp.js';

/** POST de formulario al dominio de Cognito con tiempo máximo (v4.7.1: nunca se espera indefinidamente). */
async function postForm(url, params, timeoutMs = 15_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { method: 'POST', credentials: 'omit', signal: ctrl.signal, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  } catch {
    throw Object.assign(new Error('No se pudo conectar con el servicio de inicio de sesión (Cognito).'), { code: ctrl.signal.aborted ? 'Timeout' : 'NetworkError', network: true });
  } finally {
    clearTimeout(timer);
  }
}

const fromCognito = (r) => ({ access_token: r.AccessToken, id_token: r.IdToken, refresh_token: r.RefreshToken, expires_in: r.ExpiresIn, token_type: r.TokenType });

export class AuthManager {
  constructor(cfg, { channelName = 'mangavault-lite-auth' } = {}) {
    this.cfg = cfg;
    this.tokens = null;
    this.listeners = new Set();
    this.refreshing = null;
    this.source = null;          // 'integrated' (formulario SRP) | 'hosted' (página de Amazon)
    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(channelName) : null;
    this.channel?.addEventListener('message', (e) => this._onChannel(e.data));
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit(reason) { for (const fn of this.listeners) { try { fn(reason, this); } catch (err) { console.error(err); } } }

  get isAuthenticated() {
    if (!this.tokens) return false;
    const accessValid = !!this.tokens.access_token && this._exp(this.tokens.access_token) > Date.now();
    return accessValid || !!this.tokens.refresh_token;
  }
  get claims() { return this.tokens ? decodeJwt(this.tokens.access_token) : null; }
  get idClaims() { return this.tokens?.id_token ? decodeJwt(this.tokens.id_token) : null; }
  get sub() { return this.claims?.sub ?? null; }
  get username() { return this.claims?.username ?? this.idClaims?.['cognito:username'] ?? this.idClaims?.email ?? ''; }

  _exp(token) { return (decodeJwt(token)?.exp ?? 0) * 1000; }

  get integratedAvailable() { return !!(this.cfg.idpEndpoint && this.cfg.userPoolId); }

  // ------------------------------------------------- Inicio de sesión integrado (SRP, v4.7)
  /**
   * Inicia sesión dentro de MangaVault con USER_SRP_AUTH: la contraseña no sale del navegador;
   * sólo se envían A y la firma de la prueba. Los tokens quedan en memoria, como antes.
   * @returns {Promise<{status:'ok'} | {status:'new-password', complete:(newPassword:string)=>Promise<{status:'ok'}>}>}
   */
  async signInWithPassword(username, password) {
    username = String(username ?? '').trim();
    if (!username || !password) throw new IdpError('MissingFields', 'Escribe tu usuario y tu contraseña.');
    const call = (op, body) => idpCall(this.cfg.idpEndpoint, op, { ClientId: this.cfg.clientId, ...body });
    const srp = createSrpClient(this.cfg.userPoolId);
    const init = await call('InitiateAuth', { AuthFlow: 'USER_SRP_AUTH', AuthParameters: { USERNAME: username, SRP_A: srp.srpA } });
    if (init.ChallengeName !== 'PASSWORD_VERIFIER') throw new IdpError('UnexpectedChallenge', String(init.ChallengeName));
    const p = init.ChallengeParameters ?? {};
    const userId = p.USER_ID_FOR_SRP || username;
    const responses = await srp.computeClaim({ userId, password, srpB: p.SRP_B, salt: p.SALT, secretBlock: p.SECRET_BLOCK });
    const res = await call('RespondToAuthChallenge', { ChallengeName: 'PASSWORD_VERIFIER', ChallengeResponses: responses, ...(init.Session ? { Session: init.Session } : {}) });
    return this._afterChallenge(res, userId, call);
  }

  _afterChallenge(res, userId, call) {
    if (res.AuthenticationResult?.AccessToken) {
      this.source = 'integrated';
      this._setTokens(fromCognito(res.AuthenticationResult), 'login');
      return { status: 'ok' };
    }
    if (res.ChallengeName === 'NEW_PASSWORD_REQUIRED') {
      const session = res.Session;
      return {
        status: 'new-password',
        complete: async (newPassword) => {
          const r = await call('RespondToAuthChallenge', { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: session, ChallengeResponses: { USERNAME: userId, NEW_PASSWORD: newPassword } });
          return this._afterChallenge(r, userId, call);
        },
      };
    }
    // MFA u otros retos: MangaVault Lite no los usa (MFA desactivado). Se ofrece la página de Amazon.
    throw new IdpError('UnsupportedChallenge', `Reto no admitido en el formulario: ${res.ChallengeName}`);
  }

  // ---------------------------------------------------------------- Inicio de sesión alojado (respaldo)
  async login() {
    const verifier = randomString(48);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = randomString(24);
    sessionStorage.setItem(FLOW_KEY, JSON.stringify({ state, verifier, at: Date.now() }));
    const u = new URL(`${this.cfg.domain}/oauth2/authorize`);
    u.search = new URLSearchParams({
      response_type: 'code', client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri,
      scope: this.cfg.scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256',
    });
    location.assign(u.toString());
  }

  /** Procesa la vuelta de Cognito (?code=&state=). Devuelve true si inició sesión. */
  async handleRedirect() {
    const params = new URLSearchParams(location.search);
    const code = params.get('code');
    const error = params.get('error');
    if (!code && !error) return false;
    const flow = (() => { try { return JSON.parse(sessionStorage.getItem(FLOW_KEY) || 'null'); } catch { return null; } })();
    sessionStorage.removeItem(FLOW_KEY);
    history.replaceState(null, '', location.pathname + location.hash); // quita code/state de la URL
    if (error) throw new Error(`Cognito: ${params.get('error_description') || error}`);
    if (!flow || flow.state !== params.get('state') || Date.now() - flow.at > 10 * 60_000) {
      throw new Error('Respuesta de inicio de sesión no válida (state). Vuelve a intentarlo.');
    }
    const res = await postForm(`${this.cfg.domain}/oauth2/token`, { grant_type: 'authorization_code', client_id: this.cfg.clientId, code, redirect_uri: this.cfg.redirectUri, code_verifier: flow.verifier });
    if (!res.ok) throw new Error('No se pudo completar el inicio de sesión.');
    this.source = 'hosted';
    this._setTokens(await res.json(), 'login');
    return true;
  }

  _setTokens(t, reason) {
    if (!t?.access_token) throw new Error('Respuesta de tokens incompleta');
    for (const k of Object.keys(t)) if (t[k] === undefined) delete t[k];
    this.tokens = { ...this.tokens, ...t, source: this.source ?? 'hosted' };
    this._emit(reason);
  }

  /** Pide los tokens a otra pestaña abierta (misma sesión, mismo origen). */
  async adoptFromOtherTab(timeoutMs = 400) {
    if (!this.channel) return false;
    return new Promise((resolve) => {
      const nonce = randomString(12);
      const done = (ok) => { clearTimeout(timer); this.channel.removeEventListener('message', onMsg); resolve(ok); };
      const onMsg = (e) => {
        const m = e.data;
        if (m?.type === 'auth-response' && m.nonce === nonce && m.tokens?.access_token) {
          this.tokens = m.tokens;
          this.source = m.tokens.source ?? 'hosted';
          this._emit('adopted');
          done(true);
        }
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.channel.addEventListener('message', onMsg);
      this.channel.postMessage({ type: 'auth-request', nonce });
    });
  }

  _onChannel(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'auth-request' && this.tokens && typeof m.nonce === 'string') {
      this.channel.postMessage({ type: 'auth-response', nonce: m.nonce, tokens: this.tokens });
    } else if (m.type === 'logout') {
      // Cierre de sesión en otra pestaña: esta también la cierra.
      this.tokens = null;
      this._emit('logout');
    }
  }

  /** Token de acceso vigente (lo renueva si le queda < 60 s). */
  async getAccessToken({ forceRefresh = false } = {}) {
    if (!this.tokens) throw Object.assign(new Error('Sesión no iniciada'), { code: 'NotAuthenticated' });
    if (!forceRefresh && this._exp(this.tokens.access_token) - Date.now() > 60_000) return this.tokens.access_token;
    if (!this.refreshing) this.refreshing = this._refresh().finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.tokens.access_token;
  }

  async _refresh() {
    if (!this.tokens?.refresh_token) { this._expire(); throw Object.assign(new Error('La sesión caducó'), { code: 'SessionExpired' }); }
    if (this.source === 'integrated') {
      try {
        const r = await idpCall(this.cfg.idpEndpoint, 'InitiateAuth', { ClientId: this.cfg.clientId, AuthFlow: 'REFRESH_TOKEN_AUTH', AuthParameters: { REFRESH_TOKEN: this.tokens.refresh_token } });
        const t = fromCognito(r.AuthenticationResult ?? {});
        delete t.refresh_token; // Cognito no rota el refresh token: se conserva el actual
        this._setTokens(t, 'refresh');
        return;
      } catch (e) {
        if (e.network) throw Object.assign(new Error('Sin conexión con el servicio de inicio de sesión'), { code: 'NetworkError' });
        this._expire();
        throw Object.assign(new Error('La sesión caducó'), { code: 'SessionExpired' });
      }
    }
    let res;
    try {
      res = await postForm(`${this.cfg.domain}/oauth2/token`, { grant_type: 'refresh_token', client_id: this.cfg.clientId, refresh_token: this.tokens.refresh_token });
    } catch (e) {
      throw Object.assign(new Error('Sin conexión con el servicio de inicio de sesión'), { code: 'NetworkError' });
    }
    if (!res.ok) { this._expire(); throw Object.assign(new Error('La sesión caducó'), { code: 'SessionExpired' }); }
    this._setTokens(await res.json(), 'refresh');
  }

  _expire() { this.tokens = null; this._emit('expired'); }

  // ---------------------------------------------------------------- Cierre de sesión
  /**
   * @param {object} o
   * @param {(token:string)=>Promise} [o.revokeApi]  cierre en la API (lista de revocados)
   * @param {boolean} [o.redirect]
   */
  async logout({ revokeApi, redirect = true } = {}) {
    const t = this.tokens;
    if (t) {
      try { await revokeApi?.(t.access_token); } catch { /* se continúa */ }
      if (t.refresh_token) {
        try {
          if (t.source === 'integrated') {
            await idpCall(this.cfg.idpEndpoint, 'RevokeToken', { ClientId: this.cfg.clientId, Token: t.refresh_token }, { timeoutMs: 5000 });
          } else {
            await postForm(`${this.cfg.domain}/oauth2/revoke`, { token: t.refresh_token, client_id: this.cfg.clientId }, 5000);
          }
        } catch { /* se continúa */ }
      }
    }
    this.tokens = null;
    this.source = null;
    sessionStorage.removeItem(FLOW_KEY);
    this.channel?.postMessage({ type: 'logout' });
    this._emit('logout');
    // Sesión del formulario: no hay nada que cerrar en la página de Amazon; se vuelve al formulario.
    if (redirect && t?.source === 'integrated') { location.replace(this.cfg.logoutUri); return; }
    // Sólo la sesión iniciada en la página de Amazon tiene una cookie allí que cerrar.
    if (redirect) {
      const u = new URL(`${this.cfg.domain}/logout`);
      u.search = new URLSearchParams({ client_id: this.cfg.clientId, logout_uri: this.cfg.logoutUri });
      location.assign(u.toString());
    }
  }
}
