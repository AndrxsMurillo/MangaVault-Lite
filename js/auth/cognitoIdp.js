/**
 * Cliente mínimo de la API pública de Cognito (cognito-idp.<región>.amazonaws.com), protocolo
 * JSON 1.1 de AWS. Sólo operaciones públicas que no necesitan credenciales de AWS:
 * InitiateAuth, RespondToAuthChallenge y RevokeToken. Nunca registra cuerpos ni contraseñas.
 */
export class IdpError extends Error {
  constructor(code, message, { network = false, status = 0 } = {}) {
    super(message);
    this.code = code;
    this.network = network;
    this.status = status;
  }
}

export async function idpCall(endpoint, operation, body, { timeoutMs = 15_000, fetchImpl = fetch } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST', credentials: 'omit', cache: 'no-store', signal: ctrl.signal,
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AWSCognitoIdentityProviderService.${operation}` },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new IdpError(e?.name === 'AbortError' ? 'Timeout' : 'NetworkError', 'No se pudo conectar con el servicio de inicio de sesión.', { network: true });
  } finally {
    clearTimeout(timer);
  }
  let data = {};
  try { data = await res.json(); } catch { /* respuesta vacía */ }
  if (!res.ok) {
    const type = String(data.__type ?? data.code ?? 'UnknownError').split('#').pop();
    throw new IdpError(type, String(data.message ?? data.Message ?? ''), { status: res.status });
  }
  return data;
}

/** Mensaje claro para la persona (sin revelar si el usuario existe). */
export function friendlyAuthError(e) {
  if (e?.network) return 'No se pudo conectar con el servicio de inicio de sesión. Revisa tu conexión e inténtalo de nuevo.';
  const msg = String(e?.message ?? '');
  switch (e?.code) {
    case 'NotAuthorizedException':
      if (/attempts exceeded/i.test(msg)) return 'Demasiados intentos fallidos. Espera unos minutos antes de volver a probar.';
      if (/session is expired|invalid session/i.test(msg)) return 'El inicio de sesión tardó demasiado. Vuelve a intentarlo.';
      if (/disabled/i.test(msg)) return 'Esta cuenta está desactivada.';
      return 'Usuario o contraseña incorrectos. Revisa e inténtalo de nuevo.';
    case 'UserNotFoundException':
      return 'Usuario o contraseña incorrectos. Revisa e inténtalo de nuevo.';
    case 'TooManyRequestsException':
    case 'LimitExceededException':
      return 'Demasiados intentos. Espera unos minutos antes de volver a probar.';
    case 'PasswordResetRequiredException':
      return 'Tu contraseña debe restablecerse. Pide al administrador una contraseña temporal.';
    case 'InvalidPasswordException':
      return 'La nueva contraseña no cumple las reglas: mínimo 14 caracteres, con mayúscula, minúscula y número.';
    case 'UnsupportedChallenge':
      return 'Tu cuenta pide un paso adicional (por ejemplo, un código de verificación). Usa «Entrar con la página de Amazon».';
    case 'UserNotConfirmedException':
      return 'La cuenta aún no está confirmada.';
    case 'InvalidParameterException':
      if (/flow not enabled|USER_SRP_AUTH/i.test(msg)) return 'El inicio de sesión integrado aún no está activado en el servidor. Usa la página de Amazon.';
      return `No se pudo iniciar sesión (${e.code}). Inténtalo de nuevo.`;
    default:
      return `No se pudo iniciar sesión (${e?.code ?? 'error'}). Inténtalo de nuevo.`;
  }
}
