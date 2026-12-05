/**
 * Firma AWS Signature Version 4 por parámetros de consulta (URLs prefirmadas de S3).
 * Sin dependencias: sólo node:crypto. Verificada contra el ejemplo oficial de la
 * documentación de S3 y contra la librería independiente `aws4` (pruebas).
 *
 * Las credenciales son las TEMPORALES del rol de la Lambda (variables de entorno que
 * inyecta el runtime). Nunca se envían al navegador: sólo la URL firmada.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => createHmac('sha256', key).update(s).digest();

/** Codificación URI de AWS (RFC 3986; '/' se conserva en rutas). */
export function uriEncode(str, keepSlash = false) {
  return encodeURIComponent(str)
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%2F/g, keepSlash ? '/' : '%2F');
}

export function amzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function signingKey(secret, day, region, service) {
  return hmac(hmac(hmac(hmac('AWS4' + secret, day), region), service), 'aws4_request');
}

function canonicalQuery(params) {
  return Object.keys(params)
    .map((k) => [uriEncode(k), uriEncode(String(params[k]))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/**
 * Construye la petición canónica y la firma.
 * @param {object} o
 * @param {string} o.method   GET | PUT | HEAD
 * @param {string} o.protocol 'https:' (o 'http:' sólo en el simulador local)
 * @param {string} o.host     p. ej. "bucket.s3.us-east-1.amazonaws.com"
 * @param {string} o.path     ruta ya formada, sin codificar ("/clave/del/objeto")
 * @param {object} o.headers  cabeceras ADICIONALES a firmar (además de host)
 * @param {object} o.query    parámetros adicionales (p. ej. response-content-type)
 * @param {number} o.expires  segundos (1..604800)
 * @param {object} o.credentials { accessKeyId, secretAccessKey, sessionToken? }
 * @param {string} o.region
 * @param {Date}   [o.now]
 */
export function presign(o) {
  const now = o.now ?? new Date();
  const service = o.service ?? 's3';
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const scope = `${day}/${o.region}/${service}/aws4_request`;
  if (!(o.expires >= 1 && o.expires <= 604800)) throw new Error('Caducidad de URL fuera de rango');

  const headers = { host: o.host };
  for (const [k, v] of Object.entries(o.headers ?? {})) headers[k.toLowerCase()] = String(v).trim();
  const signedHeaders = Object.keys(headers).sort().join(';');

  const params = {
    ...(o.query ?? {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${o.credentials.accessKeyId}/${scope}`,
    'X-Amz-Date': date,
    'X-Amz-Expires': String(o.expires),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  if (o.credentials.sessionToken) params['X-Amz-Security-Token'] = o.credentials.sessionToken;

  const cq = canonicalQuery(params);
  const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k]}\n`).join('');
  const canonicalRequest = [o.method, uriEncode(o.path, true), cq, canonicalHeaders, signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(o.credentials.secretAccessKey, day, o.region, service))
    .update(stringToSign).digest('hex');

  const url = `${o.protocol ?? 'https:'}//${o.host}${uriEncode(o.path, true)}?${cq}&X-Amz-Signature=${signature}`;
  return { url, signature, signedHeaders, canonicalRequest, stringToSign, expiresAt: now.getTime() + o.expires * 1000 };
}

/**
 * Verificación de una URL prefirmada (la usa SÓLO el simulador local de S3 de las
 * pruebas; en AWS la verifica S3). Devuelve { ok, reason, signedHeaders }.
 */
export function verifyPresigned({ method, protocol, host, path, query, headers, secretFor, now = new Date() }) {
  const q = { ...query };
  const sig = q['X-Amz-Signature'];
  delete q['X-Amz-Signature'];
  if (q['X-Amz-Algorithm'] !== 'AWS4-HMAC-SHA256' || !sig) return { ok: false, reason: 'AuthorizationQueryParametersError' };
  const [accessKeyId, day, region, service] = String(q['X-Amz-Credential'] ?? '').split('/');
  const secret = secretFor(accessKeyId);
  if (!secret) return { ok: false, reason: 'InvalidAccessKeyId' };
  const date = q['X-Amz-Date'];
  const t = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +date.slice(9, 11), +date.slice(11, 13), +date.slice(13, 15));
  if (now.getTime() > t + Number(q['X-Amz-Expires']) * 1000) return { ok: false, reason: 'AccessDenied: Request has expired' };
  const signed = String(q['X-Amz-SignedHeaders'] ?? '').split(';');
  const hdrs = {};
  for (const name of signed) {
    const v = name === 'host' ? host : headers[name];
    if (v == null) return { ok: false, reason: `Falta la cabecera firmada ${name}` };
    hdrs[name] = String(v).trim();
  }
  const cq = canonicalQuery(q);
  const canonicalHeaders = signed.map((k) => `${k}:${hdrs[k]}\n`).join('');
  const canonicalRequest = [method, uriEncode(path, true), cq, canonicalHeaders, signed.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonicalRequest)].join('\n');
  const expected = createHmac('sha256', signingKey(secret, day, region, service)).update(sts).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(sig));
  const ok = a.length === b.length && timingSafeEqual(a, b);
  return ok ? { ok: true, signedHeaders: hdrs } : { ok: false, reason: 'SignatureDoesNotMatch' };
}

/** Hex SHA-256 → base64 (formato de x-amz-checksum-sha256). */
export function hexToBase64(hex) {
  return Buffer.from(hex, 'hex').toString('base64');
}
