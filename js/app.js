/**
 * MangaVault Lite — arranque y coordinación.
 *
 *   app-config.json → AuthManager (Cognito, PKCE, tokens en memoria) → Api → LibraryView
 *
 * No hay datos de la biblioteca en el navegador: ni IndexedDB, ni LocalStorage. Todo se
 * pide a la API tras iniciar sesión, y al cerrar sesión sólo queda la página de acceso.
 */
import { CONFIG } from './config.js';
import { loadAppConfig } from './core/appConfig.js';
import { AuthManager } from './auth/auth.js';
import { Api } from './api.js';
import { h, clear, icon } from './ui/dom.js';
import { toast, confirmDialog } from './ui/feedback.js';
import { LibraryView } from './ui/libraryView.js';
import { uploadDialog } from './ui/uploads.js';
import { editDialog, accountDialog, sessionExpiredDialog } from './ui/dialogs.js';
import { formatBytes, debounce } from './core/utils.js';
import { createIdleWatcher, freePlanNotice } from './core/idle.js';
import { planBanner } from './ui/notices.js';
import { coverPicker } from './ui/coverPicker.js';
import { celebrate } from './ui/celebrate.js';
import { loginForm } from './ui/loginForm.js';
import { groupSeries } from './core/library.js';

const $ = (sel) => document.querySelector(sel);
const view = $('#view');

/** Pantalla de acceso: marca, una estantería dibujada con CSS (sin imágenes) y la tarjeta de inicio de sesión. */
const SPINES = [
  { c: '#8B5CF6', h: 118 }, { c: '#2E2A3E', h: 96 }, { c: '#C4B5FD', h: 134 }, { c: '#1C1928', h: 104 },
  { c: '#6D45D6', h: 126 }, { c: '#F5F3FF', h: 88 }, { c: '#2E2A3E', h: 140 }, { c: '#8B5CF6', h: 110, lean: true },
];
function shelf() {
  return h('div', { class: 'shelf', 'aria-hidden': 'true' },
    SPINES.map((s) => h('span', { class: `spine${s.lean ? ' lean' : ''}`, style: { height: `${s.h / 1.5}%`, backgroundColor: s.c } })));
}

function gate({ title, message, action, id = 'login-gate' }) {
  document.body.classList.add('locked');
  clear(view).append(h('div', { class: 'gate fade-in', id },
    h('div', { class: 'gate-art' },
      h('img', { class: 'gate-mark', src: 'assets/favicon.svg', alt: '', width: 64, height: 64 }),
      h('p', { class: 'gate-brand' }, 'Manga', h('b', {}, 'Vault')),
      h('p', { class: 'gate-tagline' }, 'Tu estantería privada de mangas en PDF. Guárdalos, ordénalos y descárgalos cuando quieras leer.'),
      shelf()),
    h('div', { class: 'gate-card' },
      h('span', { class: 'lite-tag' }, 'Lite'),
      h('h1', {}, title),
      message ? h('p', { class: 'muted' }, message) : null,
      action ?? null,
      h('p', { class: 'gate-credit' }, 'Creada por ', h('strong', {}, 'Andres Murillo')))));
}

async function boot() {
  $('#app-version').textContent = `v${CONFIG.VERSION}`;
  let appConfig;
  try {
    appConfig = await loadAppConfig('./app-config.json', CONFIG.CONFIG_TIMEOUT_MS);
  } catch (err) {
    if (err?.code === 'Unreachable') {
      // v4.7.1: problema de red, no de configuración → se dice y se ofrece reintentar.
      gate({ id: 'site-unreachable', title: 'Sin conexión', message: err.message,
        action: h('button', { class: 'btn btn-primary', id: 'retry-config', type: 'button', onclick: () => location.reload() }, 'Reintentar') });
      return;
    }
    appConfig = null; console.error(err);
  }
  if (!appConfig) {
    gate({ title: 'MangaVault Lite', message: 'Esta copia no está configurada. Falta app-config.json con los datos públicos del inicio de sesión (ver docs/DEPLOYMENT.md).' });
    return;
  }
  if (appConfig.simulated) $('#app-version').textContent += ' · nube simulada';

  const auth = new AuthManager(appConfig.cognito);
  try {
    if (!(await auth.handleRedirect())) await auth.adoptFromOtherTab();
  } catch (err) {
    toast(err.message, 'error', 6000);
  }
  if (!auth.isAuthenticated) {
    if (appConfig.loginMode === 'integrated' && auth.integratedAvailable) {
      // v4.7: formulario dentro de MangaVault; la página de Amazon queda como respaldo.
      gate({
        title: 'Biblioteca privada',
        message: null,
        action: loginForm({
          auth,
          onHosted: () => auth.login(),
          onSuccess: () => { document.body.classList.remove('locked'); start(auth, appConfig); },
        }),
      });
      $('#login-user')?.focus();
    } else {
      gate({
        title: 'Biblioteca privada',
        message: 'Inicia sesión para ver, subir y descargar tus mangas.',
        action: h('button', { class: 'btn btn-primary', id: 'login-btn', type: 'button', onclick: () => auth.login() }, 'Iniciar sesión'),
      });
    }
    return;
  }
  document.body.classList.remove('locked');
  start(auth, appConfig);
}

function start(auth, appConfig) {
  let expiredShown = false;
  let loggingOut = false;
  const onAuthExpired = () => {
    if (expiredShown || loggingOut) return;
    expiredShown = true;
    sessionExpiredDialog(() => (appConfig.loginMode === 'integrated' && auth.integratedAvailable ? location.replace(location.pathname) : auth.login()));
  };
  const api = new Api({ apiUrl: appConfig.apiUrl, auth, onAuthExpired });
  const state = { volumes: [], quota: null, series: {}, loadedAt: 0 };

  auth.onChange((reason) => {
    if (reason === 'expired') onAuthExpired();
    // Cierre de sesión en otra pestaña: ésta también se cierra (sin datos que conservar).
    if (reason === 'logout' && !loggingOut) location.replace(location.pathname);
  });

  // ---------------------------------------------------------------- indicador de almacenamiento
  function renderMeter() {
    const q = state.quota;
    const meter = $('#storage-meter');
    if (!q) { meter.hidden = true; return; }
    meter.hidden = false;
    const used = q.used + q.reserved;
    const pct = Math.min(100, (used / q.limit) * 100);
    $('#meter-value').textContent = `${used > 0 && pct < 1 ? '<1' : Math.round(pct)} % usado`;
    $('#meter-label').textContent = `${formatBytes(used)} de ${formatBytes(q.limit, 0)}`;
    $('#meter-bar').style.width = `${pct}%`;
    $('#meter-track').classList.toggle('warn', pct >= 90);
    meter.title = `Usado ${formatBytes(q.used)}${q.reserved ? ` + ${formatBytes(q.reserved)} en subida` : ''} de ${formatBytes(q.limit)} · ${formatBytes(q.available)} libres (límite aplicado por el servidor)`;
    meter.setAttribute('aria-valuenow', String(Math.round(pct)));
    // Misma información en la barra lateral (pantallas anchas)
    $('#side-storage').hidden = false;
    $('#side-meter-value').textContent = $('#meter-value').textContent;
    $('#side-meter-label').textContent = $('#meter-label').textContent;
    $('#side-meter-bar').style.width = `${pct}%`;
    $('#side-meter-track').classList.toggle('warn', pct >= 90);
  }

  async function refresh() {
    try {
      const data = await api.library();
      state.volumes = data.volumes;
      state.quota = data.quota;
      state.series = data.series ?? {};
      state.loadedAt = Date.now();
      renderMeter();
      lib.setData(state.volumes, state.series);
    } catch (err) {
      if (err.status === 403) {
        // Cuenta válida pero sin permiso (fuera del grupo autorizado): no se muestra nada.
        gate({ id: 'access-denied', title: 'Sin acceso', message: 'Esta cuenta no tiene permiso para usar esta biblioteca.',
          action: h('button', { class: 'btn btn-ghost', id: 'denied-logout', type: 'button', onclick: () => { loggingOut = true; auth.logout(); } }, 'Cerrar sesión') });
      } else if (err.status !== 401) {
        // v4.7.1: si aún no hay biblioteca, panel persistente con «Reintentar»; si ya la hay, aviso con botón.
        const retry = () => { if (!state.loadedAt) lib.setLoading(); refresh(); };
        if (!state.loadedAt) lib.setLoadError(err, retry);
        else toast(`No se pudo actualizar la biblioteca: ${err.message}`, 'error', 9000, { label: 'Reintentar', id: 'retry-refresh', onClick: retry });
      }
    }
  }

  // ---------------------------------------------------------------- acciones
  const actions = {
    async download(id) {
      const retry = { label: 'Reintentar', id: 'retry-download', onClick: () => actions.download(id) };
      try {
        const d = await api.download(id);
        // v4.7.1: antes de navegar a la URL firmada se comprueba que el almacenamiento (S3) responde.
        // Si no responde, se avisa aquí y la persona sigue en MangaVault (antes, Chromium mostraba su
        // página de error y se perdía la biblioteca).
        await api.probeStorage(d.url);
        const v = state.volumes.find((x) => x.id === id);
        if (v) { v.downloadedAt = d.downloadedAt ?? Date.now(); lib.setData(state.volumes); }
        // La URL firmada lleva Content-Disposition: attachment → el navegador descarga
        // el PDF original con su nombre, directamente desde el almacenamiento privado.
        const a = h('a', { href: d.url, rel: 'noopener', hidden: true });
        document.body.append(a);
        a.click();
        a.remove();
        toast(`Descargando «${d.fileName}» (${formatBytes(d.size)})`, 'success');
      } catch (err) {
        if (err.status === 404) { toast('Ese archivo ya no existe.', 'error'); refresh(); return; }
        toast(`No se pudo descargar: ${err.message}`, 'error', 9000, err.retryable ? retry : null);
      }
    },
    async edit(id) {
      const v = state.volumes.find((x) => x.id === id);
      if (!v) return;
      const ok = await editDialog(v, (meta) => api.updateMeta(id, meta));
      if (ok) { toast('Cambios guardados', 'success'); refresh(); }
    },
    async remove(ids) {
      const list = state.volumes.filter((v) => ids.includes(v.id));
      if (!list.length) return false;
      const bytes = list.reduce((a, v) => a + v.size, 0);
      const ok = await confirmDialog({
        title: list.length === 1 ? 'Eliminar tomo' : `Eliminar ${list.length} tomos`,
        message: list.length === 1 ? `Se eliminará «${list[0].fileName}» de forma definitiva.` : `Se eliminarán ${list.length} PDF de forma definitiva.`,
        detail: `Se liberarán ${formatBytes(bytes)}. El PDF y su portada se borran del almacenamiento y no se pueden recuperar.`,
        confirmText: 'Eliminar', danger: true,
      });
      if (!ok) return false;
      try {
        const r = await api.deleteVolumes(list.map((v) => v.id));
        toast(`${r.deleted.length + r.alreadyGone.length} eliminado(s) · ${formatBytes(r.freedBytes)} liberados`, 'success');
      } catch (err) {
        toast(`No se pudo completar el borrado (${err.message}). Se reintentará automáticamente.`, 'error', 6000);
      }
      await refresh();
      return true;
    },
    async setRead(ids, read) {
      if (!ids.length) return false;
      try {
        const doneBefore = new Set(groupSeries(state.volumes).filter((s) => s.readCount === s.volumes.length).map((s) => s.key));
        const r = await api.setRead(ids, read);
        for (const v of state.volumes) if (ids.includes(v.id)) v.readAt = read ? (v.readAt ?? r.readAt ?? Date.now()) : null;
        lib.setData(state.volumes);
        // ¿Esta marca terminó algún manga? → celebración
        const finished = read ? groupSeries(state.volumes).filter((s) => s.readCount === s.volumes.length && !doneBefore.has(s.key)) : [];
        if (finished.length) {
          celebrate();
          toast(finished.length === 1 ? `¡Terminaste «${finished[0].title}»!` : `¡Terminaste ${finished.length} mangas!`, 'party', 4500);
        }
        if (ids.length > 1) toast(`${ids.length} tomo(s) marcados como ${read ? 'leídos' : 'no leídos'}`, 'success');
        return true;
      } catch (err) {
        toast(`No se pudo guardar: ${err.message}`, 'error');
        return false;
      }
    },
    async setStatus(series, status) {
      try {
        const r = await api.setSeriesStatus(series, status);
        if (r.status) state.series[r.key] = { status: r.status }; else delete state.series[r.key];
        lib.setData(state.volumes, state.series);
      } catch (err) { toast(`No se pudo guardar el estado: ${err.message}`, 'error'); }
    },
    async changeCover(id) {
      const v = state.volumes.find((x) => x.id === id);
      if (!v) return;
      if (await coverPicker(v, api)) { toast('Portada cambiada', 'success'); refresh(); }
    },
    upload(presetSeries = '') { pickFiles(presetSeries); },
  };

  const lib = new LibraryView(view, actions);

  // ---------------------------------------------------------------- subida
  const input = $('#file-input');
  let preset = '';
  function pickFiles(presetSeries = '') { preset = presetSeries; input.value = ''; input.click(); }
  let uploading = 0;   // mientras haya una subida abierta no se cierra la sesión por inactividad
  async function startUpload(files) {
    const pdfs = [...files].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (!pdfs.length) { toast('Sólo se admiten archivos PDF.', 'error'); return; }
    uploading++;
    try {
      if (!state.quota) await refresh();
      await uploadDialog({ files: pdfs, api, library: state, presetSeries: preset, onDone: () => refresh() });
    } finally { uploading--; }
    preset = '';
    refresh();
  }
  input.addEventListener('change', () => {
    const files = [...input.files];
    input.value = '';   // permite volver a elegir los mismos archivos
    if (files.length) startUpload(files);
  });
  $('#upload-btn').addEventListener('click', () => pickFiles());

  // Arrastrar y soltar
  const overlay = $('#drop-overlay');
  let depth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { depth++; overlay.hidden = false; } });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); depth = 0; overlay.hidden = true;
    if (e.dataTransfer?.files.length && !document.querySelector('dialog[open]')) startUpload(e.dataTransfer.files);
  });

  // ---------------------------------------------------------------- búsqueda instantánea
  const search = $('#search-input');
  const applySearch = debounce(() => lib.setQuery(search.value), 60);
  search.addEventListener('input', applySearch);
  window.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName ?? '') && !document.querySelector('dialog[open]')) { e.preventDefault(); search.focus(); }
    if (e.key === 'Escape' && document.activeElement === search && search.value) { search.value = ''; lib.setQuery(''); }
  });

  // ---------------------------------------------------------------- cuenta y cierre de sesión
  // 1) revoca la sesión en la API (el token deja de valer al instante), 2) revoca el refresh
  //    token en Cognito, 3) avisa a las otras pestañas y 4) cierra la sesión de Cognito.
  const logout = async () => { loggingOut = true; await auth.logout({ revokeApi: () => api.logout() }); };
  const accountBtn = $('#account-btn');
  accountBtn.hidden = false;
  accountBtn.title = auth.username ? `Cuenta: ${auth.username}` : 'Cuenta';
  accountBtn.addEventListener('click', () => accountDialog({ username: auth.username, quota: state.quota, onLogout: logout }));

  // ---------------------------------------------------------------- inactividad
  // Sin usar la página 15 min (en ninguna pestaña) → aviso 60 s → cierre de sesión completo.
  const idleText = h('span', { id: 'idle-text' });
  const idleBox = h('div', { class: 'idle-warning', id: 'idle-warning', role: 'alertdialog', 'aria-live': 'assertive', hidden: true },
    icon('alert', 20), idleText,
    h('button', { class: 'btn btn-primary btn-sm', type: 'button', id: 'stay-signed-in', onclick: () => activity() }, 'Seguir conectado'));
  document.body.append(idleBox);
  const idle = createIdleWatcher({
    timeoutMs: CONFIG.IDLE_LOGOUT_MS, warnMs: CONFIG.IDLE_WARN_MS,
    isBusy: () => uploading > 0,
    onWarn: (s) => { idleText.textContent = `Por seguridad, la sesión se cerrará en ${s} s por inactividad.`; idleBox.hidden = false; },
    onActive: () => { idleBox.hidden = true; },
    onTimeout: () => { idleBox.hidden = true; toast('Sesión cerrada por inactividad', 'info'); logout(); },
  });
  const tabs = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('mangavault-actividad') : null;
  tabs?.addEventListener('message', (e) => { if (e.data?.type === 'activity') idle.touch(); });
  let lastShared = 0;
  function activity() {
    idle.touch();
    if (Date.now() - lastShared > 5000) { lastShared = Date.now(); tabs?.postMessage({ type: 'activity' }); }
  }
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll']) window.addEventListener(ev, activity, { passive: true, capture: true });
  setInterval(() => idle.tick(), 1000);

  // ---------------------------------------------------------------- aviso del fin del plan gratuito
  const plan = freePlanNotice(CONFIG.FREE_PLAN);
  if (plan) document.querySelector('.topbar').after(planBanner(plan));

  // Sombra en la barra superior al desplazarse
  const onScroll = () => document.body.classList.toggle('scrolled', window.scrollY > 4);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // ---------------------------------------------------------------- rutas
  function route() {
    const m = location.hash.match(/^#\/series\/(.+)$/);
    lib.show(m ? { name: 'series', key: decodeURIComponent(m[1]) } : { name: 'home' });
    view.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }
  window.addEventListener('hashchange', route);

  // Las URLs firmadas de las portadas valen 1–2 h: se refresca la biblioteca periódicamente.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.loadedAt > CONFIG.LIBRARY_REFRESH_MS) refresh();
  });
  setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, CONFIG.LIBRARY_REFRESH_MS);

  route();
  refresh().then(() => api.reconcile());

  // Diagnóstico para las pruebas automáticas (sin tokens ni datos sensibles).
  Object.defineProperty(window, '__mangavault', { value: Object.freeze({
    get volumes() { return state.volumes; },
    get quota() { return state.quota; },
    refresh,
    version: CONFIG.VERSION,
  }) });
}

boot();
