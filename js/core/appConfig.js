/**
 * Configuración PÚBLICA del modo remoto, leída de ./app-config.json.
 * Sólo contiene identificadores públicos (dominio de Cognito, client id público,
 * URL de la API). Nunca secretos. Sin configuración válida la app no arranca (Lite no tiene
 * modo local: sólo biblioteca privada con inicio de sesión).
 */
const isLocalHost = (u) => ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);

function checkUrl(value, what) {
  let u;
  try { u = new URL(value); } catch { throw new Error(`${what}: URL no válida`); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u))) {
    throw new Error(`${what} debe usar HTTPS`);
  }
  return u.toString().replace(/\/$/, '');
}

function integrated(c) {
  if (!c.idpEndpoint || !c.userPoolId) return {};
  if (!/^[a-z]{2}-[a-z]+-\d_[0-9A-Za-z]+$/.test(String(c.userPoolId))) throw new Error('userPoolId no válido');
  const u = new URL(checkUrl(c.idpEndpoint, 'cognito.idpEndpoint'));
  // Sólo el servicio oficial de Cognito (o el simulador local en las pruebas).
  if (u.protocol === 'https:' && !/^cognito-idp\.[a-z]{2}-[a-z]+-\d\.amazonaws\.com$/.test(u.hostname)) throw new Error('cognito.idpEndpoint no es de Cognito');
  return { idpEndpoint: u.toString(), userPoolId: c.userPoolId };
}

export function validateAppConfig(raw) {
  if (!raw || raw.mode !== 'remote') return null;
  const c = raw.cognito ?? {};
  if (typeof c.clientId !== 'string' || !/^[A-Za-z0-9-_]{1,128}$/.test(c.clientId)) throw new Error('clientId no válido');
  // Un "client secret" no debe existir jamás en el navegador.
  if ('clientSecret' in c || 'secret' in raw) throw new Error('La configuración contiene un secreto: rechazada');
  return {
    mode: 'remote',
    region: String(raw.region ?? ''),
    apiUrl: checkUrl(raw.apiUrl, 'apiUrl'),
    cognito: {
      domain: checkUrl(c.domain, 'cognito.domain'),
      clientId: c.clientId,
      redirectUri: checkUrl(c.redirectUri, 'redirectUri') + (String(c.redirectUri).endsWith('/') ? '/' : ''),
      logoutUri: checkUrl(c.logoutUri ?? c.redirectUri, 'logoutUri') + (String(c.logoutUri ?? c.redirectUri).endsWith('/') ? '/' : ''),
      scopes: Array.isArray(c.scopes) ? c.scopes.filter((s) => /^[a-z.:/_-]+$/i.test(s)) : ['openid', 'email'],
      // v4.7: inicio de sesión integrado (API pública de Cognito, SRP). Opcional: sin estos
      // datos la app usa sólo la página de Amazon, como en v4.6.
      ...integrated(c),
    },
    // 'integrated' (formulario + respaldo en la página de Amazon) | 'hosted' (sólo la página de Amazon)
    loginMode: raw.loginMode === 'hosted' || !integrated(c).idpEndpoint ? 'hosted' : 'integrated',
    simulated: raw.simulated === true,
  };
}

/**
 * Carga app-config.json.
 * - 404 o contenido no válido → null («esta copia no está configurada»).
 * - v4.7.1: sin conexión o sin respuesta en `timeoutMs` → error con code 'Unreachable' (no se
 *   confunde un fallo de red con una configuración ausente).
 */
export async function loadAppConfig(url = './app-config.json', timeoutMs = 10_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
  } catch {
    clearTimeout(timer);
    throw Object.assign(new Error(ctrl.signal.aborted ? 'El sitio de MangaVault (CloudFront) no respondió a tiempo.' : 'No se pudo conectar con el sitio de MangaVault (CloudFront).'), { code: 'Unreachable' });
  }
  try {
    if (!res.ok) return null;
    return validateAppConfig(await res.json());
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof TypeError) return null;
    if (err?.name === 'AbortError') throw Object.assign(new Error('El sitio de MangaVault (CloudFront) no respondió a tiempo.'), { code: 'Unreachable' });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
