/**
 * Cliente de la API de MangaVault Lite.
 *
 * - Cada petición lleva el token de acceso de Cognito (Authorization: Bearer). El backend lo
 *   verifica; el navegador nunca tiene credenciales de AWS.
 * - Ante un 401 se renueva el token UNA vez y se reintenta; si vuelve a fallar → sesión caducada.
 * - Las subidas van DIRECTAMENTE a S3 con una URL prefirmada que fija tamaño, tipo y SHA-256:
 *   S3 rechaza cualquier archivo que no sea exactamente el declarado.
 * - Las descargas usan una URL prefirmada de 5 minutos con Content-Disposition: attachment y
 *   el nombre original: el navegador descarga el PDF sin pasar por la API.
 */
import { CONFIG } from './config.js';

/** Servicios de MangaVault, con el nombre que ve la persona (v4.7.1: errores que dicen QUÉ falla). */
export const SERVICES = {
  api: 'el servidor de la biblioteca (API)',
  storage: 'el almacenamiento de archivos (S3)',
  auth: 'el servicio de inicio de sesión (Cognito)',
  site: 'el sitio de MangaVault (CloudFront)',
};

export class ApiError extends Error {
  constructor(status, code, message, details, service = 'api') {
    super(message);
    this.status = status; this.code = code; this.details = details; this.service = service; this.name = 'ApiError';
  }
  /** ¿Tiene sentido ofrecer «Reintentar»? (fallos de red, tiempo agotado, errores 5xx/429) */
  get retryable() { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

export const apiOffline = (service = 'api') => new ApiError(0, 'Offline', `No se pudo conectar con ${SERVICES[service]}.`, undefined, service);
export const apiTimeout = (service, secs) => new ApiError(0, 'Timeout', `${SERVICES[service][0].toUpperCase()}${SERVICES[service].slice(1)} no respondió en ${secs} s.`, undefined, service);

export class Api {
  constructor({ apiUrl, auth, onAuthExpired, timeoutMs = CONFIG.API_TIMEOUT_MS }) {
    this.apiUrl = apiUrl;
    this.auth = auth;
    this.onAuthExpired = onAuthExpired;
    this.timeoutMs = timeoutMs;
  }

  async _token(forceRefresh = false) {
    try {
      return await this.auth.getAccessToken(forceRefresh ? { forceRefresh: true } : undefined);
    } catch (err) {
      // Sin red hacia Cognito al renovar: NO es una sesión caducada; se puede reintentar.
      if (err?.code === 'NetworkError') throw new ApiError(0, 'Offline', `No se pudo conectar con ${SERVICES.auth} para renovar la sesión.`, undefined, 'auth');
      this.onAuthExpired?.();
      throw new ApiError(401, 'SessionExpired', err?.message || 'La sesión caducó', undefined, 'auth');
    }
  }

  async _call(method, path, body, retry = true) {
    const token = await this._token();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res;
    let data;
    try {
      res = await fetch(`${this.apiUrl}${path}`, {
        method, credentials: 'omit', cache: 'no-store', signal: ctrl.signal,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      data = await res.json().catch(() => ({}));
    } catch (err) {
      if (ctrl.signal.aborted) throw apiTimeout('api', Math.round(this.timeoutMs / 1000));
      throw apiOffline('api');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 && retry) {
      await this._token(true);
      return this._call(method, path, body, false);
    }
    if (!res.ok) {
      if (res.status === 401) this.onAuthExpired?.();
      const msg = res.status >= 500 ? `${SERVICES.api[0].toUpperCase()}${SERVICES.api.slice(1)} tuvo un error (${res.status}). Tus archivos no se han tocado.` : (data.message ?? `Error ${res.status}`);
      throw new ApiError(res.status, data.error ?? 'Error', msg, data.details, 'api');
    }
    return data;
  }

  library() { return this._call('GET', '/v1/library'); }
  createUpload(req) { return this._call('POST', '/v1/uploads', req); }
  completeUpload(id) { return this._call('POST', `/v1/uploads/${encodeURIComponent(id)}/complete`); }
  cancelUpload(id) { return this._call('POST', `/v1/uploads/${encodeURIComponent(id)}/cancel`).catch(() => {}); }
  download(id) { return this._call('GET', `/v1/volumes/${encodeURIComponent(id)}/download`); }
  updateMeta(id, meta) { return this._call('POST', `/v1/volumes/${encodeURIComponent(id)}/meta`, meta); }
  deleteVolumes(ids) { return this._call('POST', '/v1/volumes/delete', { ids }); }
  setRead(ids, read) { return this._call('POST', '/v1/volumes/read', { ids, read }); }
  setSeriesStatus(series, status) { return this._call('POST', '/v1/series/status', { series, status }); }
  source(id) { return this._call('GET', `/v1/volumes/${encodeURIComponent(id)}/source`); }
  createCover(id, spec) { return this._call('POST', `/v1/volumes/${encodeURIComponent(id)}/cover`, spec); }
  completeCover(id, coverId, spec) { return this._call('POST', `/v1/volumes/${encodeURIComponent(id)}/cover/${encodeURIComponent(coverId)}/complete`, spec); }
  reconcile() { return this._call('POST', '/v1/reconcile').catch(() => null); }
  logout() { return this._call('POST', '/v1/session/logout', undefined, false); }

  /**
   * PUT directo a S3 con progreso (XHR: fetch no informa del progreso de subida).
   * v4.7.1: si no hay NINGÚN progreso durante CONFIG.UPLOAD_STALL_MS, se cancela con un error claro.
   */
  put(target, blob, onProgress, signal, stallMs = CONFIG.UPLOAD_STALL_MS) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let stalled = false;
      let watchdog = null;
      const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => { stalled = true; xhr.abort(); }, stallMs); };
      const done = (fn) => (arg) => { clearTimeout(watchdog); fn(arg); };
      xhr.open('PUT', target.url);
      for (const [k, v] of Object.entries(target.headers ?? {})) xhr.setRequestHeader(k, v);
      xhr.upload.onloadstart = () => { arm(); onProgress?.(0, blob.size); };
      xhr.upload.onprogress = (e) => { arm(); if (e.lengthComputable) onProgress?.(e.loaded, e.total); };
      xhr.onload = done(() => (xhr.status >= 200 && xhr.status < 300 ? resolve()
        : reject(new ApiError(xhr.status, 'UploadFailed', `${SERVICES.storage[0].toUpperCase()}${SERVICES.storage.slice(1)} rechazó el archivo (${xhr.status}).`, undefined, 'storage'))));
      xhr.onerror = done(() => reject(new ApiError(0, 'Offline', `Se perdió la conexión con ${SERVICES.storage} durante la subida.`, undefined, 'storage')));
      xhr.onabort = done(() => reject(stalled
        ? new ApiError(0, 'Timeout', `${SERVICES.storage[0].toUpperCase()}${SERVICES.storage.slice(1)} dejó de responder durante la subida (${Math.round(stallMs / 1000)} s sin avance).`, undefined, 'storage')
        : new ApiError(0, 'Aborted', 'Subida cancelada', undefined, 'storage')));
      signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      arm();
      xhr.send(blob);
    });
  }

  /**
   * v4.7.1: comprueba que el almacenamiento (S3) responde ANTES de lanzar una descarga, para que un
   * fallo no saque a la persona de MangaVault. Pide 1 byte con la misma URL firmada (Range permitido
   * por el CORS del bucket) y cancela.
   */
  async probeStorage(url, timeoutMs = CONFIG.STORAGE_PROBE_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { range: 'bytes=0-0' }, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ctrl.signal });
      ctrl.abort(); // no hace falta el cuerpo
      if (res.status === 206 || res.status === 200) return;
      throw new ApiError(res.status, 'StorageRejected', `${SERVICES.storage[0].toUpperCase()}${SERVICES.storage.slice(1)} rechazó la descarga (${res.status}).`, undefined, 'storage');
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err?.name === 'AbortError') throw apiTimeout('storage', Math.round(timeoutMs / 1000));
      throw apiOffline('storage');
    } finally {
      clearTimeout(timer);
    }
  }
}
