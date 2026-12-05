/**
 * Vistas de la biblioteca: mangas (portadas), tomos de un manga y resultados de búsqueda.
 * Acciones por tomo: descargar, marcar como leído, editar, eliminar. Selección múltiple para
 * marcar como leídos/no leídos o eliminar varios. Filtro Todos / No leídos / Leídos.
 * Cada tomo muestra si está leído y cuándo se descargó por última vez.
 * Todo el texto del usuario se inserta como texto (nunca como HTML).
 */
import { h, clear, icon, iconButton } from './dom.js';
import { formatBytes, shortDate, longDate } from '../core/utils.js';
import { groupSeries, search, volumeLabel, READ_FILTERS, filterRead, filterSeries, nextUnread, continueReading, missingVolumes, missingLabel, SERIES_STATUS, statusLabel, featuredSeries } from '../core/library.js';
import { coverColor } from './coverColor.js';

function coverEl(url, alt, cls = 'cover') {
  const img = url
    ? h('img', { class: 'cover-img', src: url, alt, loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' })
    : h('div', { class: 'cover-img cover-placeholder loaded' }, icon('book', 36));
  if (url) {
    // Aparición suave al cargar (y sin parpadeo si ya estaba en caché)
    const done = () => img.classList.add('loaded');
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
    if (img.complete) queueMicrotask(done);
  }
  return h('div', { class: cls }, img);
}

export class LibraryView {
  /**
   * @param {HTMLElement} root
   * @param {object} actions { download(id), edit(id), remove(ids), setRead(ids, read), setStatus(series, status), changeCover(id), upload(series?) }
   */
  constructor(root, actions) {
    this.root = root;
    this.actions = actions;
    this.volumes = [];
    this.query = '';
    this.route = { name: 'home' };
    this.selecting = false;
    this.selected = new Set();
    this.readFilter = 'all';
    this.statusFilter = 'all';
    this.statuses = {};
    this.loading = true;
    // Cierra el menú «⋯» abierto al pulsar fuera o con Escape.
    document.addEventListener('click', (e) => { if (!e.target.closest?.('.more-wrap')) this._closeMenus(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._closeMenus(); });
  }

  _closeMenus() {
    for (const m of this.root.querySelectorAll('.more-menu:not([hidden])')) {
      m.hidden = true;
      m.previousElementSibling?.setAttribute('aria-expanded', 'false');
    }
  }

  /** v4.7.1: la biblioteca no pudo cargarse → panel persistente con «Reintentar» (sin esqueleto infinito). */
  setLoadError(err, onRetry) {
    this.loadError = { err, onRetry };
    this.render();
  }

  /** Vuelve a mostrar el esqueleto mientras se reintenta. */
  setLoading() {
    this.loadError = null;
    this.loading = true;
    this.render();
  }

  setData(volumes, statuses = this.statuses) {
    this.loading = false;
    this.loadError = null;
    this.volumes = volumes;
    this.statuses = statuses ?? {};
    const ids = new Set(volumes.map((v) => v.id));
    for (const id of [...this.selected]) if (!ids.has(id)) this.selected.delete(id);
    this.render();
  }

  setQuery(q) { this.query = q; this.render(); }

  show(route) {
    if (route.name !== this.route.name || route.key !== this.route.key) { this.selecting = false; this.selected.clear(); }
    this.route = route;
    this.render();
  }

  render() {
    const view = clear(this.root);
    view.classList.toggle('selecting', this.selecting);
    if (this.loading && this.loadError) { view.append(this._loadError()); return; }
    if (this.loading) { view.append(this._skeleton()); return; }
    if (!this.volumes.length) { view.append(this._empty()); this._bar(); return; }
    if (this.query.trim()) view.append(this._results());
    else if (this.route.name === 'series') view.append(this._series(this.route.key));
    else view.append(this._home());
    this._bar();
    this._sidebar();
  }

  // ------------------------------------------------------------------ vistas
  _loadError() {
    const { err, onRetry } = this.loadError;
    const SERVICE = { api: 'Servidor de la biblioteca (API)', storage: 'Almacenamiento (S3)', auth: 'Inicio de sesión (Cognito)', site: 'Sitio (CloudFront)' };
    const what = err?.code === 'Timeout' ? 'no respondió a tiempo' : err?.status >= 500 ? 'devolvió un error' : 'no está disponible ahora';
    return h('section', { class: 'load-error fade-in', id: 'library-error', role: 'alert' },
      icon('alert', 36),
      h('h2', {}, 'No se pudo cargar tu biblioteca'),
      h('span', { class: 'service', id: 'library-error-service' }, `${SERVICE[err?.service] ?? SERVICE.api} · ${what}`),
      h('p', {}, err?.message ?? 'Error desconocido.'),
      h('p', { class: 'muted small' }, 'Tus mangas siguen guardados: esto es un problema de conexión, no se ha borrado nada.'),
      h('button', { class: 'btn btn-primary', type: 'button', id: 'retry-library', onclick: onRetry }, icon('refresh', 18), 'Reintentar'));
  }

  /** Mientras llega la biblioteca: tarjetas con brillo en movimiento. */
  _skeleton() {
    return h('section', { class: 'section', id: 'library-loading', 'aria-busy': 'true', 'aria-label': 'Cargando la biblioteca' },
      h('div', { class: 'skeleton skeleton-feature' }),
      h('div', { class: 'skeleton skeleton-title' }),
      h('div', { class: 'grid grid-series' }, Array.from({ length: 6 }, () => h('div', { class: 'skeleton-card' },
        h('div', { class: 'skeleton skeleton-cover' }), h('div', { class: 'skeleton skeleton-line' }), h('div', { class: 'skeleton skeleton-line short' })))));
  }

  _statusOf(s) { return this.statuses[s.key]?.status ?? null; }

  _home() {
    const all = groupSeries(this.volumes);
    const series = filterSeries(all, this.readFilter)
      .filter((s) => this.statusFilter === 'all' || this._statusOf(s) === this.statusFilter);
    const read = this.volumes.filter((v) => v.readAt).length;
    const browsing = this.readFilter === 'all' && this.statusFilter === 'all' && !this.selecting;
    return h('section', { class: 'section fade-in' },
      browsing ? this._feature(all) : null,
      h('div', { class: 'section-head' },
        h('h2', {}, 'Biblioteca'),
        h('span', { class: 'muted small', id: 'library-count' }, `${all.length} manga(s) · ${this.volumes.length} tomo(s) · ${read} leído(s)`),
        this._selectToggle()),
      this.readFilter !== 'read' && !this.selecting && this.statusFilter === 'all' ? this._continueRow(all) : null,
      this._filters(true, 'home-filters'),
      series.length
        ? h('div', { class: 'grid grid-series', id: 'series-grid' }, series.map((s) => this._seriesCard(s)))
        : this._noneForFilter());
  }

  /** «Seguir leyendo»: el siguiente tomo sin leer de cada manga, empezando por los que llevas a medias. */
  _continueRow(series) {
    const items = continueReading(series).slice(0, 12);
    if (!items.length) return null;
    return h('section', { class: 'continue', id: 'continue-row', 'aria-label': 'Seguir leyendo' },
      h('h2', { class: 'continue-title' }, 'Seguir leyendo'),
      h('div', { class: 'continue-track' }, items.map(({ series: s, next }) => {
        const pct = Math.round((s.readCount / s.volumes.length) * 100);
        return h('article', { class: 'continue-card', dataset: { id: next.id, key: s.key } },
          h('a', { class: 'continue-cover', href: `#/series/${encodeURIComponent(s.key)}`, 'aria-label': `Abrir ${s.title}` },
            coverEl(next.coverUrl ?? s.cover, '')),
          h('div', { class: 'continue-body' },
            h('span', { class: 'eyebrow clamp-1' }, s.title),
            h('h3', {}, volumeLabel(next)),
            h('div', { class: 'progress', role: 'img', 'aria-label': `${s.readCount} de ${s.volumes.length} tomos leídos` },
              h('span', { style: { width: `${pct}%` } })),
            h('span', { class: 'muted small' }, `${s.readCount}/${s.volumes.length} leídos`),
            h('button', { class: 'btn btn-primary btn-sm', type: 'button', 'data-action': 'download', onclick: () => this.actions.download(next.id) },
              icon('download', 16), 'Descargar')));
      })));
  }

  /** Cabecera cinematográfica: el último manga leído (o el último subido), con su portada difuminada de fondo. */
  _feature(all) {
    const f = featuredSeries(all);
    if (!f) return null;
    const s = f.series;
    const next = nextUnread(s);
    const total = s.volumes.length;
    const pct = Math.round((s.readCount / total) * 100);
    const st = this._statusOf(s);
    const href = `#/series/${encodeURIComponent(s.key)}`;
    return h('section', { class: 'feature', id: 'feature', 'aria-label': `Destacado: ${s.title}` },
      s.cover ? h('div', { class: 'backdrop', 'aria-hidden': 'true' },
        h('img', { src: s.cover, alt: '', decoding: 'async', referrerpolicy: 'no-referrer', onload: (e) => e.target.classList.add('loaded') })) : null,
      h('div', { class: 'feature-body' },
        h('span', { class: 'eyebrow' }, f.reason === 'read' ? 'Lo último que leíste' : 'Añadido recientemente'),
        h('h2', { class: 'feature-title clamp-2' }, s.title),
        h('div', { class: 'feature-meta' },
          h('span', {}, `${total} tomo${total === 1 ? '' : 's'}`), h('span', { class: 'sep', 'aria-hidden': 'true' }),
          h('span', {}, `${s.readCount} leído${s.readCount === 1 ? '' : 's'}`),
          st ? [h('span', { class: 'sep', 'aria-hidden': 'true' }), h('span', { class: 'feature-status' }, h('span', { class: `dot s-${st}`, 'aria-hidden': 'true' }), statusLabel(st))] : null),
        h('div', { class: 'progress', role: 'img', 'aria-label': `${pct} % leído` }, h('span', { style: { width: `${pct}%` } })),
        h('div', { class: 'feature-actions' },
          next ? h('button', { class: 'btn btn-light', type: 'button', 'data-action': 'download', title: `Descargar ${next.fileName}`, onclick: () => this.actions.download(next.id) },
            icon('download', 18), `Siguiente: ${volumeLabel(next)}`)
            : h('span', { class: 'tag tag-read' }, icon('check', 14), 'Todo leído'),
          h('a', { class: 'btn btn-ghost', href }, icon('book', 18), 'Ver manga'))),
      h('a', { class: 'feature-cover-link', href, tabindex: '-1', 'aria-hidden': 'true' }, coverEl(s.cover, '', 'cover feature-cover')));
  }

  /** Barra lateral (sólo en pantallas anchas): las mismas opciones de siempre, a la vista. */
  _sidebar() {
    const nav = document.getElementById('side-nav');
    if (!nav) return;
    const home = this.route.name !== 'series' && !this.query.trim();
    const link = (id, label, ico, active, onclick) => h('button', { class: `side-link${active ? ' active' : ''}`, type: 'button', id, 'aria-pressed': String(active), onclick }, ico, label);
    const go = (fn) => () => { fn(); if (location.hash !== '#/' && location.hash !== '') location.hash = '#/'; else this.render(); };
    clear(nav).append(...[
      h('a', { class: `side-link${home ? ' active' : ''}`, href: '#/', id: 'side-home', 'aria-current': home ? 'page' : null }, icon('book', 18), 'Biblioteca'),
      h('p', { class: 'side-label' }, 'Lectura'),
      READ_FILTERS.map((f) => link(`side-filter-${f.id}`, f.label, icon(f.id === 'read' ? 'read' : f.id === 'unread' ? 'unread' : 'select', 18), this.readFilter === f.id,
        go(() => { this.readFilter = f.id; }))),
      h('p', { class: 'side-label' }, 'Estado'),
      link('side-status-all', 'Cualquier estado', h('span', { class: 'dot' }), this.statusFilter === 'all', go(() => { this.statusFilter = 'all'; })),
      SERIES_STATUS.map((st) => link(`side-status-${st.id}`, st.plural, h('span', { class: `dot s-${st.id}` }), this.statusFilter === st.id,
        go(() => { this.statusFilter = st.id; })))].flat());
  }

  _filters(withStatus = false, extra = '') {
    const chip = (id, label, active, onclick) => h('button', {
      class: `chip${active ? ' active' : ''}`, type: 'button', id, 'aria-pressed': String(active), onclick,
    }, label);
    return h('div', { class: `filters${extra ? ` ${extra}` : ''}` },
      h('div', { class: 'chip-group', role: 'group', 'aria-label': 'Filtrar por lectura' },
        READ_FILTERS.map((f) => chip(`filter-${f.id}`, f.label, this.readFilter === f.id, () => { this.readFilter = f.id; this.render(); }))),
      withStatus ? h('div', { class: 'chip-group', role: 'group', 'aria-label': 'Filtrar por estado' },
        chip('status-filter-all', 'Cualquier estado', this.statusFilter === 'all', () => { this.statusFilter = 'all'; this.render(); }),
        SERIES_STATUS.map((st) => chip(`status-filter-${st.id}`, st.plural, this.statusFilter === st.id, () => { this.statusFilter = st.id; this.render(); })))
        : null);
  }

  _noneForFilter() {
    return h('p', { class: 'empty-inline', id: 'filter-empty' },
      this.statusFilter !== 'all' ? `No tienes mangas con el estado «${statusLabel(this.statusFilter)}».`
        : this.readFilter === 'read' ? 'Todavía no has marcado nada como leído.' : '¡Lo tienes todo leído!');
  }

  _seriesCard(s) {
    const ids = s.volumes.map((v) => v.id);
    const nSel = ids.filter((id) => this.selected.has(id)).length;
    const onclick = () => {
      if (!this.selecting) { location.hash = `#/series/${encodeURIComponent(s.key)}`; return; }
      const all = nSel === ids.length;
      for (const id of ids) all ? this.selected.delete(id) : this.selected.add(id);
      this.render();
    };
    return h('article', { class: `series-card${nSel === ids.length && nSel ? ' selected' : nSel ? ' partial' : ''}`, dataset: { key: s.key } },
      h('button', { class: 'card-hit', type: 'button', onclick, 'aria-label': `${s.title}, ${ids.length} tomo(s)` },
        this.selecting ? h('span', { class: `check${nSel === ids.length ? ' on' : ''}`, 'aria-hidden': 'true' }, icon('check', 16)) : null,
        (() => {
          const c = coverEl(s.cover, '');
          const st = this._statusOf(s);
          if (st) c.append(h('span', { class: `status-badge s-${st}` }, statusLabel(st)));
          if (s.readCount === ids.length) c.append(h('span', { class: 'done-badge', title: 'Leído', 'aria-hidden': 'true' }, icon('check', 16)));
          else if (s.readCount > 0) {
            const pct = Math.round((s.readCount / ids.length) * 100);
            c.append(h('span', { class: 'cover-progress', role: 'img', 'aria-label': `${s.readCount} de ${ids.length} leídos`, title: `${s.readCount} de ${ids.length} leídos` },
              h('b', {}, `${pct}%`), h('span', { style: { width: `${pct}%` } })));
          }
          return c;
        })()),
      h('div', { class: 'card-body' },
        h('h3', { class: 'clamp-2' }, s.title),
        h('span', { class: 'meta' }, `${ids.length} tomo${ids.length === 1 ? '' : 's'} · ${formatBytes(s.size)}`),
        h('span', { class: `read-progress${s.readCount === ids.length ? ' done' : ''}` },
          s.readCount === ids.length ? [icon('check', 14), ' Leído'] : `${s.readCount}/${ids.length} leídos`),
        (() => { const miss = missingVolumes(s).length; return miss ? h('span', { class: 'missing-hint' }, icon('alert', 13), ` Faltan ${miss}`) : null; })()));
  }

  _series(key) {
    const s = groupSeries(this.volumes).find((x) => x.key === key);
    if (!s) { queueMicrotask(() => { location.hash = '#/'; }); return h('div'); }
    const hero = h('div', { class: 'series-hero' },
        // Fondo: la portada grande y difuminada (estilo plataforma de streaming)
        s.cover ? h('div', { class: 'hero-backdrop', 'aria-hidden': 'true' },
          h('img', { src: s.cover, alt: '', decoding: 'async', referrerpolicy: 'no-referrer', onload: (e) => e.target.classList.add('loaded') })) : null,
        h('a', { class: 'btn btn-ghost btn-sm back', href: '#/' }, icon('back', 18), 'Biblioteca'),
        h('div', { class: 'hero-content' },
          coverEl(s.cover, '', 'hero-cover'),
          h('div', {},
            h('span', { class: 'eyebrow' }, 'Manga'),
            h('h1', { id: 'series-title' }, s.title),
            h('div', { class: 'hero-stats' },
              h('span', { class: 'stat' }, icon('book', 15), `${s.volumes.length} tomo${s.volumes.length === 1 ? '' : 's'}`),
              h('span', { class: 'stat' }, icon('check', 15), `${s.readCount} leído${s.readCount === 1 ? '' : 's'}`),
              h('span', { class: 'stat' }, icon('download', 15), formatBytes(s.size))),
            this._missing(s),
            this._statusPicker(s),
            h('div', { class: 'hero-actions' },
              this._nextButton(s),
              h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => this.actions.upload(s.title) }, icon('upload', 18), 'Añadir tomos')))));
    // Tiñe la cabecera con el color de la portada (si se puede leer; si no, se queda el morado).
    coverColor(s.cover).then((c) => { if (c) { hero.style.setProperty('--tint', `${c[0]}, ${c[1]}, ${c[2]}`); hero.classList.add('tinted'); } });
    return h('section', { class: 'fade-in' },
      hero,
      h('div', { class: 'section-head' }, h('h2', {}, 'Tomos'), this._selectToggle()),
      this._filters(),
      this._volumeGrid(filterRead(s.volumes, this.readFilter)));
  }

  _missing(s) {
    const miss = missingVolumes(s);
    if (!miss.length) return null;
    return h('p', { class: 'missing', id: 'missing' }, icon('alert', 16),
      ` Falta${miss.length === 1 ? '' : 'n'}: ${miss.length === 1 ? 'Tomo' : 'Tomos'} ${missingLabel(miss)}`);
  }

  /** Estado del manga: un clic lo pone; otro clic en el mismo lo quita. */
  _statusPicker(s) {
    const current = this._statusOf(s);
    return h('div', { class: 'status-picker', role: 'group', 'aria-label': 'Estado del manga' },
      h('span', { class: 'muted small' }, 'Estado:'),
      SERIES_STATUS.map((st) => h('button', {
        class: `seg s-${st.id}${current === st.id ? ' on' : ''}`, type: 'button', id: `status-${st.id}`, 'aria-pressed': String(current === st.id),
        title: current === st.id ? 'Pulsa otra vez para quitar el estado' : `Marcar como «${st.label}»`,
        onclick: () => this.actions.setStatus(s.title, current === st.id ? null : st.id),
      }, st.label)));
  }

  /** «Siguiente: Tomo N» descarga el primer tomo sin leer; si no queda ninguno, «Todo leído». */
  _nextButton(s) {
    const next = nextUnread(s);
    if (!next) return h('span', { class: 'tag tag-read', id: 'all-read' }, icon('check', 14), 'Todo leído');
    return h('button', { class: 'btn btn-primary', type: 'button', id: 'next-volume', title: `Descargar ${next.fileName}`,
      onclick: () => this.actions.download(next.id) }, icon('download', 18), `Siguiente: ${volumeLabel(next)}`);
  }

  _volumeGrid(list, showSeries = false) {
    return list.length
      ? h('div', { class: 'grid grid-volumes', id: 'volume-grid' }, list.map((v) => this._volumeCard(v, showSeries)))
      : this._noneForFilter();
  }

  _results() {
    const matches = search(this.volumes, this.query);
    const found = filterRead(matches, this.readFilter);
    return h('section', { class: 'section fade-in' },
      h('div', { class: 'section-head' },
        h('h2', {}, 'Resultados'),
        h('span', { class: 'muted small', id: 'result-count' }, `${found.length} tomo(s)`),
        found.length ? this._selectToggle() : null),
      matches.length ? this._filters() : null,
      !matches.length ? h('p', { class: 'empty-inline' }, 'No hay resultados para esa búsqueda.') : this._volumeGrid(found, true));
  }

  _volumeCard(v, showSeries = false) {
    const sel = this.selected.has(v.id);
    const toggle = () => { sel ? this.selected.delete(v.id) : this.selected.add(v.id); this.render(); };
    const downloaded = shortDate(v.downloadedAt);
    return h('article', { class: `volume-card${sel ? ' selected' : ''}${v.readAt ? ' is-read' : ''}`, dataset: { id: v.id } },
      h('button', { class: 'vol-cover', type: 'button', 'aria-label': this.selecting ? `Seleccionar ${volumeLabel(v)}` : `Descargar ${v.fileName}`,
        onclick: () => (this.selecting ? toggle() : this.actions.download(v.id)) },
        this.selecting ? h('span', { class: `check${sel ? ' on' : ''}`, 'aria-hidden': 'true' }, icon('check', 16)) : null,
        coverEl(v.coverUrl, '')),
      h('div', { class: 'card-body' },
        showSeries ? h('span', { class: 'eyebrow clamp-1' }, v.series) : null,
        h('h3', {}, volumeLabel(v)),
        v.title ? h('p', { class: 'clamp-1' }, v.title) : null,
        h('p', { class: 'muted small clamp-1', title: v.fileName }, v.fileName),
        h('p', { class: 'muted small' }, formatBytes(v.size)),
        h('div', { class: 'tags' },
          v.readAt ? h('span', { class: 'tag tag-read', title: `Marcado como leído el ${longDate(v.readAt)}` }, icon('check', 13), 'Leído') : null,
          downloaded ? h('span', { class: 'tag', title: `Última descarga: ${longDate(v.downloadedAt)}` }, icon('download', 13), `Descargado ${downloaded}`) : null),
        h('div', { class: 'card-actions' },
          h('button', { class: 'btn btn-primary btn-sm', type: 'button', 'data-action': 'download', onclick: () => this.actions.download(v.id) }, icon('download', 16), 'Descargar'),
          h('button', { class: `btn btn-sm btn-read${v.readAt ? ' on' : ''}`, type: 'button', 'data-action': 'read', 'aria-pressed': String(!!v.readAt),
            title: v.readAt ? 'Pulsa para marcarlo como no leído' : 'Marcar como leído', onclick: () => this.actions.setRead([v.id], !v.readAt) },
          icon(v.readAt ? 'check' : 'unread', 16), v.readAt ? 'Leído' : 'Marcar leído'),
          this._moreMenu(v))));
  }

  /** Menú «⋯»: editar y eliminar quedan a un clic más, para no borrar nada por accidente. */
  _moreMenu(v) {
    const menu = h('div', { class: 'more-menu', role: 'menu', hidden: true },
      h('button', { class: 'menu-item', type: 'button', role: 'menuitem', 'data-action': 'edit', onclick: () => { menu.hidden = true; this.actions.edit(v.id); } },
        icon('edit', 16), 'Editar manga y tomo'),
      h('button', { class: 'menu-item', type: 'button', role: 'menuitem', 'data-action': 'cover', onclick: () => { menu.hidden = true; this.actions.changeCover(v.id); } },
        icon('image', 16), 'Cambiar portada'),
      h('button', { class: 'menu-item danger', type: 'button', role: 'menuitem', 'data-action': 'delete', onclick: () => { menu.hidden = true; this.actions.remove([v.id]); } },
        icon('trash', 16), 'Eliminar'));
    const btn = iconButton('more', 'Más opciones', (e) => {
      e.stopPropagation();
      const open = menu.hidden;
      this._closeMenus();
      menu.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (open) menu.querySelector('button')?.focus();
    }, { 'data-action': 'more', 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
    return h('div', { class: 'more-wrap' }, btn, menu);
  }

  _empty() {
    return h('div', { class: 'empty fade-in', id: 'empty-state' },
      h('img', { class: 'empty-art', src: 'assets/empty-shelf.svg', alt: '', width: 300, height: 180 }),
      h('h2', {}, 'Tu biblioteca está vacía'),
      h('p', { class: 'muted' }, 'Sube tus mangas en PDF. Se guardan en tu almacenamiento privado y puedes descargarlos cuando quieras.'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => this.actions.upload() }, icon('upload', 18), 'Subir PDF'),
      h('p', { class: 'muted small' }, 'También puedes arrastrar archivos a esta ventana.'));
  }

  // ------------------------------------------------------------------ selección
  _selectToggle() {
    return h('button', { class: `btn btn-ghost btn-sm${this.selecting ? ' active' : ''}`, type: 'button', id: 'select-toggle',
      'aria-pressed': String(this.selecting),
      onclick: () => { this.selecting = !this.selecting; this.selected.clear(); this.render(); } },
    icon('select', 16), this.selecting ? 'Terminar' : 'Seleccionar');
  }

  _bar() {
    document.getElementById('selection-bar')?.remove();
    if (!this.selecting) return;
    const n = this.selected.size;
    const bytes = this.volumes.filter((v) => this.selected.has(v.id)).reduce((a, v) => a + v.size, 0);
    document.body.append(h('div', { class: 'selection-bar', id: 'selection-bar', role: 'region', 'aria-label': 'Selección' },
      h('strong', { id: 'selection-count' }, `${n} seleccionado(s)`),
      h('span', { class: 'muted small' }, formatBytes(bytes)),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { this.selecting = false; this.selected.clear(); this.render(); } }, 'Cancelar'),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', id: 'mark-read-selected', disabled: n === 0,
        onclick: async () => { if (await this.actions.setRead([...this.selected], true)) { this.selecting = false; this.selected.clear(); this.render(); } } },
      icon('read', 16), 'Leídos'),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', id: 'mark-unread-selected', disabled: n === 0,
        onclick: async () => { if (await this.actions.setRead([...this.selected], false)) { this.selecting = false; this.selected.clear(); this.render(); } } },
      icon('unread', 16), 'No leídos'),
      h('button', { class: 'btn btn-danger btn-sm', type: 'button', id: 'delete-selected', disabled: n === 0,
        onclick: async () => { if (await this.actions.remove([...this.selected])) { this.selecting = false; this.selected.clear(); this.render(); } } },
      icon('trash', 16), 'Eliminar')));
  }
}
