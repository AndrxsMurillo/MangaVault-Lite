/**
 * Modelo de la biblioteca en memoria (sin DOM, se prueba en Node).
 * La fuente de verdad es el servidor; aquí sólo se agrupa, ordena y busca.
 */
import { normalize, seriesKey } from './utils.js';

/** Agrupa tomos por manga. Devuelve [{ key, title, volumes[], size, cover, updatedAt, readCount }]. */
export function groupSeries(volumes) {
  const map = new Map();
  for (const v of volumes) {
    const key = seriesKey(v.series);
    let s = map.get(key);
    if (!s) { s = { key, title: v.series, volumes: [], size: 0, updatedAt: 0, readCount: 0 }; map.set(key, s); }
    s.volumes.push(v);
    s.size += v.size;
    if (v.readAt) s.readCount++;
    s.updatedAt = Math.max(s.updatedAt, v.updatedAt ?? v.createdAt ?? 0);
  }
  for (const s of map.values()) {
    s.volumes.sort((a, b) => a.volumeNumber - b.volumeNumber || a.fileName.localeCompare(b.fileName, 'es'));
    s.cover = s.volumes.find((v) => v.coverUrl)?.coverUrl ?? null;
  }
  return [...map.values()].sort((a, b) => a.title.localeCompare(b.title, 'es', { sensitivity: 'base' }));
}

export function volumeLabel(v) {
  return `Tomo ${Number.isInteger(v.volumeNumber) ? v.volumeNumber : v.volumeNumber.toString().replace('.', ',')}`;
}

/** Texto buscable de un tomo: manga, título, nombre de archivo y "tomo N" / "vol N". */
export function haystack(v) {
  return normalize(`${v.series} ${v.title ?? ''} ${v.fileName} tomo ${v.volumeNumber} vol ${v.volumeNumber}`);
}

/** Búsqueda instantánea: todas las palabras deben aparecer (sin tildes ni mayúsculas). */
export function search(volumes, query) {
  const words = normalize(query).split(' ').filter(Boolean);
  if (!words.length) return volumes;
  return volumes.filter((v) => { const h = haystack(v); return words.every((w) => h.includes(w)); });
}

/**
 * Prepara una subida múltiple: detecta duplicados (SHA-256) contra la biblioteca y dentro
 * del propio lote, y comprueba si cabe en el espacio disponible.
 * @param {{sha256:string,size:number}[]} items
 */
export function planUploads(items, volumes, available) {
  const known = new Map(volumes.map((v) => [v.sha256, v]));
  const seen = new Set();
  let bytes = 0;
  return items.map((it) => {
    const dup = known.get(it.sha256);
    if (dup) return { ...it, status: 'duplicate', duplicateOf: dup };
    if (seen.has(it.sha256)) return { ...it, status: 'duplicate-batch' };
    seen.add(it.sha256);
    bytes += it.size;
    return { ...it, status: bytes > available ? 'no-space' : 'ok' };
  });
}

/** Primer tomo sin leer de un manga (en orden de tomo), o null si están todos leídos. */
export function nextUnread(series) {
  return series.volumes.find((v) => !v.readAt) ?? null;
}

/**
 * «Seguir leyendo»: por cada manga con tomos pendientes, su siguiente tomo. Primero los que llevas
 * a medias (algún tomo leído), después el resto; dentro de cada grupo, los añadidos más recientes.
 */
export function continueReading(series) {
  return series
    .map((s) => ({ series: s, next: nextUnread(s) }))
    .filter((x) => x.next)
    .sort((a, b) => (b.series.readCount > 0) - (a.series.readCount > 0) || b.series.updatedAt - a.series.updatedAt);
}

/** Filtros de lectura. 'all' | 'unread' | 'read'. */
export const READ_FILTERS = [
  { id: 'all', label: 'Todos' },
  { id: 'unread', label: 'No leídos' },
  { id: 'read', label: 'Leídos' },
];

export function filterRead(volumes, mode) {
  if (mode === 'read') return volumes.filter((v) => v.readAt);
  if (mode === 'unread') return volumes.filter((v) => !v.readAt);
  return volumes;
}

/** Mangas según el filtro: 'unread' = con algún tomo sin leer; 'read' = todos sus tomos leídos. */
export function filterSeries(series, mode) {
  if (mode === 'read') return series.filter((s) => s.readCount === s.volumes.length);
  if (mode === 'unread') return series.filter((s) => s.readCount < s.volumes.length);
  return series;
}

/**
 * Tomos que faltan: números enteros entre 1 y el mayor tomo que tienes y que no están.
 * Los especiales con decimales (12.5) no cuentan. Con numeraciones absurdas (> 2000) no se calcula.
 */
export function missingVolumes(series) {
  const have = new Set(series.volumes.map((v) => v.volumeNumber).filter((n) => Number.isInteger(n) && n > 0));
  const max = Math.max(0, ...have);
  if (max > 2000) return [];
  const out = [];
  for (let n = 1; n <= max; n++) if (!have.has(n)) out.push(n);
  return out;
}

/** «Faltan: Tomo 3, 5 y 7» (corto, para la cabecera). */
export function missingLabel(nums, max = 6) {
  if (!nums.length) return '';
  const shown = nums.slice(0, max).join(', ');
  return nums.length > max ? `${shown} y ${nums.length - max} más` : shown.replace(/, (\d+)$/, ' y $1');
}

/** Estados de un manga (los guarda el servidor). */
export const SERIES_STATUS = [
  { id: 'complete', label: 'Completo', plural: 'Completos' },
  { id: 'ongoing', label: 'En curso', plural: 'En curso' },
  { id: 'paused', label: 'Pausado', plural: 'Pausados' },
];
export const statusLabel = (id) => SERIES_STATUS.find((s) => s.id === id)?.label ?? '';

/**
 * Manga para la cabecera de la biblioteca (v4.6, sólo presentación): el último que leíste
 * (tomo con `readAt` más reciente); si aún no has leído nada, el último que subiste.
 */
export function featuredSeries(series) {
  let best = null; let bestAt = -1; let reason = 'recent';
  for (const s of series) for (const v of s.volumes) if (v.readAt && v.readAt > bestAt) { best = s; bestAt = v.readAt; reason = 'read'; }
  if (!best) for (const s of series) if (s.updatedAt > bestAt) { best = s; bestAt = s.updatedAt; }
  return best ? { series: best, reason } : null;
}
