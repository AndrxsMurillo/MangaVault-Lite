/**
 * Notificaciones (toasts) y diálogos modales accesibles basados en <dialog>.
 */
import { h, icon } from './dom.js';

const TOAST_ICON = {
  success: () => icon('check', 18), error: () => icon('alert', 18), info: () => icon('info', 18), party: () => icon('party', 18),
};

/**
 * @param {string} message
 * @param {'info'|'success'|'error'|'party'} [type]
 * @param {number} [timeout]
 * @param {{label:string, onClick:()=>void, id?:string}} [action]  v4.7.1: botón (p. ej. «Reintentar»)
 */
export function toast(message, type = 'info', timeout = 3500, action = null) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const close = () => {
    el.classList.remove('show');
    el.addEventListener('transitionend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 600);
  };
  const btn = action ? h('button', { class: 'btn btn-sm btn-ghost toast-action', type: 'button', id: action.id ?? null,
    onclick: () => { close(); action.onClick(); } }, action.label) : null;
  const el = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-icon' }, (TOAST_ICON[type] ?? TOAST_ICON.info)()), h('span', { class: 'toast-text' }, message), btn);
  root.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  // Con botón, el aviso dura más para que dé tiempo a usarlo.
  setTimeout(close, action ? Math.max(timeout, 9000) : timeout);
}

/**
 * Abre un diálogo modal. `build(close)` devuelve el contenido.
 * Devuelve una promesa que se resuelve con el valor pasado a close().
 */
export function openModal({ title, build, className = '' }) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: `modal ${className}`, 'aria-label': title });
    let settled = false;
    const close = (value) => {
      if (settled) return;
      settled = true;
      dialog.classList.add('closing');
      setTimeout(() => { dialog.close(); dialog.remove(); }, 160);
      resolve(value);
    };
    dialog.append(
      h('header', { class: 'modal-head' }, h('h2', {}, title),
        h('button', { class: 'icon-btn modal-x', type: 'button', 'aria-label': 'Cerrar', onclick: () => close(undefined) }, '✕')),
      build(close),
    );
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(undefined); });
    dialog.addEventListener('click', (e) => { if (e.target === dialog) close(undefined); });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Confirmación. Devuelve true sólo si el usuario confirma. */
export function confirmDialog({ title, message, detail, confirmText = 'Confirmar', danger = false }) {
  return openModal({
    title,
    className: 'modal-confirm',
    build: (close) => {
      const ok = h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'button', 'data-action': 'confirm', onclick: () => close(true) }, confirmText);
      const body = h('div', { class: 'modal-body' },
        h('p', {}, message),
        detail ? h('p', { class: 'muted small' }, detail) : null,
        h('div', { class: 'modal-actions' },
          h('button', { class: 'btn btn-ghost', type: 'button', 'data-action': 'cancel', onclick: () => close(false) }, 'Cancelar'),
          ok));
      setTimeout(() => body.querySelector('[data-action="cancel"]').focus(), 30);
      return body;
    },
  }).then((v) => v === true);
}
