/**
 * Lógica del backend de MangaVault Lite: almacenar, organizar y descargar PDF.
 *
 * Sin DynamoDB: el estado de cada usuario vive en state/<sub>.json (bucket privado) y se
 * modifica con escrituras condicionales de S3 (ver state.mjs). El sub sale SIEMPRE del JWT.
 *
 * Objetos S3 (bucket privado):
 *   state/<sub>.json                               biblioteca, reservas y sesiones cerradas
 *   staging/<sub>/<uploadId>/pdf|cover             subidas pendientes (el ciclo de vida las borra en 1 día)
 *   library/<sub>/<volumeId>/pdf-<sha256>.pdf      archivos confirmados (+ cover-<sha256>.jpg)
 *
 * Garantías (las mismas que en la Fase 3):
 *  - CUOTA: la reserva se anota en el estado con compare-and-swap comprobando
 *    usado + reservado + tamaño ≤ límite: subidas concurrentes nunca superan el límite.
 *  - INTEGRIDAD: la URL de subida firma Content-Length y x-amz-checksum-sha256; al confirmar se
 *    comprueban tamaño, SHA-256 y bytes mágicos del objeto real y se copia con SHA-256.
 *  - SIN RESURRECCIONES: las URLs de subida sólo escriben en staging/; el tomo sólo existe tras
 *    confirmar. Un PUT tardío (p. ej. tras borrar) queda en staging/ y caduca.
 *  - BORRADO: idempotente y reanudable (marca "deleting" → borrar todas las versiones →
 *    quitar del estado, lo que libera la cuota una sola vez → verificar).
 *  - DUPLICADOS: el servidor rechaza un PDF cuyo SHA-256 ya está en la biblioteca o en subida.
 *  - ESTADO DE CADA MANGA (completo / en curso / pausado) en state.series, por clave normalizada.
 *  - CAMBIO DE PORTADA: JPEG nuevo → staging → verificación (tamaño, SHA-256, firma JPEG) → copia a
 *    library/ → confirmación atómica (con cuota) → se borra la portada anterior.
 *  - SEGUIMIENTO: cada tomo guarda readAt (marcado a mano como leído) y downloadedAt (última vez que
 *    se pidió su enlace de descarga). Se guardan en el mismo estado privado; no ocupan cuota.
 */
import { randomUUID } from 'node:crypto';
import { presign, hexToBase64 } from './sigv4.mjs';
import { StateStore, usage } from './state.mjs';
import { HttpError, assertId, validateUploadRequest, validateMeta, validateIds, validateReadRequest, validateSeriesStatus, validateCoverSpec, seriesKey } from './validate.mjs';

const KINDS = { pdf: { ext: 'pdf', type: 'application/pdf' }, cover: { ext: 'jpg', type: 'image/jpeg' } };

/** Content-Disposition para descargar con el nombre original (RFC 6266 / 5987). */
export function contentDisposition(fileName) {
  const ascii = fileName.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_').trim() || 'manga.pdf';
  const utf8 = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

export class LiteService {
  /**
   * @param {object} o
   * @param {object} o.s3   puerto S3: getObject, putObject (condicional), head, getRange, copy, listVersions, deleteVersions
   * @param {string} o.bucket
   * @param {string} o.region
   * @param {()=>object} o.credentials  credenciales temporales del rol (para firmar URLs)
   * @param {object} [o.s3Endpoint] { protocol, host, pathStyle, basePath } (sólo simulador)
   */
  constructor(o) {
    this.s3 = o.s3;
    this.bucket = o.bucket;
    this.region = o.region;
    this.credentials = o.credentials;
    this.s3Endpoint = o.s3Endpoint ?? null;
    this.limitBytes = o.limitBytes ?? 5 * 1024 ** 3;
    this.maxFileBytes = o.maxFileBytes ?? 2 * 1024 ** 3;
    this.maxCoverBytes = o.maxCoverBytes ?? 2 * 1024 ** 2;
    this.maxVolumes = o.maxVolumes ?? 5000;
    this.uploadTtl = o.uploadTtl ?? 900;
    this.downloadTtl = o.downloadTtl ?? 300;
    this.reservationGraceMs = (o.reservationGrace ?? 3600) * 1000;
    this.orphanAgeMs = (o.orphanAge ?? 900) * 1000;
    this.now = o.now ?? (() => Date.now());
    this.store = new StateStore(this.s3, o.stateOptions);
  }

  // ---------------------------------------------------------------- utilidades
  #url(method, key, { headers = {}, query = {}, expires, at }) {
    const ep = this.s3Endpoint;
    const host = ep?.host ?? `${this.bucket}.s3.${this.region}.amazonaws.com`;
    const path = ep?.pathStyle ? `${ep.basePath ?? ''}/${this.bucket}/${key}` : `/${key}`;
    return presign({ method, protocol: ep?.protocol ?? 'https:', host, path, headers, query, expires, region: this.region, credentials: this.credentials(), now: new Date(at ?? this.now()) });
  }

  async #deletePrefix(prefix) {
    const entries = (await this.s3.listVersions(prefix)).map((v) => ({ key: v.key, versionId: v.versionId }));
    for (let i = 0; i < entries.length; i += 1000) await this.s3.deleteVersions(entries.slice(i, i + 1000));
    return entries.length;
  }

  #quota(state) {
    const { used, reserved } = usage(state, this.now());
    return { limit: this.limitBytes, used, reserved, available: Math.max(0, this.limitBytes - used - reserved) };
  }

  /** Quita del estado las reservas caducadas (dentro de una actualización atómica). */
  #dropExpired(state) {
    const now = this.now();
    const gone = [];
    for (const [id, u] of Object.entries(state.uploads)) if (u.expiresAt <= now) { gone.push(id); delete state.uploads[id]; }
    return gone;
  }

  async #cleanupUploads(sub, ids) {
    for (const id of ids) await this.#deletePrefix(`staging/${sub}/${id}/`).catch(() => {});
  }

  // ---------------------------------------------------------------- Biblioteca
  async library(sub) {
    let { state } = await this.store.read(sub);
    const now = this.now();
    if (Object.values(state.uploads).some((u) => u.expiresAt <= now)) {
      const r = await this.store.update(sub, (s) => { const gone = this.#dropExpired(s); return gone.length ? { gone, s } : { noWrite: true, s }; });
      state = r.s;
      if (r.gone) await this.#cleanupUploads(sub, r.gone);
    }
    // Borrados interrumpidos hace más de 1 min: se reanudan (idempotente).
    for (const v of Object.values(state.volumes)) {
      if (v.state === 'deleting' && now - (v.deletingAt ?? 0) > 60_000) await this.deleteVolumes(sub, [v.id]).catch(() => {});
    }
    ({ state } = await this.store.read(sub));
    // Portadas: URL estable durante una hora (firma con la hora redondeada) para que el
    // navegador las reutilice desde su caché en lugar de volver a descargarlas.
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const volumes = Object.values(state.volumes).filter((v) => v.state === 'active').map((v) => ({
      id: v.id, series: v.series, volumeNumber: v.volumeNumber, title: v.title, fileName: v.fileName,
      size: v.pdf.size, sha256: v.pdf.sha256, createdAt: v.createdAt, updatedAt: v.updatedAt,
      readAt: v.readAt ?? null, downloadedAt: v.downloadedAt ?? null,
      coverUrl: v.cover ? this.#url('GET', v.cover.key, { expires: 7200, at: hour, query: { 'response-cache-control': 'private, max-age=3600', 'response-content-type': 'image/jpeg' } }).url : null,
    }));
    volumes.sort((a, b) => a.series.localeCompare(b.series, 'es') || a.volumeNumber - b.volumeNumber);
    const series = {};
    for (const [k, s] of Object.entries(state.series ?? {})) if (s?.status) series[k] = { status: s.status };
    return { quota: this.#quota(state), volumes, series };
  }

  // ---------------------------------------------------------------- Subidas
  /** Reserva cuota (atómica) y devuelve URLs PUT prefirmadas a claves de staging únicas. */
  async createUpload(sub, body) {
    const req = validateUploadRequest(body, { maxFileBytes: this.maxFileBytes, maxCoverBytes: this.maxCoverBytes });
    const uploadId = randomUUID();
    const volumeId = randomUUID();
    const now = this.now();
    const total = req.pdf.size + (req.cover?.size ?? 0);
    const r = await this.store.update(sub, (s) => {
      const gone = this.#dropExpired(s);
      const dup = Object.values(s.volumes).find((v) => v.pdf.sha256 === req.pdf.sha256)
        ?? Object.values(s.uploads).find((u) => u.pdf.sha256 === req.pdf.sha256);
      if (dup) throw new HttpError(409, 'Duplicate', 'Este PDF ya está en la biblioteca (mismo SHA-256)', { volumeId: dup.id ?? dup.volumeId, series: dup.series ?? dup.meta?.series });
      if (Object.keys(s.volumes).length + Object.keys(s.uploads).length >= this.maxVolumes) throw new HttpError(409, 'TooMany', 'Demasiados archivos');
      const q = this.#quota(s);
      if (q.used + q.reserved + total > q.limit) {
        throw new HttpError(413, 'QuotaExceeded', 'Se superaría el límite de almacenamiento', { ...q, requested: total });
      }
      s.uploads[uploadId] = {
        uploadId, volumeId, fileName: req.fileName, meta: req.meta,
        pdf: { ...req.pdf, stagingKey: `staging/${sub}/${uploadId}/pdf` },
        cover: req.cover ? { ...req.cover, stagingKey: `staging/${sub}/${uploadId}/cover` } : null,
        createdAt: now, expiresAt: now + this.uploadTtl * 1000 + this.reservationGraceMs,
      };
      return { gone };
    });
    await this.#cleanupUploads(sub, r.gone);
    const sign = (kind, f) => {
      const headers = { 'content-type': KINDS[kind].type, 'x-amz-checksum-sha256': hexToBase64(f.sha256) };
      const signed = this.#url('PUT', `staging/${sub}/${uploadId}/${kind}`, { headers: { ...headers, 'content-length': f.size }, expires: this.uploadTtl });
      return { url: signed.url, method: 'PUT', headers, expiresAt: signed.expiresAt };
    };
    return { uploadId, volumeId, pdf: sign('pdf', req.pdf), cover: req.cover ? sign('cover', req.cover) : null };
  }

  /** Comprueba el objeto real en staging: tamaño, SHA-256 y formato. */
  async #verifyStaged(spec, kind) {
    const head = await this.s3.head(spec.stagingKey);
    if (!head) return 'NotUploaded';
    if (head.size !== spec.size) return 'SizeMismatch';
    if (head.checksumSha256 !== hexToBase64(spec.sha256)) return 'ChecksumMismatch';
    const magic = Buffer.from(await this.s3.getRange(spec.stagingKey, 0, 1023));
    const ok = kind === 'pdf' ? magic.subarray(0, 1024).includes(Buffer.from('%PDF-')) : magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff;
    return ok ? null : 'BadFormat';
  }

  async #copyVerified(src, dst, spec) {
    await this.s3.copy(src, dst);
    const lib = await this.s3.head(dst);
    return !!lib && lib.size === spec.size && lib.checksumSha256 === hexToBase64(spec.sha256);
  }

  async completeUpload(sub, uploadId) {
    assertId(uploadId, 'uploadId');
    const { state } = await this.store.read(sub);
    const up = state.uploads[uploadId];
    if (!up) {
      const done = Object.values(state.volumes).find((v) => v.uploadId === uploadId);
      if (done) return { ok: true, already: true, volumeId: done.id };
      throw new HttpError(404, 'UploadNotFound', 'Subida no encontrada, cancelada o caducada');
    }
    const cancel = async (status, code, msg) => {
      await this.store.update(sub, (s) => { delete s.uploads[uploadId]; });
      await this.#cleanupUploads(sub, [uploadId]);
      throw new HttpError(status, code, msg);
    };
    const pdfErr = await this.#verifyStaged(up.pdf, 'pdf');
    if (pdfErr === 'NotUploaded') throw new HttpError(409, 'NotUploaded', 'El PDF aún no se ha subido');
    const msgs = { SizeMismatch: 'El tamaño real no coincide', ChecksumMismatch: 'La huella SHA-256 del archivo subido no coincide', BadFormat: 'El archivo no es un PDF' };
    if (pdfErr) await cancel(422, pdfErr, msgs[pdfErr]);
    // La portada es opcional: si falta o no es válida, el tomo se guarda sin ella.
    let cover = null;
    if (up.cover && !(await this.#verifyStaged(up.cover, 'cover'))) cover = up.cover;

    const base = `library/${sub}/${up.volumeId}/`;
    const pdfKey = `${base}pdf-${up.pdf.sha256}.pdf`;
    const coverKey = cover ? `${base}cover-${cover.sha256}.jpg` : null;
    if (!(await this.#copyVerified(up.pdf.stagingKey, pdfKey, up.pdf))
      || (cover && !(await this.#copyVerified(cover.stagingKey, coverKey, cover)))) {
      await this.#deletePrefix(base).catch(() => {});
      throw new HttpError(503, 'CopyFailed', 'Error al guardar; reinténtalo');
    }
    const now = this.now();
    let result;
    try {
      result = await this.store.update(sub, (s) => {
        const u = s.uploads[uploadId];
        if (!u) throw new HttpError(410, 'UploadClosed', 'La subida se canceló o caducó');
        delete s.uploads[uploadId];
        const q = this.#quota(s);   // ya sin esta reserva
        const size = u.pdf.size + (cover?.size ?? 0);
        if (q.used + q.reserved + size > q.limit) throw new HttpError(413, 'QuotaExceeded', 'La reserva caducó y ya no hay espacio');
        if (Object.values(s.volumes).some((v) => v.pdf.sha256 === u.pdf.sha256)) throw new HttpError(409, 'Duplicate', 'Este PDF ya está en la biblioteca');
        s.volumes[u.volumeId] = {
          id: u.volumeId, uploadId, ...u.meta, fileName: u.fileName, state: 'active',
          pdf: { key: pdfKey, size: u.pdf.size, sha256: u.pdf.sha256 },
          cover: cover ? { key: coverKey, size: cover.size, sha256: cover.sha256 } : null,
          createdAt: now, updatedAt: now,
        };
        return { ok: true, volumeId: u.volumeId, cover: !!cover };
      });
    } catch (e) {
      // No se confirmó: lo copiado no está referenciado y se borra; la reserva ya no existe.
      await this.#deletePrefix(base).catch(() => {});
      await this.store.update(sub, (s) => { if (!s.uploads[uploadId]) return { noWrite: true }; delete s.uploads[uploadId]; }).catch(() => {});
      await this.#cleanupUploads(sub, [uploadId]);
      throw e;
    }
    await this.#cleanupUploads(sub, [uploadId]);
    return result;
  }

  /** Cancela una subida pendiente y libera su reserva (idempotente). */
  async cancelUpload(sub, uploadId) {
    assertId(uploadId, 'uploadId');
    await this.store.update(sub, (s) => { if (!s.uploads[uploadId]) return { noWrite: true }; delete s.uploads[uploadId]; });
    await this.#cleanupUploads(sub, [uploadId]);
    return { ok: true };
  }

  // ---------------------------------------------------------------- Organización
  async updateMeta(sub, volumeId, body) {
    assertId(volumeId, 'volumeId');
    const meta = validateMeta(body);
    return this.store.update(sub, (s) => {
      const v = s.volumes[volumeId];
      if (!v || v.state !== 'active') throw new HttpError(404, 'NotFound', 'Tomo no encontrado');
      Object.assign(v, meta, { updatedAt: this.now() });
      return { ok: true };
    });
  }

  /** Estado de un manga (o null para quitarlo). Sólo para mangas que existen en la biblioteca. */
  async setSeriesStatus(sub, body) {
    const { key, status } = validateSeriesStatus(body);
    const now = this.now();
    return this.store.update(sub, (s) => {
      if (!Object.values(s.volumes).some((v) => v.state === 'active' && seriesKey(v.series) === key)) throw new HttpError(404, 'NotFound', 'Ese manga no está en la biblioteca');
      s.series ??= {};
      if ((s.series[key]?.status ?? null) === status) return { noWrite: true, ok: true, key, status };
      if (status) s.series[key] = { status, updatedAt: now };
      else delete s.series[key];
      return { ok: true, key, status };
    });
  }

  /** URL de lectura del PDF (sin «descargar como archivo» y sin anotar descarga): para elegir portada. */
  async source(sub, volumeId) {
    assertId(volumeId, 'volumeId');
    const { state } = await this.store.read(sub);
    const v = state.volumes[volumeId];
    if (!v || v.state !== 'active') throw new HttpError(404, 'NotFound', 'Archivo no disponible');
    const signed = this.#url('GET', v.pdf.key, { expires: this.downloadTtl, query: { 'response-content-type': 'application/pdf' } });
    return { url: signed.url, expiresAt: signed.expiresAt, size: v.pdf.size };
  }

  /** Paso 1 del cambio de portada: URL PUT prefirmada a una clave de staging nueva. */
  async createCover(sub, volumeId, body) {
    assertId(volumeId, 'volumeId');
    const spec = validateCoverSpec(body, this.maxCoverBytes);
    const { state } = await this.store.read(sub);
    const v = state.volumes[volumeId];
    if (!v || v.state !== 'active') throw new HttpError(404, 'NotFound', 'Archivo no disponible');
    const coverId = randomUUID();
    const headers = { 'content-type': KINDS.cover.type, 'x-amz-checksum-sha256': hexToBase64(spec.sha256) };
    const signed = this.#url('PUT', `staging/${sub}/cover-${coverId}/cover`, { headers: { ...headers, 'content-length': spec.size }, expires: this.uploadTtl });
    return { coverId, put: { url: signed.url, method: 'PUT', headers, expiresAt: signed.expiresAt } };
  }

  /** Paso 2: verifica el JPEG subido, lo copia a library/ y lo confirma (respetando la cuota). */
  async completeCover(sub, volumeId, coverId, body) {
    assertId(volumeId, 'volumeId');
    assertId(coverId, 'coverId');
    const spec = validateCoverSpec(body, this.maxCoverBytes);
    const stagingKey = `staging/${sub}/cover-${coverId}/cover`;
    const err = await this.#verifyStaged({ ...spec, stagingKey }, 'cover');
    const msgs = { NotUploaded: 'La portada aún no se ha subido', SizeMismatch: 'El tamaño real no coincide', ChecksumMismatch: 'La huella SHA-256 no coincide', BadFormat: 'La portada no es un JPEG' };
    if (err) {
      if (err !== 'NotUploaded') await this.#deletePrefix(`staging/${sub}/cover-${coverId}/`).catch(() => {});
      throw new HttpError(err === 'NotUploaded' ? 409 : 422, err, msgs[err]);
    }
    const key = `library/${sub}/${volumeId}/cover-${spec.sha256}.jpg`;
    if (!(await this.#copyVerified(stagingKey, key, spec))) throw new HttpError(503, 'CopyFailed', 'Error al guardar; reinténtalo');
    let old = null;
    try {
      await this.store.update(sub, (s) => {
        const v = s.volumes[volumeId];
        if (!v || v.state !== 'active') throw new HttpError(404, 'NotFound', 'El archivo ya no existe');
        if (v.cover?.key === key) return { noWrite: true };
        const q = this.#quota(s);
        if (q.used + q.reserved - (v.cover?.size ?? 0) + spec.size > q.limit) throw new HttpError(413, 'QuotaExceeded', 'No hay espacio para la portada nueva');
        old = v.cover?.key ?? null;
        v.cover = { key, size: spec.size, sha256: spec.sha256 };
        v.updatedAt = this.now();
      });
    } catch (e) {
      const { state } = await this.store.read(sub).catch(() => ({ state: null }));
      if (state?.volumes?.[volumeId]?.cover?.key !== key) await this.#deletePrefix(key).catch(() => {});
      await this.#deletePrefix(`staging/${sub}/cover-${coverId}/`).catch(() => {});
      throw e;
    }
    await this.#deletePrefix(`staging/${sub}/cover-${coverId}/`).catch(() => {});
    if (old && old !== key) await this.#deletePrefix(old).catch(() => {});   // si falla, la reconciliación la limpia
    return { ok: true, volumeId, cover: { size: spec.size, sha256: spec.sha256 } };
  }

  /** Marca o desmarca varios tomos como leídos. Los ids que no existen se ignoran. */
  async setRead(sub, body) {
    const { ids, read } = validateReadRequest(body);
    const now = this.now();
    return this.store.update(sub, (s) => {
      const changed = [];
      for (const id of ids) {
        const v = s.volumes[id];
        if (!v || v.state !== 'active' || !!v.readAt === read) continue;
        v.readAt = read ? now : null;
        changed.push(id);
      }
      return changed.length ? { ok: true, changed, readAt: read ? now : null } : { noWrite: true, ok: true, changed, readAt: read ? now : null };
    });
  }

  // ---------------------------------------------------------------- Descarga
  async download(sub, volumeId) {
    assertId(volumeId, 'volumeId');
    // Se anota la fecha de descarga en la misma operación atómica que comprueba que el tomo existe.
    const now = this.now();
    const v = await this.store.update(sub, (s) => {
      const vol = s.volumes[volumeId];
      if (!vol || vol.state !== 'active') throw new HttpError(404, 'NotFound', 'Archivo no disponible');
      vol.downloadedAt = now;
      return { ...vol, pdf: { ...vol.pdf } };
    });
    const signed = this.#url('GET', v.pdf.key, {
      expires: this.downloadTtl,
      query: { 'response-content-type': 'application/pdf', 'response-content-disposition': contentDisposition(v.fileName) },
    });
    return { url: signed.url, expiresAt: signed.expiresAt, fileName: v.fileName, size: v.pdf.size, sha256: v.pdf.sha256, downloadedAt: now };
  }

  // ---------------------------------------------------------------- Borrado definitivo
  /** Borra uno o varios tomos: PDF y portada (todas las versiones) y libera su espacio. */
  async deleteVolumes(sub, ids) {
    ids = ids.map((id) => assertId(id, 'id'));
    const now = this.now();
    // 1) Marca atómica "deleting" (deja de mostrarse y de descargarse; la cuota se libera al final).
    const marked = await this.store.update(sub, (s) => {
      const found = [];
      for (const id of ids) {
        const v = s.volumes[id];
        if (!v) continue;
        if (v.state !== 'deleting') { v.state = 'deleting'; v.deletingAt = now; }
        found.push(id);
      }
      return found.length ? { found } : { noWrite: true, found };
    });
    const deleted = [];
    let freedBytes = 0;
    for (const id of marked.found) {
      // 2) Borrar TODO bajo library/<sub>/<id>/ (también versiones antiguas, si alguien activó el versionado).
      const prefix = `library/${sub}/${id}/`;
      await this.#deletePrefix(prefix);
      if ((await this.s3.listVersions(prefix)).length) throw new HttpError(503, 'DeleteIncomplete', 'No se pudo borrar todo; reinténtalo');
      // 3) Quitar del estado (libera la cuota exactamente una vez).
      const r = await this.store.update(sub, (s) => {
        const v = s.volumes[id];
        if (!v) return { noWrite: true, bytes: 0 };
        delete s.volumes[id];
        return { bytes: v.pdf.size + (v.cover?.size ?? 0) };
      });
      freedBytes += r.bytes;
      deleted.push(id);
    }
    const { state } = await this.store.read(sub);
    return { deleted, alreadyGone: ids.filter((id) => !marked.found.includes(id)), freedBytes, quota: this.#quota(state) };
  }

  /** Borra objetos de library/ que ningún tomo referencia (p. ej. tras un fallo a mitad de confirmar). */
  async reconcile(sub) {
    const { state } = await this.store.read(sub);
    const keep = new Set();
    for (const v of Object.values(state.volumes)) { keep.add(v.pdf.key); if (v.cover) keep.add(v.cover.key); }
    const pending = new Set(Object.values(state.uploads).map((u) => u.volumeId));
    const now = this.now();
    const orphans = (await this.s3.listVersions(`library/${sub}/`)).filter((o) => !keep.has(o.key)
      && !pending.has(o.key.split('/')[2]) && now - (o.lastModified ?? now) > this.orphanAgeMs);
    for (let i = 0; i < orphans.length; i += 1000) await this.s3.deleteVersions(orphans.slice(i, i + 1000).map((o) => ({ key: o.key, versionId: o.versionId })));
    return { removed: orphans.length };
  }

  // ---------------------------------------------------------------- Sesión
  async isRevoked(sub, ids) {
    const { state } = await this.store.read(sub);
    const nowS = Math.floor(this.now() / 1000);
    return ids.some((id) => (state.revoked[id] ?? 0) > nowS);
  }

  /** Cierre de sesión en el servidor: los tokens de esa sesión dejan de valer al momento. */
  async logout(claims) {
    const id = claims.origin_jti ?? claims.jti;
    if (!id) return { ok: true };
    const nowS = Math.floor(this.now() / 1000);
    await this.store.update(claims.sub, (s) => {
      for (const [k, exp] of Object.entries(s.revoked)) if (exp <= nowS) delete s.revoked[k];
      s.revoked[id] = (claims.exp ?? nowS) + 120;
    });
    return { ok: true };
  }
}
