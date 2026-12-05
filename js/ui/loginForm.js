/**
 * Formulario de inicio de sesión integrado (v4.7). La contraseña sólo vive en el campo del
 * formulario mientras se escribe: se lee en el momento de enviar, se pasa al cálculo SRP y el
 * campo se vacía. Nada se guarda en el almacenamiento del navegador ni se escribe en la consola.
 */
import { h, icon } from './dom.js';
import { friendlyAuthError } from '../auth/cognitoIdp.js';

function passwordField({ id, label, autocomplete }) {
  const input = h('input', { id, name: id, type: 'password', autocomplete, required: true, spellcheck: 'false', autocapitalize: 'none' });
  const toggle = h('button', { class: 'pw-toggle', type: 'button', id: `${id}-toggle`, 'aria-label': 'Mostrar contraseña', 'aria-pressed': 'false', 'aria-controls': id },
    icon('eye', 18));
  toggle.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(show));
    toggle.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
    toggle.replaceChildren(show ? icon('eyeOff', 18) : icon('eye', 18));
    input.focus();
  });
  const caps = h('small', { class: 'caps', id: `${id}-caps`, hidden: true }, 'Bloq Mayús está activado');
  const onKey = (e) => { if (e.getModifierState) caps.hidden = !e.getModifierState('CapsLock'); };
  input.addEventListener('keydown', onKey);
  input.addEventListener('keyup', onKey);
  const field = h('label', { class: 'field', for: id }, h('span', {}, label), h('span', { class: 'pw-wrap' }, input, toggle), caps);
  return { field, input };
}

/**
 * @param {object} o
 * @param {import('../auth/auth.js').AuthManager} o.auth
 * @param {() => void} o.onSuccess
 * @param {() => void} o.onHosted   respaldo: página de Amazon
 */
export function loginForm({ auth, onSuccess, onHosted }) {
  const alert = h('div', { class: 'form-alert', id: 'login-error', role: 'alert', hidden: true }, icon('alert', 18), h('span', {}));
  const showError = (msg, focusEl) => {
    alert.lastChild.textContent = msg;
    alert.hidden = false;
    focusEl?.focus();
  };
  const user = h('input', { id: 'login-user', name: 'username', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true });
  const pw = passwordField({ id: 'login-pass', label: 'Contraseña', autocomplete: 'current-password' });
  const submit = h('button', { class: 'btn btn-primary login-submit', id: 'login-submit', type: 'submit' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', { class: 'label' }, 'Entrar'));
  const hosted = h('button', { class: 'link-btn', id: 'login-btn', type: 'button', onclick: onHosted }, 'Entrar con la página de Amazon');

  const form = h('form', { class: 'login-form', id: 'login-form', novalidate: true, 'aria-describedby': 'login-help' },
    h('p', { class: 'muted', id: 'login-help' }, 'Entra con tu usuario y contraseña.'),
    alert,
    h('label', { class: 'field', for: 'login-user' }, h('span', {}, 'Usuario'), user),
    pw.field,
    submit,
    h('p', { class: 'login-alt small muted' }, '¿Problemas con el formulario? ', hosted));

  const busy = (on, text = 'Entrar') => {
    submit.disabled = on;
    submit.classList.toggle('loading', on);
    submit.lastChild.textContent = on ? 'Entrando…' : text;
    form.setAttribute('aria-busy', String(on));
    for (const el of form.querySelectorAll('input')) el.disabled = on;
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    alert.hidden = true;
    pw.field.classList.remove('invalid');
    pw.input.removeAttribute('aria-invalid');
    const username = user.value.trim();
    if (!username) return showError('Escribe tu usuario.', user);
    if (!pw.input.value) return showError('Escribe tu contraseña.', pw.input);
    busy(true);
    let result;
    try {
      result = await auth.signInWithPassword(username, pw.input.value);
    } catch (err) {
      busy(false);
      pw.input.value = '';
      if (!err.network) { pw.field.classList.add('invalid'); pw.input.setAttribute('aria-invalid', 'true'); }
      return showError(friendlyAuthError(err), pw.input);
    }
    pw.input.value = '';
    if (result.status === 'ok') return onSuccess();
    if (result.status === 'new-password') return newPasswordStep(form, result.complete, onSuccess);
    return undefined;
  });
  return form;
}

/** Paso extra cuando el administrador creó la cuenta con una contraseña temporal. */
function newPasswordStep(form, complete, onSuccess) {
  const alert = h('div', { class: 'form-alert', id: 'login-error', role: 'alert', hidden: true }, icon('alert', 18), h('span', {}));
  const a = passwordField({ id: 'new-pass', label: 'Nueva contraseña', autocomplete: 'new-password' });
  const b = passwordField({ id: 'new-pass-2', label: 'Repite la nueva contraseña', autocomplete: 'new-password' });
  const submit = h('button', { class: 'btn btn-primary login-submit', id: 'new-pass-submit', type: 'submit' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', { class: 'label' }, 'Guardar y entrar'));
  form.replaceChildren(
    h('p', { class: 'muted', id: 'login-help' }, 'Es tu primera vez: elige una contraseña nueva. Mínimo 14 caracteres, con mayúscula, minúscula y número.'),
    alert, a.field, b.field, submit);
  a.input.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    alert.hidden = true;
    const p1 = a.input.value; const p2 = b.input.value;
    const fail = (msg, el) => { alert.lastChild.textContent = msg; alert.hidden = false; el.focus(); };
    if (p1.length < 14 || !/[a-z]/.test(p1) || !/[A-Z]/.test(p1) || !/\d/.test(p1)) return fail('La contraseña no cumple las reglas: mínimo 14 caracteres, con mayúscula, minúscula y número.', a.input);
    if (p1 !== p2) return fail('Las dos contraseñas no coinciden.', b.input);
    submit.disabled = true; submit.classList.add('loading'); form.setAttribute('aria-busy', 'true');
    try {
      const r = await complete(p1);
      a.input.value = ''; b.input.value = '';
      if (r.status === 'ok') onSuccess();
    } catch (err) {
      submit.disabled = false; submit.classList.remove('loading'); form.setAttribute('aria-busy', 'false');
      a.input.value = ''; b.input.value = '';
      fail(friendlyAuthError(err), a.input);
    }
    return undefined;
  };
}
