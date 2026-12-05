/**
 * Color dominante de una portada, para teñir la cabecera de cada manga.
 * Se descarga la portada aparte (fetch CORS sin caché) para poder leer sus píxeles; si algo
 * falla (sin portada, CORS, imagen dañada) se devuelve null y se usa el color morado de siempre.
 * El resultado se guarda en memoria por URL de portada (nunca en el navegador).
 */
const cache = new Map();

/** Color medio de los píxeles con color (ignora casi negros, casi blancos y grises). */
export function dominantFromPixels(data) {
  let r = 0, g = 0, b = 0, n = 0, fr = 0, fg = 0, fb = 0, fn = 0;
  for (let i = 0; i < data.length; i += 4) {
    const R = data[i], G = data[i + 1], B = data[i + 2];
    const max = Math.max(R, G, B), min = Math.min(R, G, B);
    fr += R; fg += G; fb += B; fn++;
    if (max < 40 || min > 225 || max - min < 28) continue;
    r += R; g += G; b += B; n++;
  }
  if (n < fn * 0.04) return null;   // portada casi sin color: se queda el morado
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

export async function coverColor(url) {
  if (!url) return null;
  const key = url.split('?')[0];
  if (cache.has(key)) return cache.get(key);
  const p = (async () => {
    try {
      const res = await fetch(url, { mode: 'cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) return null;
      const bmp = await createImageBitmap(await res.blob(), { resizeWidth: 24, resizeHeight: 36 });
      const canvas = new OffscreenCanvas(24, 36);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      return dominantFromPixels(ctx.getImageData(0, 0, 24, 36).data);
    } catch {
      return null;
    }
  })();
  cache.set(key, p);
  return p;
}
