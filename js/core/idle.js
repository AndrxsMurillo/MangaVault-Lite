/**
 * Cierre de sesión por inactividad (sin DOM: se prueba en Node con un reloj simulado).
 *
 *  - Cualquier actividad (teclado, ratón, toque, scroll, también en otra pestaña) llama a touch().
 *  - Pasado `timeoutMs - warnMs` sin actividad → onWarn(segundosRestantes) en cada tick.
 *  - Pasado `timeoutMs` → onTimeout() una sola vez.
 *  - Mientras isBusy() sea verdadero (p. ej. una subida en curso) no se avisa ni se cierra: la
 *    cuenta atrás empieza de nuevo cuando termina.
 */
export function createIdleWatcher({ timeoutMs, warnMs, now = () => Date.now(), isBusy = () => false, onWarn, onActive, onTimeout }) {
  if (!(timeoutMs > 0) || !(warnMs >= 0) || warnMs >= timeoutMs) throw new Error('Tiempos de inactividad no válidos');
  let last = now();
  let warned = false;
  let done = false;
  return {
    /** Actividad del usuario: reinicia la cuenta atrás (y quita el aviso si se mostraba). */
    touch(at = now()) {
      if (done || at < last) return;
      last = at;
      if (warned) { warned = false; onActive?.(); }
    },
    /** Llamar periódicamente (p. ej. cada segundo). */
    tick() {
      if (done) return;
      const t = now();
      if (isBusy()) { last = t; if (warned) { warned = false; onActive?.(); } return; }
      const idle = t - last;
      if (idle >= timeoutMs) { done = true; onTimeout?.(); return; }
      if (idle >= timeoutMs - warnMs) { warned = true; onWarn?.(Math.ceil((timeoutMs - idle) / 1000)); }
    },
    get idleMs() { return now() - last; },
    get finished() { return done; },
  };
}

/**
 * Aviso del fin del plan gratuito de AWS.
 * @returns {null | { daysLeft: number, urgent: boolean, endLabel: string }}
 *   null fuera del periodo de aviso (antes de `warnFrom` o a partir de `end`; si la página sigue
 *   funcionando después de `end` es que la cuenta ya pasó a plan de pago).
 */
export function freePlanNotice({ end, warnFrom }, at = Date.now()) {
  if (!end || !warnFrom) return null;
  const endTs = Date.parse(`${end}T00:00:00`);
  const fromTs = Date.parse(`${warnFrom}T00:00:00`);
  if (!Number.isFinite(endTs) || !Number.isFinite(fromTs) || at < fromTs || at >= endTs) return null;
  const daysLeft = Math.ceil((endTs - at) / 86_400_000);
  const endLabel = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(endTs));
  return { daysLeft, urgent: daysLeft <= 7, endLabel };
}
