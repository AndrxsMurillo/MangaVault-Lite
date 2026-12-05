/**
 * SRP-6a para Amazon Cognito (flujo USER_SRP_AUTH), sólo con BigInt y WebCrypto.
 * Sin WebAssembly, sin dependencias, sin tocar almacenamiento.
 *
 * Sigue el algoritmo de las implementaciones de referencia (AWS Amplify /
 * amazon-cognito-identity-js «AuthenticationHelper» y pycognito «AWSSRP»):
 *   N  = grupo de 3072 bits de RFC 5054 (= RFC 3526 grupo 15), g = 2
 *   k  = H(00‖N ‖ 02)                       (hex, con el relleno de padHex)
 *   A  = g^a mod N                           (a: 128 bytes aleatorios)
 *   u  = H(pad(A) ‖ pad(B))
 *   x  = H(pad(salt) ‖ H(poolName ‖ userId ‖ ":" ‖ contraseña))
 *   S  = (B − k·g^x)^(a + u·x) mod N
 *   K  = HKDF-SHA256(ikm = pad(S), salt = pad(u), info = "Caldera Derived Key")[0..16)
 *   firma = Base64(HMAC-SHA256(K, poolName ‖ userId ‖ secretBlock ‖ timestamp))
 * La contraseña sólo se usa dentro de computeClaim() y no se conserva.
 */

const N_HEX = 'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';
export const N = BigInt('0x' + N_HEX);
export const G = 2n;

const enc = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

// ---------------------------------------------------------------- conversiones
export function hexToBytes(hex) {
  if (hex.length % 2) hex = '0' + hex;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
function b64ToBytes(b64) {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * Hex «con signo positivo» como lo hacen Amplify/pycognito: longitud par y, si el primer
 * dígito es ≥ 8, se antepone «00» para que no se interprete como negativo.
 */
export function padHex(value) {
  let hex = typeof value === 'bigint' ? value.toString(16) : String(value).toLowerCase();
  if (hex.length % 2) hex = '0' + hex;
  else if ('89abcdef'.includes(hex[0])) hex = '00' + hex;
  return hex;
}

const mod = (a, m) => ((a % m) + m) % m;
export function modPow(base, exp, m) {
  let result = 1n;
  base = mod(base, m);
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % m;
    base = (base * base) % m;
    exp >>= 1n;
  }
  return result;
}

async function sha256(bytes) { return new Uint8Array(await subtle().digest('SHA-256', bytes)); }
async function hexHash(hex) { return bytesToHex(await sha256(hexToBytes(hex))).padStart(64, '0'); }
async function hmac(keyBytes, msgBytes) {
  const key = await subtle().importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', key, msgBytes));
}

/** HKDF de Cognito: un único bloque, recortado a 16 bytes. */
export async function computeHkdf(ikm, salt) {
  const prk = await hmac(salt, ikm);
  const okm = await hmac(prk, concat(enc.encode('Caldera Derived Key'), Uint8Array.of(1)));
  return okm.slice(0, 16);
}

let kCache;
export async function kValue() {
  if (kCache == null) kCache = BigInt('0x' + await hexHash('00' + N_HEX + '0' + G.toString(16)));
  return kCache;
}

export async function computeU(A, B) {
  return BigInt('0x' + await hexHash(padHex(A) + padHex(B)));
}

/** Fecha en el formato que exige Cognito: «Fri Dec 4 16:03:07 UTC 2026» (día sin cero). */
export function cognitoTimestamp(d = new Date()) {
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p2 = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} UTC ${d.getUTCFullYear()}`;
}

export function randomSmallA() {
  const bytes = new Uint8Array(128);
  globalThis.crypto.getRandomValues(bytes);
  return BigInt('0x' + bytesToHex(bytes)) % N;
}

/**
 * Cliente SRP para un intento de inicio de sesión.
 * @param {string} userPoolId  p. ej. «us-east-1_AbCdEf123»
 * @param {bigint} [smallA]    sólo para pruebas con valores fijos
 */
export function createSrpClient(userPoolId, smallA) {
  const poolName = String(userPoolId).split('_')[1];
  if (!poolName) throw new Error('userPoolId no válido');
  let a = smallA ?? randomSmallA();
  let A = modPow(G, a, N);
  // Por la propia definición de SRP, A no puede ser múltiplo de N.
  while (A % N === 0n) { a = randomSmallA(); A = modPow(G, a, N); }

  return {
    /** SRP_A para InitiateAuth (hex sin relleno, como Amplify). */
    srpA: A.toString(16),

    /** Clave HKDF (exportada para pruebas con vectores fijos). */
    async passwordAuthenticationKey({ userId, password, srpB, salt }) {
      const B = BigInt('0x' + srpB);
      if (B % N === 0n) throw new Error('SRP: B no válido');
      const u = await computeU(A, B);
      if (u === 0n) throw new Error('SRP: U no válido');
      const k = await kValue();
      const inner = bytesToHex(await sha256(enc.encode(`${poolName}${userId}:${password}`))).padStart(64, '0');
      const x = BigInt('0x' + await hexHash(padHex(salt) + inner));
      const S = modPow(mod(B - k * modPow(G, x, N), N), a + u * x, N);
      return computeHkdf(hexToBytes(padHex(S)), hexToBytes(padHex(u)));
    },

    /**
     * Respuesta al reto PASSWORD_VERIFIER.
     * @returns {Promise<{USERNAME:string, PASSWORD_CLAIM_SECRET_BLOCK:string, PASSWORD_CLAIM_SIGNATURE:string, TIMESTAMP:string}>}
     */
    async computeClaim({ userId, password, srpB, salt, secretBlock, timestamp = cognitoTimestamp() }) {
      const key = await this.passwordAuthenticationKey({ userId, password, srpB, salt });
      const msg = concat(enc.encode(poolName), enc.encode(userId), b64ToBytes(secretBlock), enc.encode(timestamp));
      const signature = bytesToB64(await hmac(key, msg));
      key.fill(0);
      return { USERNAME: userId, PASSWORD_CLAIM_SECRET_BLOCK: secretBlock, PASSWORD_CLAIM_SIGNATURE: signature, TIMESTAMP: timestamp };
    },
  };
}
