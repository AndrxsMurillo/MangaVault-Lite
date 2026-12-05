/**
 * Punto de entrada de la Lambda (Function URL, evento v2.0) de MangaVault Lite.
 *
 * TODAS las rutas exigen un token de acceso de Cognito verificado aquí (firma, emisor,
 * cliente, caducidad, tipo, grupo y revocación). La identidad (sub) sale SIEMPRE del token.
 */
import { verifyAccessToken, JwksCache, AuthError } from './auth/jwt.mjs';
import { LiteService } from './core/service.mjs';
import { HttpError, validateIds } from './core/validate.mjs';

const MAX_BODY = 64 * 1024;

function json(status, body) {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    body: JSON.stringify(body),
  };
}

/** Configuración desde variables de entorno (valores públicos o del rol; sin secretos). */
export function configFromEnv(env = process.env) {
  const region = env.AWS_REGION;
  const issuer = env.ISSUER_URL ?? `https://cognito-idp.${region}.amazonaws.com/${env.USER_POOL_ID}`;
  if (!issuer.startsWith('https://') && env.ALLOW_INSECURE_LOCAL !== '1') throw new Error('El emisor debe usar HTTPS');
  return {
    region,
    bucket: env.BUCKET_NAME,
    issuer,
    jwksUrl: env.JWKS_URL ?? `${issuer}/.well-known/jwks.json`,
    clientId: env.APP_CLIENT_ID,
    requiredGroup: env.REQUIRED_GROUP || null,
    allowedOrigin: env.ALLOWED_ORIGIN || null,
    limitBytes: Number(env.STORAGE_LIMIT_BYTES || 5 * 1024 ** 3),
    maxFileBytes: Number(env.MAX_FILE_BYTES || 2 * 1024 ** 3),
    uploadTtl: Number(env.UPLOAD_URL_TTL || 900),
    downloadTtl: Number(env.DOWNLOAD_URL_TTL || 300),
  };
}

/**
 * @param {object} deps { service, auth: { issuer, clientId, requiredGroup, jwks, now }, allowedOrigin, log }
 */
export function createHandler({ service, auth, allowedOrigin = null, log = console }) {
  const ID = '([A-Za-z0-9-]{1,64})';
  const routes = [
    ['GET', /^\/v1\/library$/, (c) => service.library(c.sub)],
    ['POST', /^\/v1\/uploads$/, (c) => service.createUpload(c.sub, c.body)],
    ['POST', new RegExp(`^/v1/uploads/${ID}/complete$`), (c, m) => service.completeUpload(c.sub, m[1])],
    ['POST', new RegExp(`^/v1/uploads/${ID}/cancel$`), (c, m) => service.cancelUpload(c.sub, m[1])],
    ['GET', new RegExp(`^/v1/volumes/${ID}/download$`), (c, m) => service.download(c.sub, m[1])],
    ['POST', new RegExp(`^/v1/volumes/${ID}/meta$`), (c, m) => service.updateMeta(c.sub, m[1], c.body)],
    ['POST', /^\/v1\/volumes\/delete$/, (c) => service.deleteVolumes(c.sub, validateIds(c.body))],
    ['POST', /^\/v1\/volumes\/read$/, (c) => service.setRead(c.sub, c.body)],
    ['POST', /^\/v1\/series\/status$/, (c) => service.setSeriesStatus(c.sub, c.body)],
    ['GET', new RegExp(`^/v1/volumes/${ID}/source$`), (c, m) => service.source(c.sub, m[1])],
    ['POST', new RegExp(`^/v1/volumes/${ID}/cover$`), (c, m) => service.createCover(c.sub, m[1], c.body)],
    ['POST', new RegExp(`^/v1/volumes/${ID}/cover/${ID}/complete$`), (c, m) => service.completeCover(c.sub, m[1], m[2], c.body)],
    ['POST', /^\/v1\/reconcile$/, (c) => service.reconcile(c.sub)],
    ['POST', /^\/v1\/session\/logout$/, (c) => service.logout(c.claims)],
  ];
  const mask = (p) => p.replace(/[A-Za-z0-9-]{20,}/g, ':id');

  return async function handle(event) {
    const method = event.requestContext?.http?.method ?? 'GET';
    const path = event.rawPath ?? event.requestContext?.http?.path ?? '/';
    const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const started = Date.now();
    let sub = '-';
    try {
      if (method === 'OPTIONS') return { statusCode: 204, headers: {} };
      if (allowedOrigin && headers.origin && headers.origin !== allowedOrigin) throw new HttpError(403, 'OriginNotAllowed', 'Origen no permitido');
      const route = routes.find(([m, re]) => m === method && re.test(path));
      if (!route) throw new HttpError(404, 'NotFound', 'Ruta no encontrada');

      const authz = headers.authorization ?? '';
      if (!authz.startsWith('Bearer ')) throw new AuthError('Falta el token de acceso');
      const claims = await verifyAccessToken(authz.slice(7), auth);
      sub = claims.sub;
      // Revocación (cierre de sesión): se guarda en el estado privado del propio usuario.
      if (await service.isRevoked(sub, [claims.origin_jti, claims.jti].filter(Boolean))) throw new AuthError('Sesión cerrada');

      let body = null;
      if (event.body) {
        const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
        if (raw.length > MAX_BODY) throw new HttpError(413, 'PayloadTooLarge', 'Cuerpo demasiado grande');
        try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'BadRequest', 'JSON no válido'); }
      }
      const result = await route[2]({ sub, claims, body }, path.match(route[1]));
      log.info?.(JSON.stringify({ m: method, p: mask(path), s: 200, ms: Date.now() - started }));
      return json(200, result);
    } catch (e) {
      const status = e instanceof HttpError || e instanceof AuthError ? e.status : 500;
      const code = e instanceof HttpError ? e.code : e instanceof AuthError ? (status === 403 ? 'Forbidden' : 'Unauthorized') : 'InternalError';
      // Nunca se registran tokens, cuerpos ni nombres de archivo.
      (status >= 500 ? log.error : log.info)?.(JSON.stringify({ m: method, p: mask(path), s: status, code, ms: Date.now() - started, ...(status >= 500 ? { err: e.name } : {}) }));
      return json(status, { error: code, message: status >= 500 ? 'Error interno' : e.message, ...(e.details ? { details: e.details } : {}) });
    }
  };
}

// ---------------------------------------------------------------- Lambda
let cached = null;
export async function handler(event) {
  if (!cached) {
    const cfg = configFromEnv();
    const { createS3Port } = await import('./adapters/aws.mjs');
    const service = new LiteService({
      s3: await createS3Port({ region: cfg.region, bucket: cfg.bucket }), bucket: cfg.bucket, region: cfg.region,
      credentials: () => ({ accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN }),
      limitBytes: cfg.limitBytes, maxFileBytes: cfg.maxFileBytes, uploadTtl: cfg.uploadTtl, downloadTtl: cfg.downloadTtl,
    });
    cached = createHandler({
      service,
      auth: { issuer: cfg.issuer, clientId: cfg.clientId, requiredGroup: cfg.requiredGroup, jwks: new JwksCache(cfg.jwksUrl) },
      allowedOrigin: cfg.allowedOrigin,
    });
  }
  return cached(event);
}
