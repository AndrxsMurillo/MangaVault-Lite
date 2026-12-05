/**
 * Configuración pública de MangaVault Lite (sin secretos).
 * Los identificadores de AWS (Cognito, API) se leen de ./app-config.json al arrancar.
 */
export const CONFIG = Object.freeze({
  APP_NAME: 'MangaVault Lite',
  VERSION: '4.7.1-lite',
  // v4.7.1: ninguna espera es indefinida
  API_TIMEOUT_MS: 20_000,        // cada llamada a la API (Lambda)
  STORAGE_PROBE_MS: 10_000,      // comprobación de S3 antes de una descarga
  UPLOAD_STALL_MS: 30_000,       // subida a S3 sin ningún progreso durante este tiempo → error
  COVER_TIMEOUT_MS: 25_000,      // generar una portada con PDF.js
  CONFIG_TIMEOUT_MS: 10_000,     // app-config.json

  /** Límite de un PDF (el servidor aplica el suyo; éste sólo evita esperas inútiles). */
  MAX_FILE_BYTES: 2 * 1024 ** 3,

  /** Portada automática: primera página → JPEG. */
  COVER_WIDTH: 360,
  COVER_QUALITY: 0.82,
  COVER_MAX_BYTES: 2 * 1024 ** 2,

  /** Subidas simultáneas en una subida múltiple. */
  UPLOAD_CONCURRENCY: 2,

  /** Se refresca la biblioteca (y las URLs firmadas de portadas) cada 45 min. */
  LIBRARY_REFRESH_MS: 45 * 60 * 1000,

  /** Cierre de sesión por inactividad: 15 min sin usar la página (aviso 60 s antes). */
  IDLE_LOGOUT_MS: 15 * 60 * 1000,
  IDLE_WARN_MS: 60 * 1000,

  /**
   * Fin del plan gratuito de AWS de esta cuenta (aviso dentro de la app desde `warnFrom`).
   * Si se pasa a plan de pago, poner end: null para quitar el aviso.
   */
  FREE_PLAN: Object.freeze({ end: null, warnFrom: null }),

  PDFJS: Object.freeze({
    lib: './vendor/pdfjs/pdf.min.mjs',
    worker: './vendor/pdfjs/pdf.worker.min.mjs',
    standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
    wasmUrl: './vendor/pdfjs/wasm/',
    iccUrl: './vendor/pdfjs/iccs/',
  }),
});
