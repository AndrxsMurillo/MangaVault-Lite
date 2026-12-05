/**
 * Avisos fijos de la aplicación (texto constante + datos calculados; nunca HTML del usuario).
 */
import { h, icon } from './dom.js';

/** Aviso del fin del plan gratuito de AWS (ver core/idle.js → freePlanNotice). */
export function planBanner(plan) {
  const left = plan.daysLeft === 1 ? 'falta 1 día' : `faltan ${plan.daysLeft} días`;
  const banner = h('div', { class: `plan-notice${plan.urgent ? ' urgent' : ''}`, id: 'plan-notice', role: 'status' },
    icon('alert', 18),
    h('span', {}, `Tu plan gratuito de AWS termina el ${plan.endLabel} (${left}). `
      + 'Antes de esa fecha pasa a plan de pago o descarga tus PDF: después la cuenta se cierra y los archivos se borran.'),
    h('button', { class: 'icon-btn', type: 'button', id: 'plan-notice-close', 'aria-label': 'Ocultar aviso', title: 'Ocultar aviso', onclick: () => banner.remove() }, icon('close', 16)));
  return banner;
}
