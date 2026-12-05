/**
 * «Cambiar portada»: muestra miniaturas de las primeras páginas del PDF guardado y usa la elegida.
 * El PDF se lee por rangos (sólo las páginas que se ven). La portada nueva se genera aquí (JPEG),
 * se sube directa al almacenamiento y el servidor la verifica antes de cambiarla.
 */
import { orFailAfter } from '../core/timeout.js';
import { h, icon } from './dom.js';
import { openModal } from './feedback.js';
import { openRemotePdf, renderPage } from '../services/covers.js';
import { digestBlob } from '../core/hash.js';
import { volumeLabel } from '../core/library.js';
import { CONFIG } from '../config.js';

const PAGE_STEP = 12;
const THUMB_WIDTH = 180;

export function coverPicker(volume, api) {
  return openModal({
    title: 'Cambiar portada',
    className: 'modal-wide',
    build: (close) => {
      let doc = null;
      let total = 0;
      let shown = 0;
      let chosen = 0;
      let closed = false;
      const grid = h('div', { class: 'page-grid', id: 'page-grid', role: 'listbox', 'aria-label': 'Páginas' });
      const status = h('p', { class: 'muted small', id: 'picker-status' }, 'Abriendo el PDF…');
      const more = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', id: 'more-pages', hidden: true, onclick: () => showPages() }, 'Ver más páginas');
      const use = h('button', { class: 'btn btn-primary', type: 'button', id: 'use-cover', disabled: true, onclick: () => save() }, icon('check', 18), 'Usar como portada');
      const cancel = h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => finish(false) }, 'Cancelar');

      const finish = (v) => { closed = true; doc?.destroy(); close(v); };

      let failedThumbs = 0;
      let lastThumbErr = null;
      async function showPages() {
        more.hidden = true;
        const to = Math.min(total, shown + PAGE_STEP);
        const slots = [];
        for (let n = shown + 1; n <= to; n++) {
          const slot = h('button', { class: 'page-thumb loading', type: 'button', role: 'option', 'aria-selected': 'false', 'aria-label': `Página ${n}`, dataset: { page: String(n) },
            onclick: () => {
              chosen = n;
              for (const el of grid.children) el.setAttribute('aria-selected', String(el === slot));
              use.disabled = false;
            } },
          h('span', { class: 'page-num' }, String(n)));
          grid.append(slot);
          slots.push([n, slot]);
        }
        shown = to;
        for (const [n, slot] of slots) {
          if (closed) return;
          try {
            const blob = await orFailAfter(renderPage(doc.pdf, n, THUMB_WIDTH, Infinity), 20_000, () => doc.lastReadError?.() ?? new Error('tiempo agotado'));
            if (closed) return;
            const url = URL.createObjectURL(blob);
            slot.prepend(h('img', { src: url, alt: '', onload: () => URL.revokeObjectURL(url) }));
          } catch (err) { slot.classList.add('failed'); failedThumbs++; lastThumbErr = err; }
          slot.classList.remove('loading');
        }
        if (failedThumbs && failedThumbs === slots.length) {
          status.textContent = `No se pudieron dibujar las páginas: ${lastThumbErr?.message ?? 'error'}`;
          status.classList.add('form-error');
          status.append(' ', h('button', { class: 'btn btn-sm btn-ghost', type: 'button', id: 'retry-picker', onclick: () => { grid.textContent = ''; shown = 0; failedThumbs = 0; status.classList.remove('form-error'); status.textContent = 'Cargando páginas…'; showPages(); } }, 'Reintentar'));
          return;
        }
        status.textContent = `Elige la página que quieres como portada (${shown} de ${total}).`;
        more.hidden = shown >= total;
      }

      async function save() {
        use.disabled = true;
        use.textContent = 'Guardando…';
        try {
          const blob = await orFailAfter(renderPage(doc.pdf, chosen, CONFIG.COVER_WIDTH), 30_000,
            () => doc.lastReadError?.() ?? new Error('el visor de PDF no respondió a tiempo.'));
          if (!blob) throw new Error('Esa página genera una portada demasiado grande.');
          const { sha256 } = await digestBlob(blob);
          const spec = { size: blob.size, sha256 };
          const c = await api.createCover(volume.id, spec);
          await api.put(c.put, blob);
          await api.completeCover(volume.id, c.coverId, spec);
          finish(true);
        } catch (err) {
          status.textContent = `No se pudo cambiar la portada: ${err.message}`;
          status.classList.add('form-error');
          use.disabled = false;
          use.replaceChildren(icon('check', 18), 'Usar como portada');
        }
      }

      const openDoc = async () => {
        try {
          const src = await api.source(volume.id);
          doc = await orFailAfter(openRemotePdf(src.url, src.size), 30_000, () => new Error('el almacenamiento de archivos (S3) o el visor de PDF no respondieron a tiempo.'));
          if (closed) { doc.destroy(); return; }
          total = doc.pdf.numPages;
          await showPages();
        } catch (err) {
          status.textContent = `No se pudo abrir el PDF: ${err.message}`;
          status.classList.add('form-error');
          // v4.7.1: reintentar sin cerrar la ventana (salvo si el navegador no admite el visor)
          if (err?.code !== 'PdfJsUnsupported') {
            status.append(' ', h('button', { class: 'btn btn-sm btn-ghost', type: 'button', id: 'retry-picker',
              onclick: () => { status.classList.remove('form-error'); status.textContent = 'Abriendo el PDF…'; openDoc(); } }, 'Reintentar'));
          }
        }
      };
      openDoc();

      return h('div', { class: 'modal-body' },
        h('p', { class: 'muted small clamp-1' }, `${volume.series} · ${volumeLabel(volume)} · ${volume.fileName}`),
        status, grid, more,
        h('div', { class: 'modal-actions' }, cancel, use));
    },
  });
}
