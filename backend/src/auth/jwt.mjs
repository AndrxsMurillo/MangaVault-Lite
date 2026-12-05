/**
 * Verificación de tokens de acceso de Amazon Cognito (RS256) en el backend.
 * Sin dependencias: node:crypto con claves JWK del JWKS público del User Pool.
 *
 * Comprobaciones (todas obligatorias):
 *  - estructura JWT válida, cabecera alg = RS256 (se rechaza "none", HS256, etc.) y kid conocido
 *  - firma RSA-SHA256 válida
 *  - iss = https://cognito-idp.<región>.amazonaws.com/<userPoolId>
 *  - token_use = "access" (un ID token no sirve para llamar a la API)
 *  - client_id = cliente de la app
 *  - exp en el futuro, iat/nbf no en el futuro (tolerancia de 60 s)
 *  - grupo requerido (p. ej. "owner") si se configura
 *  - no revocado (cierre de sesión): origin_jti/jti en la lista de revocados
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; this.name = 'AuthError'; }
}

const b64urlJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** Caché de JWKS con expiración y recarga ante un kid desconocido (rotación de claves). */
export class JwksCache {
  constructor(url, { fetchFn = globalThis.fetch, ttlMs = 3600_000 } = {}) {
    this.url = url;
    this.fetchFn = fetchFn;
    this.ttlMs = ttlMs;
    this.keys = new Map();
    this.loadedAt = 0;
    this.pending = null;
  }

  async #load() {
    const res = await this.fetchFn(this.url);
    if (!res.ok) throw new AuthError('No se pudo obtener el JWKS', 503);
    const { keys = [] } = await res.json();
    const map = new Map();
    for (const jwk of keys) {
      if (jwk.kty !== 'RSA' || !jwk.kid) continue;
      map.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
    }
    this.keys = map;
    this.loadedAt = Date.now();
  }

  async get(kid) {
    const stale = Date.now() - this.loadedAt > this.ttlMs;
    if (stale || (!this.keys.has(kid) && Date.now() - this.loadedAt > 30_000)) {
      this.pending ??= this.#load().finally(() => { this.pending = null; });
      await this.pending;
    }
    return this.keys.get(kid) ?? null;
  }
}

/**
 * @param {string} token
 * @param {object} cfg { issuer, clientId, requiredGroup?, jwks: JwksCache, isRevoked?: async (jti)=>bool, now? }
 * @returns {Promise<object>} claims
 */
export async function verifyAccessToken(token, cfg) {
  if (typeof token !== 'string' || !token || token.length > 8192) throw new AuthError('Token ausente o inválido');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('Token mal formado');
  let header, claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    throw new AuthError('Token mal formado');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new AuthError('Algoritmo de firma no permitido');
  const key = await cfg.jwks.get(header.kid);
  if (!key) throw new AuthError('Clave de firma desconocida');
  const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new AuthError('Firma no válida');

  const nowMs = typeof cfg.now === 'function' ? cfg.now() : (cfg.now ?? Date.now());
  const now = Math.floor(nowMs / 1000);
  const skew = 60;
  if (claims.iss !== cfg.issuer) throw new AuthError('Emisor no válido');
  if (claims.token_use !== 'access') throw new AuthError('Se requiere un token de acceso');
  if (claims.client_id !== cfg.clientId) throw new AuthError('Cliente no válido');
  if (typeof claims.exp !== 'number' || claims.exp <= now - skew) throw new AuthError('Token caducado');
  if (typeof claims.iat === 'number' && claims.iat > now + skew) throw new AuthError('Token emitido en el futuro');
  if (typeof claims.nbf === 'number' && claims.nbf > now + skew) throw new AuthError('Token aún no válido');
  if (typeof claims.sub !== 'string' || !/^[0-9a-zA-Z-]{1,64}$/.test(claims.sub)) throw new AuthError('Sujeto no válido');
  if (cfg.requiredGroup) {
    const groups = claims['cognito:groups'] ?? [];
    if (!Array.isArray(groups) || !groups.includes(cfg.requiredGroup)) throw new AuthError('Usuario sin acceso a MangaVault', 403);
  }
  if (cfg.isRevoked) {
    for (const id of [claims.origin_jti, claims.jti].filter(Boolean)) {
      if (await cfg.isRevoked(id)) throw new AuthError('Sesión cerrada');
    }
  }
  return claims;
}
