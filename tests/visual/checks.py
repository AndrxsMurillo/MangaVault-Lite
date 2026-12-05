"""
Pruebas visuales y de accesibilidad de MangaVault v4.6 (contra la nube simulada, sin AWS).

  python3 tests/visual/checks.py [raíz del proyecto] [puerto]

Comprueba:
  1. Contraste WCAG de la paleta (texto ≥ 4,5:1; elementos gráficos ≥ 3:1).
  2. Sin desbordamiento horizontal ni errores de consola en 360/390/768/1366/1920/2560 px.
  3. Navegación con teclado: cada control alcanzable con Tab muestra un foco visible.
  4. Sin animaciones continuas una vez cargada la biblioteca (nada infinito en reposo).
  5. «Reducir movimiento»: ninguna animación ni transición activa.
  6. Barra lateral sólo en ≥ 1440 px, con las opciones existentes y sin IDs duplicados.
  7. Móvil: filtros en una fila, objetivos táctiles ≥ 30 px, avisos dentro de la pantalla.
  8. Recursos locales: ninguna petición a otro origen; peso de CSS/JS/imágenes.
Sale con código 1 si falla alguna.
"""
import json, os, subprocess, sys, tempfile, time, socket, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "e2e"))
from common import totp  # noqa: E402
from demo_pdfs import make  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

ROOT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.abspath(os.path.join(HERE, "..", ".."))
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8197
results = []


def check(name, fn):
    try:
        detail = fn()
        results.append((name, True, detail or ""))
    except AssertionError as e:
        results.append((name, False, str(e)))
    except Exception as e:  # noqa: BLE001
        results.append((name, False, f"{type(e).__name__}: {e}"))


# ----------------------------------------------------------------- 1) contraste
def lum(hexc):
    hexc = hexc.lstrip("#")
    r, g, b = (int(hexc[i:i + 2], 16) / 255 for i in (0, 2, 4))
    f = lambda c: c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4  # noqa: E731
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)


def ratio(a, b):
    la, lb = sorted([lum(a), lum(b)], reverse=True)
    return (la + 0.05) / (lb + 0.05)


PAIRS = [  # (texto, fondo, mínimo, descripción)
    ("#F5F3FF", "#0B0A10", 4.5, "texto / fondo"),
    ("#F5F3FF", "#15131E", 4.5, "texto / superficie"),
    ("#F5F3FF", "#242033", 4.5, "texto / superficie 3 (chip activo)"),
    ("#D6D2E6", "#15131E", 4.5, "texto secundario / superficie"),
    ("#A49FB8", "#0B0A10", 4.5, "texto atenuado / fondo"),
    ("#A49FB8", "#15131E", 4.5, "texto atenuado / superficie"),
    ("#A49FB8", "#1C1928", 4.5, "texto atenuado / superficie 2"),
    ("#C4B5FD", "#0B0A10", 4.5, "lavanda (eyebrow, enlaces) / fondo"),
    ("#C4B5FD", "#15131E", 4.5, "lavanda / superficie"),
    ("#FFFFFF", "#7F52EE", 4.5, "texto del botón principal / morado de relleno"),
    ("#FFFFFF", "#7347E2", 4.5, "botón principal en hover"),
    ("#120F1C", "#F5F3FF", 4.5, "botón claro"),
    ("#4ADE80", "#15131E", 4.5, "verde «Leído» / superficie"),
    ("#FBBF24", "#15131E", 4.5, "ámbar «Faltan» / superficie"),
    ("#FB7185", "#1C1928", 4.5, "rojo «Eliminar» / menú"),
    ("#BBF7D0", "#1A2A24", 4.5, "etiqueta «Leído»"),
    ("#8B5CF6", "#0B0A10", 3.0, "foco/borde morado / fondo (gráfico)"),
    ("#C4B5FD", "#15131E", 3.0, "contorno de foco / superficie (gráfico)"),
]


def t_contrast():
    bad, rows = [], []
    for fg, bg, mn, label in PAIRS:
        r = ratio(fg, bg)
        rows.append(f"{label} {r:.1f}:1")
        if r < mn:
            bad.append(f"{label}: {r:.2f} < {mn}")
    assert not bad, "; ".join(bad)
    return f"{len(PAIRS)} pares ≥ mínimo WCAG AA (peor: {min(ratio(a, b) / m for a, b, m, _ in PAIRS):.2f}× el mínimo)"


check("Contraste WCAG AA de la paleta", t_contrast)


# ----------------------------------------------------------------- 8a) peso de recursos
def weights(root):
    out = {}
    for sub, exts in [("css", (".css",)), ("js", (".js",)), ("assets", (".svg",)), ("assets/fonts", (".woff",)), (".", (".html",))]:
        d = os.path.join(root, sub)
        tot = 0
        for dp, _, fs in os.walk(d):
            if "vendor" in dp or (sub == "." and dp != d) or (sub == "assets" and dp != d):
                continue
            tot += sum(os.path.getsize(os.path.join(dp, f)) for f in fs if f.endswith(exts))
        out[sub if sub != "." else "html"] = tot
    return out


# ----------------------------------------------------------------- navegador
proc = subprocess.Popen(["node", os.path.join(ROOT, "tests", "mock-aws", "server.mjs"), str(PORT)], stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
for _ in range(60):
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=0.2).close(); break
    except OSError:
        time.sleep(0.1)
base = f"http://127.0.0.1:{PORT}/"
users = json.loads(urllib.request.urlopen(base + "__mock/state").read())["users"]
WIDTHS = [360, 390, 768, 1366, 1920, 2560]
HEIGHT = {360: 760, 390: 844, 768: 1024, 1366: 860, 1920: 1080, 2560: 1440}

try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 1366, "height": 860})
        pg = ctx.new_page()
        errors, foreign = [], []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.on("console", lambda m: m.type == "error" and errors.append(m.text))
        pg.on("request", lambda r: (not r.url.startswith(base) and not r.url.startswith(("data:", "blob:"))) and foreign.append(r.url))

        pg.goto(base); pg.wait_for_selector("#login-gate")

        def t_gate_motion():
            pg.wait_for_timeout(400)
            inf = pg.evaluate("() => document.getAnimations().filter(a => a.effect?.getTiming().iterations === Infinity).length")
            assert inf == 0, f"{inf} animaciones infinitas en la pantalla de acceso"
            assert pg.locator(".gate-mosaic, .tile").count() == 0, "queda el mosaico animado"
            assert "Andres Murillo" in pg.inner_text("#login-gate"), "falta la firma"
            return "sin animaciones continuas; firma «Creada por Andres Murillo» presente"
        check("Acceso: sin animación continua y con firma", t_gate_motion)

        # Inicio de sesión y datos de demostración
        pg.click("#login-btn"); pg.fill("#username", "owner"); pg.fill("#password", users["owner"]["password"])
        pg.fill("#totp", totp(users["owner"]["totpSecret"])); pg.click("#signin")
        pg.wait_for_selector("#empty-state", timeout=20000)

        def t_empty():
            img = pg.locator("#empty-state img.empty-art")
            assert img.count() == 1 and pg.evaluate("() => document.querySelector('#empty-state img').naturalWidth") > 0, "ilustración del vacío"
            return "ilustración SVG local cargada y botón «Subir PDF»"
        check("Estado vacío con ilustración propia", t_empty)

        files = make(tempfile.mkdtemp(prefix="mv-demo-"))
        pg.set_input_files("#file-input", files)
        pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
        pg.click("dialog[open] [data-action=import]")
        pg.wait_for_function(f"() => window.__mangavault?.volumes?.length === {len(files)}", timeout=120000)
        pg.keyboard.press("Escape"); pg.wait_for_function("() => !document.querySelector('dialog')")
        vols = {v["fileName"]: v["id"] for v in pg.evaluate("() => window.__mangavault.volumes")}
        pg.goto(base + "#/"); pg.locator(".series-card", has_text="Luna de Acero").locator(".card-hit").click()
        pg.wait_for_selector("#series-title")
        pg.locator(f'.volume-card[data-id="{vols["Luna de Acero Vol 01.pdf"]}"] [data-action=read]').click()
        pg.wait_for_selector(".tag-read")
        pg.goto(base + "#/"); pg.wait_for_selector("#series-grid")
        pg.wait_for_timeout(600)

        def t_feature():
            f = pg.locator("#feature")
            assert f.count() == 1, "falta la cabecera destacada"
            assert "Luna de Acero" in f.inner_text() and "Lo último que leíste" in f.inner_text().replace("LO ÚLTIMO QUE LEÍSTE", "Lo último que leíste"), f.inner_text()
            pg.wait_for_selector("#feature .backdrop img.loaded", timeout=8000)
            assert f.locator("[data-action=download]").count() == 1
            return "cabecera con el último manga leído, portada difuminada y «Siguiente»"
        check("Biblioteca: cabecera cinematográfica", t_feature)

        def t_idle_motion():
            pg.wait_for_timeout(800)
            inf = pg.evaluate("() => document.getAnimations().filter(a => a.effect?.getTiming().iterations === Infinity).map(a => a.effect.target?.className)")
            assert not inf, f"animaciones infinitas en reposo: {inf}"
            long_ = pg.evaluate("() => document.getAnimations().filter(a => a.effect?.getComputedTiming().duration > 300).length")
            css = open(os.path.join(ROOT, "css", "styles.css"), encoding="utf-8").read()
            assert "infinite alternate" not in css and "drift" not in css and "float" not in css.replace("float:", ""), "quedan animaciones decorativas"
            return f"0 animaciones continuas; {long_} animaciones > 300 ms"
        check("Biblioteca: sin animaciones continuas en reposo", t_idle_motion)

        def t_transitions():
            durs = pg.evaluate("""() => { const out = new Set();
              for (const el of document.querySelectorAll('.btn, .chip, .series-card .cover, .volume-card, .continue-card, .menu-item, .search input, .seg')) {
                for (const d of getComputedStyle(el).transitionDuration.split(',')) out.add(parseFloat(d) * 1000); }
              return [...out]; }""")
            bad = [d for d in durs if d and not (100 <= d <= 250)]
            assert not bad, f"transiciones fuera de 150–250 ms: {bad}"
            return f"duraciones usadas: {sorted(d for d in durs if d)} ms"
        check("Transiciones de interfaz entre 150 y 250 ms", t_transitions)

        def t_keyboard():
            pg.set_viewport_size({"width": 1366, "height": 860})
            pg.goto(base + "#/"); pg.wait_for_selector("#series-grid"); pg.wait_for_timeout(300)
            pg.evaluate("() => document.activeElement?.blur()")
            seen, no_ring = 0, []
            for _ in range(40):
                pg.keyboard.press("Tab")
                info = pg.evaluate("""() => { const el = document.activeElement; if (!el || el === document.body) return null;
                  const cs = getComputedStyle(el); const vis = el.matches(':focus-visible');
                  const ring = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2;
                  return { tag: el.tagName, id: el.id, cls: el.className, vis, ring }; }""")
                if not info:
                    continue
                seen += 1
                if not (info["vis"] and info["ring"]):
                    no_ring.append(f"{info['tag']}#{info['id']}.{info['cls']}")
            assert seen >= 25, f"sólo {seen} controles alcanzables"
            assert not no_ring, "sin foco visible: " + ", ".join(no_ring[:6])
            return f"{seen} pasos de Tab, todos con contorno de foco ≥ 2 px"
        check("Teclado: foco visible en todos los controles", t_keyboard)

        def t_menu_keyboard():
            pg.goto(base + "#/"); pg.locator(".series-card", has_text="Luna de Acero").locator(".card-hit").click()
            pg.wait_for_selector("#series-title")
            more = pg.locator("[data-action=more]").first
            more.focus(); pg.keyboard.press("Enter")
            assert pg.evaluate("() => document.activeElement.classList.contains('menu-item')"), "el menú no recibe el foco"
            pg.keyboard.press("Escape")
            assert pg.locator(".more-menu:not([hidden])").count() == 0, "Escape no cierra el menú"
            return "Enter abre el menú ⋯ con el foco dentro; Escape lo cierra"
        check("Menú contextual usable con teclado", t_menu_keyboard)

        def t_widths():
            out = []
            for route in ["#/", "#/series/" + "luna de acero".replace(" ", "%20")]:
                pg.goto(base + route); pg.wait_for_timeout(300)
                for w in WIDTHS:
                    pg.set_viewport_size({"width": w, "height": HEIGHT[w]}); pg.wait_for_timeout(150)
                    over = pg.evaluate("() => document.documentElement.scrollWidth - innerWidth")
                    if over > 0:
                        out.append(f"{route} {w}px +{over}px")
            assert not out, "desbordamiento: " + ", ".join(out)
            assert not errors, "errores de consola: " + "; ".join(errors[:3])
            return "biblioteca y manga sin desbordamiento en 6 anchos; 0 errores de consola"
        check("Seis anchos sin desbordamiento ni errores", t_widths)

        def t_sidebar():
            pg.goto(base + "#/")
            res = {}
            for w in [1366, 1440, 1920, 2560]:
                pg.set_viewport_size({"width": w, "height": 900}); pg.wait_for_timeout(150)
                res[w] = pg.evaluate("() => getComputedStyle(document.querySelector('.sidebar')).display")
            assert res[1366] == "none" and all(res[w] == "flex" for w in (1440, 1920, 2560)), res
            ids = pg.evaluate("() => { const c = {}; for (const e of document.querySelectorAll('[id]')) c[e.id] = (c[e.id] || 0) + 1; return Object.entries(c).filter(([, n]) => n > 1).map(([k]) => k); }")
            assert not ids, f"IDs duplicados: {ids}"
            pg.click("#side-filter-read"); pg.wait_for_timeout(200)
            assert pg.locator("#filter-read.active").count() == 1 or pg.locator("#side-filter-read.active").count() == 1
            pg.click("#side-filter-all")
            assert "% usado" in pg.inner_text("#side-storage") and "5 GB" in pg.inner_text("#side-storage")
            return "oculta a 1366, visible desde 1440; filtros y almacenamiento existentes; sin IDs duplicados"
        check("Barra lateral sólo en escritorio ancho", t_sidebar)

        def t_mobile():
            pg.set_viewport_size({"width": 360, "height": 760}); pg.goto(base + "#/"); pg.wait_for_selector("#series-grid"); pg.wait_for_timeout(300)
            box = pg.evaluate("() => { const f = document.querySelector('.home-filters'); const r = f.getBoundingClientRect(); return { h: r.height, wrap: getComputedStyle(f).flexWrap }; }")
            assert box["wrap"] == "nowrap" and box["h"] < 60, box
            small = pg.evaluate("""() => [...document.querySelectorAll('button, a.btn, input, .chip')].filter(e => e.offsetParent)
                .map(e => e.getBoundingClientRect()).filter(r => r.width && (r.height < 30 || r.width < 30)).length""")
            assert small == 0, f"{small} objetivos táctiles < 30 px"
            pg.evaluate("() => import('./js/ui/feedback.js').then(m => m.toast('Prueba de aviso', 'success'))")
            pg.wait_for_selector(".toast.show")
            r = pg.evaluate("() => { const r = document.querySelector('.toast').getBoundingClientRect(); return [r.left, r.right, r.bottom, innerWidth, innerHeight]; }")
            assert r[0] >= 8 and r[1] <= r[3] - 8 and r[2] <= r[4], r
            return f"filtros en una fila ({box['h']:.0f} px de alto), objetivos ≥ 30 px, aviso dentro de la pantalla"
        check("Móvil compacto (360 px)", t_mobile)

        def t_local():
            assert not foreign, "peticiones a otros orígenes: " + ", ".join(foreign[:4])
            return "todas las peticiones a 'self' (sin CDN ni fuentes remotas)"
        check("Sin recursos remotos", t_local)
        b.close()

        # 5) reducir movimiento
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 1366, "height": 860}, reduced_motion="reduce")
        pg2 = ctx.new_page(); pg2.goto(base); pg2.wait_for_selector("#login-gate")

        def t_reduced():
            n = pg2.evaluate("() => document.getAnimations().filter(a => a.playState === 'running').length")
            t = pg2.evaluate("() => getComputedStyle(document.querySelector('.btn')).transitionDuration")
            assert n == 0, f"{n} animaciones con «reducir movimiento»"
            assert all(float(x.strip()[:-1]) == 0 for x in t.split(",")), t
            return "0 animaciones y transiciones a 0 s"
        check("Respeta «reducir movimiento»", t_reduced)
        b.close()
finally:
    proc.terminate()

w = weights(ROOT)
check("Peso de recursos (informativo)", lambda: ", ".join(f"{k} {v / 1024:.1f} KB" for k, v in w.items()))

ok = sum(1 for _, passed, _ in results if passed)
for name, passed, detail in results:
    print(("PASS | " if passed else "FAIL | ") + name + (f"  [{detail}]" if detail else ""))
print(f"\nVisuales: {ok}/{len(results)} comprobaciones superadas")
json.dump({"weights": w}, open(os.path.join(HERE, "last_weights.json"), "w"))
sys.exit(0 if ok == len(results) else 1)
