/**
 * Validación estricta de todo lo que llega del cliente (nunca se confía en él).
 */
export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message); this.status = status; this.code = code; this.details = details;
  }
}

export const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const SHA_RE = /^[0-9a-f]{64}$/;

export function assertId(v, what = 'identificador') {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new HttpError(400, 'BadRequest', `${what} no válido`);
  return v;
}

/** Texto visible: sin caracteres de control, recortado. */
export function text(v, max = 120) {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}

const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function fileSpec(f, max, what) {
  if (!f || typeof f !== 'object') throw new HttpError(400, 'BadRequest', `${what} no válido`);
  if (!int(f.size, 1, max)) throw new HttpError(400, 'BadRequest', `Tamaño de ${what} no válido (1–${max} bytes)`);
  if (typeof f.sha256 !== 'string' || !SHA_RE.test(f.sha256)) throw new HttpError(400, 'BadRequest', `sha256 de ${what} no válido`);
  return { size: f.size, sha256: f.sha256 };
}

export function validateMeta(b) {
  const series = text(b?.series);
  if (!series) throw new HttpError(400, 'BadRequest', 'El nombre del manga es obligatorio');
  const n = Number(b?.volumeNumber);
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw new HttpError(400, 'BadRequest', 'Número de tomo no válido');
  return { series, volumeNumber: Math.round(n * 100) / 100, title: text(b?.title) };
}

/** Petición de subida: un PDF (obligatorio) y su portada (opcional, JPEG generado en el navegador). */
export function validateUploadRequest(b, { maxFileBytes, maxCoverBytes }) {
  if (!b || typeof b !== 'object') throw new HttpError(400, 'BadRequest', 'Cuerpo no válido');
  const fileName = text(b.fileName, 255);
  if (!fileName || !/\.pdf$/i.test(fileName)) throw new HttpError(400, 'BadRequest', 'Sólo se admiten archivos .pdf');
  return {
    fileName,
    meta: validateMeta(b),
    pdf: fileSpec(b.pdf, maxFileBytes, 'PDF'),
    cover: b.cover == null ? null : fileSpec(b.cover, maxCoverBytes, 'portada'),
  };
}

/** Clave de un manga: igual que js/core/utils.js → seriesKey (minúsculas, sin tildes, espacios simples). */
export function seriesKey(title) {
  return String(title ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim() || 'sin titulo';
}

export const SERIES_STATUS = ['complete', 'ongoing', 'paused'];

/** Estado de un manga: { series: "<nombre>", status: 'complete'|'ongoing'|'paused'|null }. */
export function validateSeriesStatus(b) {
  const series = text(b?.series);
  if (!series) throw new HttpError(400, 'BadRequest', 'Falta el nombre del manga');
  if (b.status !== null && !SERIES_STATUS.includes(b.status)) throw new HttpError(400, 'BadRequest', 'Estado no válido (complete, ongoing, paused o null)');
  return { key: seriesKey(series), status: b.status };
}

/** Portada nueva: { size, sha256 } de un JPEG generado en el navegador. */
export function validateCoverSpec(b, maxCoverBytes) {
  return fileSpec(b, maxCoverBytes, 'portada');
}

/** Marcar como leído / no leído: { ids: [...], read: true|false }. */
export function validateReadRequest(b) {
  if (typeof b?.read !== 'boolean') throw new HttpError(400, 'BadRequest', 'Falta "read" (true o false)');
  return { ids: validateIds(b), read: b.read };
}

export function validateIds(b, max = 500) {
  const ids = b?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > max) throw new HttpError(400, 'BadRequest', `Lista de ids no válida (1–${max})`);
  return [...new Set(ids.map((id) => assertId(id, 'id')))];
}
