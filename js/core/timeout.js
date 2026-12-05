/**
 * Tiempos máximos (v4.7.1): ninguna operación de MangaVault espera indefinidamente.
 */

/** Resuelve con `fallback` si la promesa tarda más de `ms` (p. ej. subir sin portada). */
export function orFallbackAfter(promise, ms, fallback) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(fallback), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Rechaza con `makeError()` si la promesa tarda más de `ms`. */
export function orFailAfter(promise, ms, makeError) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(makeError()), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
