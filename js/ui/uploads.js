/**
 * Subida individual y múltiple.
 *  1. Por cada archivo: comprobar firma %PDF-, calcular SHA-256 (Web Worker, por trozos),
 *     detectar duplicados (biblioteca y lote) y deducir manga/tomo del nombre.
 *  2. El usuario revisa manga y número de tomo y pulsa «Subir».
 *  3. Por archivo: portada automática (PDF.js) → reserva en el servidor → PUT directo a S3
 *     (con SHA-256 firmado) → confirmación (el servidor verifica tamaño, SHA-256 y formato).
 */
import { orFallbackAfter } from '../core/timeout.js';
import { h, icon } from './dom.js';
import { openModal } from './feedback.js';
import { formatBytes, parseFileName } from '../core/utils.js';
import { planUploads } from '../core/library.js';
import { hashBlob } from '../services/hashService.js';
import { makeCover } from '../services/covers.js';
import { CONFIG } from '../config.js';

async function isPdf(file) {
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const text = String.fromCharCode(...head);
  return text.includes('%PDF-');
}

/**
 * @param {object} o { files, api, library: { volumes, quota }, presetSeries, onDone }
 */
export function uploadDialog({ files, api, library, presetSeries = '', onDone }) {
  const pdfs = [...files].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  return openModal({
    title: pdfs.length === 1 ? 'Subir PDF' : `Subir ${pdfs.length} PDF`,
    className: 'modal-wide',
    build: (close) => {
      const rows = pdfs.map((file) => {
        const guess = parseFileName(file.name);
        const r = { file, status: 'hashing' };
        r.series = h('input', { type: 'text', name: 'series', value: presetSeries || guess.series, maxlength: 120, required: true, 'aria-label': 'Manga' });
        r.number = h('input', { type: 'number', name: 'volume', value: String(guess.volume), min: 0, step: 'any', 'aria-label': 'Tomo' });
        r.state = h('span', { class: 'row-state muted small' }, 'Calculando huella SHA-256…');
        r.bar = h('span');
        r.el = h('div', { class: 'upload-row busy' },
          h('div', { class: 'upload-file' }, icon('book', 18), h('span', { class: 'clamp-1', title: file.name }, file.name), h('span', { class: 'muted small' }, formatBytes(file.size))),
          h('label', {}, 'Manga', r.series),
          h('label', {}, 'Tomo', r.number),
          h('div', { class: 'progress' }, r.bar),
          r.state);
        return r;
      });
      const summary = h('p', { class: 'muted small', id: 'upload-summary' }, 'Preparando…');
      const submit = h('button', { class: 'btn btn-primary', type: 'button', 'data-action': 'import', disabled: true }, icon('upload', 18), 'Subir');
      const cancel = h('button', { class: 'btn btn-ghost', type: 'button', 'data-action': 'cancel', onclick: () => { aborter.abort(); close(false); } }, 'Cancelar');
      const aborter = new AbortController();
      const setState = (r, cls, text, pct) => {
        r.el.className = `upload-row ${cls}`;
        r.state.textContent = text;
        if (pct != null) r.bar.style.width = `${Math.round(pct * 100)}%`;
      };

      // 1) Huellas y plan (duplicados, espacio)
      (async () => {
        for (const r of rows) {
          if (r.file.size > CONFIG.MAX_FILE_BYTES) { r.status = 'error'; setState(r, 'error', `Demasiado grande (máx. ${formatBytes(CONFIG.MAX_FILE_BYTES)})`); continue; }
          if (!(await isPdf(r.file))) { r.status = 'error'; setState(r, 'error', 'No es un PDF válido'); continue; }
          const { sha256 } = await hashBlob(r.file, (d, t) => setState(r, 'busy', `Calculando huella SHA-256… ${Math.round((d / t) * 100)}%`, d / t));
          r.sha256 = sha256;
        }
        const ready = rows.filter((r) => r.sha256);
        const plan = planUploads(ready.map((r) => ({ sha256: r.sha256, size: r.file.size })), library.volumes, library.quota.available);
        ready.forEach((r, i) => {
          r.status = plan[i].status;
          if (r.status === 'duplicate') setState(r, 'error dup', `Duplicado: ya está en la biblioteca como «${plan[i].duplicateOf.series}», tomo ${plan[i].duplicateOf.volumeNumber}`, 0);
          else if (r.status === 'duplicate-batch') setState(r, 'error dup', 'Duplicado: el mismo archivo aparece dos veces en esta subida', 0);
          else if (r.status === 'no-space') setState(r, 'error', 'No cabe en el espacio disponible', 0);
          else setState(r, '', 'Listo para subir', 0);
        });
        const ok = rows.filter((r) => r.status === 'ok');
        const bytes = ok.reduce((a, r) => a + r.file.size, 0);
        summary.textContent = `${ok.length} de ${rows.length} archivo(s) para subir · ${formatBytes(bytes)} · disponible ${formatBytes(library.quota.available)}`;
        submit.disabled = ok.length === 0;
        submit.lastChild.textContent = ok.length > 1 ? `Subir ${ok.length}` : 'Subir';
      })().catch((err) => { summary.textContent = err.message; });

      // 2-3) Subida
      submit.addEventListener('click', async () => {
        const todo = rows.filter((r) => r.status === 'ok' || r.status === 'retry');
        for (const r of todo) {
          if (!r.series.value.trim()) { r.series.focus(); summary.textContent = 'El nombre del manga es obligatorio.'; return; }
        }
        submit.disabled = true;
        for (const r of rows) { r.series.disabled = true; r.number.disabled = true; }
        let done = 0, failed = 0;
        const queue = [...todo];
        const worker = async () => {
          while (queue.length && !aborter.signal.aborted) {
            const r = queue.shift();
            try {
              await uploadOne(api, r, setState, aborter.signal);
              r.status = 'done';
              done++;
            } catch (err) {
              failed++;
              // v4.7.1: los fallos de conexión se pueden reintentar sin volver a subir lo que ya entró.
              r.status = err.retryable ? 'retry' : 'failed';
              setState(r, err.code === 'Duplicate' ? 'error dup' : 'error', err.message);
            }
          }
        };
        await Promise.all(Array.from({ length: CONFIG.UPLOAD_CONCURRENCY }, worker));
        const retryable = rows.filter((r) => r.status === 'retry').length;
        summary.textContent = `${done} subido(s)${failed ? ` · ${failed} con error` : ''}.${retryable ? ' Puedes reintentar los que fallaron por la conexión.' : ''}`;
        cancel.textContent = 'Cerrar';
        onDone?.({ done, failed });
        if (retryable) {
          submit.disabled = false;
          submit.id = 'retry-uploads';
          submit.lastChild.textContent = `Reintentar ${retryable}`;
        }
        if (!failed) setTimeout(() => close(true), 600);
      });

      return h('div', { class: 'modal-body' },
        h('div', { class: 'upload-list' }, rows.map((r) => r.el)),
        summary,
        h('div', { class: 'modal-actions' }, cancel, submit));
    },
  });
}

async function uploadOne(api, r, setState, signal) {
  setState(r, 'busy', 'Generando portada…', 0);
  const cover = await orFallbackAfter(makeCover(r.file), CONFIG.COVER_TIMEOUT_MS, null); // v4.7.1: sin portada antes que esperar sin fin
  const coverSha = cover ? (await hashBlob(cover)).sha256 : null;
  setState(r, 'busy', 'Reservando espacio…', 0);
  const up = await api.createUpload({
    fileName: r.file.name, series: r.series.value.trim(), volumeNumber: Number(r.number.value) || 0,
    pdf: { size: r.file.size, sha256: r.sha256 },
    cover: cover ? { size: cover.size, sha256: coverSha } : undefined,
  });
  try {
    await api.put(up.pdf, r.file, (l, t) => setState(r, 'busy', `Subiendo… ${Math.round((l / t) * 100)}%`, l / t), signal);
    if (cover && up.cover) await api.put(up.cover, cover, null, signal).catch(() => {}); // la portada es opcional
    setState(r, 'busy', 'Verificando integridad en el servidor…', 1);
    const res = await api.completeUpload(up.uploadId);
    setState(r, 'ok', res.cover === false ? 'Subido ✓ (sin portada)' : 'Subido ✓', 1);
  } catch (err) {
    await api.cancelUpload(up.uploadId);
    throw err;
  }
}
