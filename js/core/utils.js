/**
 * Utilidades puras (sin DOM). Se prueban en Node.
 */

/** Formatea bytes en unidades legibles (base 1024). */
export function formatBytes(bytes, decimals = 1) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : decimals)} ${units[i]}`;
}

/** Normaliza texto para búsqueda: minúsculas, sin tildes, espacios simples. */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Debounce simple. */
export function debounce(fn, wait = 200) {
  let t;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
  wrapped.flush = (...args) => { clearTimeout(t); fn(...args); };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

/** Capitaliza la primera letra de cada palabra (para títulos detectados). */
export function titleCase(text) {
  return String(text).replace(/\S+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1));
}

/**
 * Deduce manga y número de tomo a partir del nombre de archivo.
 * Ejemplos admitidos:
 *   "Mi Manga Vol 01.pdf"        → { series: "Mi Manga", volume: 1 }
 *   "mi_manga_-_tomo_3.pdf"      → { series: "Mi Manga", volume: 3 }
 *   "Mi Manga v05.pdf"           → { series: "Mi Manga", volume: 5 }
 *   "Mi Manga 12.pdf"            → { series: "Mi Manga", volume: 12 }
 *   "Historia.pdf"               → { series: "Historia", volume: 1 }
 */
export function parseFileName(fileName) {
  let base = String(fileName || '').replace(/\.pdf$/i, '');
  base = base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Elimina etiquetas entre corchetes o paréntesis: [Grupo] (2024)
  const cleaned = base.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim() || base;

  const patterns = [
    /^(.*?)[\s\-–—]*(?:vol(?:umen|ume)?|tomo|t|v)\.?\s*0*(\d{1,4})\b.*$/i,
    /^(.*?)[\s\-–—]+#?0*(\d{1,4})\s*$/,
  ];
  for (const re of patterns) {
    const m = cleaned.match(re);
    if (m && m[1].trim()) {
      return {
        series: tidySeries(m[1]),
        volume: parseInt(m[2], 10),
      };
    }
  }
  return { series: tidySeries(cleaned) || 'Sin título', volume: 1 };
}

function tidySeries(s) {
  const t = String(s).replace(/[\s\-–—:,.]+$/g, '').replace(/^[\s\-–—]+/, '').trim();
  return t && t === t.toLowerCase() ? titleCase(t) : t;
}

/** Clave de agrupación de un manga (sin tildes ni mayúsculas). */
export function seriesKey(title) {
  return normalize(title) || 'sin titulo';
}

/** Fecha corta en español: "3 dic" (este año) o "3 dic 2025"; null si no hay fecha. */
export function shortDate(ts, now = Date.now()) {
  if (!ts) return null;
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) }).format(d).replace('.', '');
}

/** Fecha y hora completas para el texto de ayuda (title). */
export function longDate(ts) {
  return ts ? new Intl.DateTimeFormat('es', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(ts)) : '';
}
