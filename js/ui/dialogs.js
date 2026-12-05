/**
 * Diálogos: editar manga/tomo, cuenta (cierre de sesión) y sesión caducada.
 */
import { h } from './dom.js';
import { openModal } from './feedback.js';
import { formatBytes } from '../core/utils.js';

export function editDialog(volume, onSave) {
  return openModal({
    title: 'Editar manga y tomo',
    build: (close) => {
      const series = h('input', { type: 'text', name: 'series', value: volume.series, maxlength: 120, required: true });
      const number = h('input', { type: 'number', name: 'volume', value: String(volume.volumeNumber), min: 0, step: 'any' });
      const title = h('input', { type: 'text', name: 'title', value: volume.title ?? '', maxlength: 120, placeholder: 'Opcional' });
      const err = h('p', { class: 'form-error', role: 'alert' });
      const save = async () => {
        if (!series.value.trim()) { err.textContent = 'El nombre del manga es obligatorio.'; return; }
        try {
          await onSave({ series: series.value.trim(), volumeNumber: Number(number.value) || 0, title: title.value.trim() });
          close(true);
        } catch (e) { err.textContent = e.message; }
      };
      return h('form', { class: 'modal-body form-grid', onsubmit: (e) => { e.preventDefault(); save(); } },
        h('p', { class: 'muted small clamp-1' }, volume.fileName),
        h('div', { class: 'form-row' },
          h('label', { class: 'grow' }, 'Manga', series),
          h('label', {}, 'Tomo', number)),
        h('label', {}, 'Título del tomo', title),
        err,
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close(false) }, 'Cancelar'),
          h('button', { class: 'btn btn-primary', type: 'submit', 'data-action': 'save' }, 'Guardar')));
    },
  });
}

export function accountDialog({ username, quota, onLogout }) {
  return openModal({
    title: 'Cuenta',
    build: (close) => h('div', { class: 'modal-body', id: 'account-block' },
      h('p', {}, 'Sesión iniciada como ', h('strong', { id: 'account-name' }, username || '—'), '.'),
      quota ? h('p', { class: 'muted small', id: 'cloud-quota' },
        `Almacenamiento: ${formatBytes(quota.used)} usados de ${formatBytes(quota.limit)}${quota.reserved ? ` (${formatBytes(quota.reserved)} en subida)` : ''}. El límite lo aplica el servidor.`) : null,
      h('p', { class: 'muted small' }, 'Al cerrar sesión se revoca el acceso en el servidor y no queda ningún dato de la biblioteca en este navegador.'),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => close(false) }, 'Cerrar'),
        h('button', { class: 'btn btn-danger', type: 'button', id: 'logout-btn', onclick: () => { close(true); onLogout(); } }, 'Cerrar sesión'))),
  });
}

export function sessionExpiredDialog(onLogin) {
  return openModal({
    title: 'Sesión caducada',
    build: () => h('div', { class: 'modal-body', id: 'session-expired' },
      h('p', {}, 'Tu sesión ha caducado o se cerró en otro dispositivo. Vuelve a iniciar sesión para continuar.'),
      h('div', { class: 'modal-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: onLogin }, 'Iniciar sesión'))),
  });
}
