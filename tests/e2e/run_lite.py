"""
Pruebas E2E obligatorias de MangaVault Lite, en Chrome real contra la nube SIMULADA
(tests/mock-aws/server.mjs: Cognito con PKCE + TOTP, la API real del backend y un S3 privado
que sólo acepta URLs prefirmadas válidas). No se contacta con AWS.

Uso:  python3 tests/e2e/run_lite.py [--large-dir /tmp/mv_large] [--chrome RUTA]
Requiere los PDF grandes (se generan solos con tests/fixtures/generate_large.py si faltan).
Resultados: tests/e2e/last_lite_results.txt, métricas en last_lite_metrics.json y capturas en
tests/e2e/screenshots/lite_*.png
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(__file__))
from common import ROOT, SHOTS, Results, free_port, find_chrome, pdf, start_mock, totp  # noqa: E402

MB = 1024 * 1024


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 * MB), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--large-dir", default="/tmp/mv_large")
    ap.add_argument("--chrome")
    args = ap.parse_args()
    large = {n: os.path.join(args.large_dir, f"Prueba Grande {n}MB Vol 01.pdf") for n in (50, 100, 200, 70)}
    missing = [str(n) for n, p in large.items() if not os.path.exists(p)]
    if missing:
        subprocess.run([sys.executable, os.path.join(ROOT, "tests", "fixtures", "generate_large.py"), args.large_dir, *missing], check=True)
    os.makedirs(SHOTS, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="mvlite-")
    renamed_dup = os.path.join(tmp, "Copia renombrada.pdf")
    shutil.copy(pdf("Demo Ronin Vol 01.pdf"), renamed_dup)

    port = free_port()
    srv = start_mock(port)
    base = f"http://127.0.0.1:{port}/"
    R = Results()
    metrics = {}

    def http(method, path, token=None, body=None, raw_url=None):
        req = urllib.request.Request(raw_url or base + path.lstrip("/"), method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={**({"authorization": f"Bearer {token}"} if token else {}), **({"content-type": "application/json"} if body is not None else {})})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    state = lambda: json.loads(http("GET", "__mock/state")[1])
    cfg = lambda **kw: http("POST", "__mock/config", body=kw)
    users = state()["users"]
    errors = []

    try:
        with sync_playwright() as p:
            chrome = find_chrome(args.chrome)
            browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))

            def new_page(ctx, label):
                pg = ctx.new_page()
                pg.on("console", lambda m: m.type == "error" and errors.append(f"{label}: {m.text[:200]}"))
                pg.on("pageerror", lambda e: errors.append(f"{label} pageerror: {e}"))
                return pg

            def login(pg, user="owner", code=None):
                pg.goto(base)
                pg.click("#login-btn")
                pg.fill("#username", user)
                pg.fill("#password", users[user]["password"])
                pg.fill("#totp", code or totp(users[user]["totpSecret"]))
                pg.click("#signin")

            ctx = browser.new_context(viewport={"width": 1366, "height": 860}, accept_downloads=True)
            A = new_page(ctx, "escritorio")
            tokens = []
            A.on("request", lambda r: "/mock-api/" in r.url and r.headers.get("authorization") and tokens.append(r.headers["authorization"][7:]))

            def wait_volumes(n, timeout=120000):
                A.wait_for_function(f"() => window.__mangavault?.volumes?.length === {n}", timeout=timeout)

            def quota():
                return A.evaluate("() => window.__mangavault.quota")

            def shot(pg, name, full=False):
                pg.wait_for_timeout(250)
                pg.screenshot(path=os.path.join(SHOTS, f"lite_{name}.png"), full_page=full)

            def dump(label):
                info = A.evaluate("() => ({ url: location.href, dialogs: [...document.querySelectorAll('dialog')].map(d => (d.open ? 'OPEN ' : 'closed ') + d.textContent.slice(0, 300)), toasts: document.querySelector('#toasts')?.textContent })")
                A.screenshot(path=os.path.join(SHOTS, f"debug_{label}.png"))
                return json.dumps(info, ensure_ascii=False)[:900]

            def upload(files, expect_ok, timeout=600000):
                A.set_input_files("#file-input", files)
                try:
                    A.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !document.querySelector('dialog[open] #upload-summary').textContent.startsWith('Preparando'); }", timeout=min(timeout, 120000))
                except Exception as e:
                    raise AssertionError("diálogo de subida no listo: " + dump("upload")) from e
                summary = A.inner_text("#upload-summary")
                if expect_ok:
                    A.click("[data-action=import]")
                    A.wait_for_function(f"() => /^\\d+ subido/.test(document.querySelector('#upload-summary')?.textContent ?? '')", timeout=timeout)
                return summary

            def close_dialog():
                if A.locator("dialog[open]").count():
                    A.keyboard.press("Escape")
                A.wait_for_function("() => !document.querySelector('dialog')")

            # ------------------------------------------------------------------ acceso
            def t_private():
                A.goto(base)
                A.wait_for_selector("#login-gate")
                assert A.locator(".series-card, .volume-card").count() == 0
                st, _ = http("GET", "mock-api/v1/library")
                assert st == 401, st
                st_reg, _ = http("GET", "mock-cognito/signup")
                shot(A, "01_acceso")
                return f"sin sesión sólo la pantalla de acceso; API sin token → {st}; registro público → {st_reg}"
            R.check("Inicio de sesión privado: sin sesión no se ve nada y no hay registro público", t_private)

            def t_login():
                login(A, code="000000")
                A.wait_for_selector("text=Código de verificación incorrecto", timeout=10000)
                login(A)
                A.wait_for_selector("#empty-state", timeout=20000)
                ls = A.evaluate("() => [localStorage.length, Object.keys(sessionStorage)]")
                assert ls[0] == 0 and not ls[1], ls
                shot(A, "02_biblioteca_vacia")
                return "contraseña + MFA TOTP con PKCE; código MFA erróneo rechazado; tokens sólo en memoria"
            R.check("Inicio de sesión con contraseña + MFA (PKCE, tokens sólo en memoria)", t_login)

            # ------------------------------------------------------------------ subida múltiple, portadas, duplicados
            def t_multi_upload():
                summary = upload([pdf("Demo Ronin Vol 01.pdf"), pdf("Demo Ronin Vol 02.pdf"), pdf("estrellas_del_cafe_tomo_1.pdf"), pdf("no_es_pdf.pdf")], False)
                assert summary.startswith("3 de 4"), summary
                assert "No es un PDF válido" in A.inner_text("dialog[open]")
                shot(A, "03_subida_multiple")
                A.click("[data-action=import]")
                A.wait_for_function("() => /^3 subido/.test(document.querySelector('#upload-summary')?.textContent ?? '')", timeout=60000)
                wait_volumes(3)
                close_dialog()
                vols = A.evaluate("() => window.__mangavault.volumes")
                assert all(v["coverUrl"] for v in vols), "portadas"
                A.wait_for_function("() => [...document.querySelectorAll('.series-card img')].every(i => i.complete && i.naturalWidth > 0) && document.querySelectorAll('.series-card').length === 2")
                shot(A, "04_biblioteca")
                return "3 PDF subidos a la vez con portada automática; el archivo que no es PDF se rechaza antes de subir"
            R.check("Subida múltiple con portadas automáticas (y rechazo de archivos que no son PDF)", t_multi_upload)

            def t_duplicates():
                summary = upload([renamed_dup, pdf("Demo Ronin Vol 02.pdf")], False)
                text = A.inner_text("dialog[open]")
                assert summary.startswith("0 de 2"), summary
                assert text.count("Duplicado") == 2, text
                assert A.locator("[data-action=import]").is_disabled()
                shot(A, "05_duplicados")
                close_dialog()
                return "un PDF renombrado y uno repetido se detectan por SHA-256 (el servidor también lo rechaza: pruebas del backend)"
            R.check("Detección de duplicados mediante SHA-256 (aunque cambie el nombre)", t_duplicates)


            # ------------------------------------------------------------------ organización y búsqueda
            def t_organize():
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                assert A.locator(".volume-card").count() == 2
                assert A.locator(".volume-card h3").all_inner_texts() == ["Tomo 1", "Tomo 2"]
                shot(A, "06_manga")
                A.goto(base + "#/")
                vid = A.evaluate("() => window.__mangavault.volumes.find(v => v.series.startsWith('Estrellas')).id")
                A.locator(f".series-card", has_text="Estrellas").locator(".card-hit").click()
                A.locator(f'.volume-card[data-id="{vid}"] [data-action=more]').click()
                assert A.locator(f'.volume-card[data-id="{vid}"] .more-menu').is_visible()
                A.keyboard.press("Escape")
                assert A.locator(f'.volume-card[data-id="{vid}"] .more-menu').is_hidden(), "Escape cierra el menú"
                A.locator(f'.volume-card[data-id="{vid}"] [data-action=more]').click()
                A.locator(f'.volume-card[data-id="{vid}"] [data-action=edit]').click()
                A.fill("dialog[open] input[name=series]", "Estrellas del Café")
                A.fill("dialog[open] input[name=volume]", "4")
                shot(A, "07_editar")
                A.click("dialog[open] [data-action=save]")
                A.wait_for_function(f"() => window.__mangavault.volumes.find(v => v.id === '{vid}').volumeNumber === 4")
                A.wait_for_selector("#series-title:text('Estrellas del Café')")
                A.wait_for_function("() => !document.querySelector('dialog')")   # fin de la animación de cierre
                return "tomos agrupados por manga y ordenados; manga y número de tomo editables"
            R.check("Organización por manga y tomo", t_organize)

            def t_search():
                A.goto(base + "#/")
                t0 = time.time()
                A.fill("#search-input", "ronin 2")
                try:
                    A.wait_for_function("() => document.querySelector('#result-count')?.textContent === '1 tomo(s)'", timeout=5000)
                except Exception as e:
                    raise AssertionError(dump("search") + " " + A.evaluate("() => document.querySelector('#search-input').value + ' / ' + document.querySelector('#result-count')?.textContent")) from e
                ms = (time.time() - t0) * 1000
                A.fill("#search-input", "CAFE")
                A.wait_for_function("() => document.querySelector('#result-count')?.textContent === '1 tomo(s)'")
                shot(A, "08_busqueda")
                A.fill("#search-input", "xyz")
                A.wait_for_selector("text=No hay resultados")
                A.fill("#search-input", "")
                metrics["search_ms"] = round(ms)
                return f"resultados al escribir ({ms:.0f} ms incl. automatización), sin tildes ni mayúsculas; sin llamadas al servidor"
            R.check("Buscador instantáneo", t_search)

            def t_read_downloaded():
                A.goto(base + "#/")
                vols = {v["fileName"]: v for v in A.evaluate("() => window.__mangavault.volumes")}
                r1, r2, cafe = vols["Demo Ronin Vol 01.pdf"]["id"], vols["Demo Ronin Vol 02.pdf"]["id"], vols["estrellas_del_cafe_tomo_1.pdf"]["id"]
                assert all(v["readAt"] is None and v["downloadedAt"] is None for v in vols.values())
                assert "0 leído(s)" in A.inner_text("#library-count")
                # Marcar uno como leído con su botón
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                A.locator(f'.volume-card[data-id="{r1}"] [data-action=read]').click()
                A.wait_for_selector(f'.volume-card[data-id="{r1}"] .tag-read')
                assert A.get_attribute(f'.volume-card[data-id="{r1}"] [data-action=read]', "aria-pressed") == "true"
                # Filtro: No leídos oculta el leído; Leídos sólo muestra ése
                A.click("#filter-unread")
                assert A.locator(".volume-card").count() == 1 and A.locator(f'.volume-card[data-id="{r2}"]').count() == 1
                A.click("#filter-read")
                assert A.locator(".volume-card").count() == 1 and A.locator(f'.volume-card[data-id="{r1}"]').count() == 1
                A.click("#filter-all")
                # Descargar anota la fecha en la tarjeta
                with A.expect_download(timeout=60000) as dl:
                    A.locator(f'.volume-card[data-id="{r2}"] [data-action=download]').click()
                dl.value.path()
                A.wait_for_selector(f'.volume-card[data-id="{r2}"] .tag:has-text("Descargado")')
                shot(A, "08b_leidos_descargados")
                # Selección múltiple: marcar el resto como leídos desde la biblioteca
                A.goto(base + "#/")
                A.wait_for_selector("#series-grid")
                A.click("#select-toggle")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.locator(".series-card", has_text="Estrellas").locator(".card-hit").click()
                assert A.inner_text("#selection-count") == "3 seleccionado(s)"
                A.click("#mark-read-selected")
                A.wait_for_function("() => window.__mangavault.volumes.every(v => v.readAt)")
                A.wait_for_selector(".series-card .read-progress.done")
                assert A.locator(".series-card .read-progress.done").count() == 2
                A.click("#filter-unread")
                A.wait_for_selector("#filter-empty")
                shot(A, "08c_filtro_no_leidos")
                A.click("#filter-all")
                # Persisten en el servidor: tras recargar (nueva sesión) siguen ahí
                A.reload()
                login(A)
                wait_volumes(3)
                v2 = {v["id"]: v for v in A.evaluate("() => window.__mangavault.volumes")}
                assert all(v2[i]["readAt"] for i in (r1, r2, cafe)), v2
                assert v2[r2]["downloadedAt"] and not v2[r1]["downloadedAt"]
                # Desmarcar varios
                A.click("#select-toggle")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.click("#mark-unread-selected")
                A.wait_for_function(f"() => window.__mangavault.volumes.filter(v => !v.readAt).length === 2")
                assert "1/2 leídos" not in A.inner_text("#series-grid") and "0/2 leídos" in A.inner_text("#series-grid")
                return "marca de leído con un clic o en grupo; filtro Todos/No leídos/Leídos; «Descargado <fecha>» tras descargar; las marcas se guardan en el servidor"
            R.check("Tomos leídos y descargados (marcas, filtro y selección múltiple)", t_read_downloaded)

            def t_next_volume():
                A.goto(base + "#/")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                vols = {v["fileName"]: v["id"] for v in A.evaluate("() => window.__mangavault.volumes")}
                r1, r2 = vols["Demo Ronin Vol 01.pdf"], vols["Demo Ronin Vol 02.pdf"]
                assert A.inner_text("#next-volume").strip() == "Siguiente: Tomo 1", A.inner_text("#next-volume")
                A.locator(f'.volume-card[data-id="{r1}"] [data-action=read]').click()
                A.wait_for_selector("#next-volume:has-text('Siguiente: Tomo 2')")
                with A.expect_download(timeout=60000) as dl:
                    A.click("#next-volume")
                assert dl.value.suggested_filename == "Demo Ronin Vol 02.pdf", dl.value.suggested_filename
                A.wait_for_selector(f'.volume-card[data-id="{r2}"] .tag:has-text("Descargado")')
                shot(A, "08d_siguiente_tomo")
                A.locator(f'.volume-card[data-id="{r2}"] [data-action=read]').click()
                A.wait_for_selector("#all-read")
                assert A.locator("#next-volume").count() == 0
                # Se deja como estaba (sin leer) para el resto de pruebas
                A.locator(f'.volume-card[data-id="{r1}"] [data-action=read]').click()
                A.locator(f'.volume-card[data-id="{r2}"] [data-action=read]').click()
                A.wait_for_selector("#next-volume:has-text('Siguiente: Tomo 1')")
                return "«Siguiente: Tomo N» apunta al primer tomo sin leer y lo descarga; con todo leído muestra «Todo leído»"
            R.check("Botón «Siguiente tomo» (primer tomo sin leer)", t_next_volume)

            def t_visual():
                A.goto(base + "#/")
                A.wait_for_selector("#continue-row")
                cards = A.locator("#continue-row .continue-card")
                names = [cards.nth(i).inner_text() for i in range(cards.count())]
                assert any("DEMO RONIN" in n.upper() and "Tomo 1" in n for n in names), names
                shot(A, "04b_biblioteca_seguir_leyendo")
                with A.expect_download(timeout=60000) as dl:
                    A.locator("#continue-row .continue-card", has_text="Tomo 1").first.locator("[data-action=download]").click()
                assert dl.value.suggested_filename == "Demo Ronin Vol 01.pdf", dl.value.suggested_filename
                # Menos de 1 % usado: la pastilla lo muestra así
                assert A.inner_text("#meter-value").endswith("% usado"), A.inner_text("#meter-value")
                # Manga terminado → insignia «Leído» y desaparece de «Seguir leyendo»
                ids = [v["id"] for v in A.evaluate("() => window.__mangavault.volumes") if v["series"] == "Demo Ronin"]
                A.click("#select-toggle")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.click("#mark-read-selected")
                A.wait_for_selector(".series-card:has-text('Demo Ronin') .done-badge")
                A.wait_for_function("() => ![...document.querySelectorAll('#continue-row .continue-card')].some(c => /demo ronin/i.test(c.textContent))")
                shot(A, "04c_biblioteca_insignia_leido")
                # Cabecera del manga teñida con el color de su portada
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector(".series-hero.tinted", timeout=10000)
                tint = A.evaluate("() => getComputedStyle(document.querySelector('.series-hero')).getPropertyValue('--tint')")
                assert tint.strip() and tint.strip() != "139, 92, 246", tint
                shot(A, "06b_manga_color")
                A.click("#select-toggle")
                A.locator(".volume-card .vol-cover").nth(0).click()
                A.locator(".volume-card .vol-cover").nth(1).click()
                A.click("#mark-unread-selected")
                A.wait_for_function(f"() => window.__mangavault.volumes.filter(v => {ids!r}.includes(v.id)).every(v => !v.readAt)")
                return f"«Seguir leyendo» con el siguiente tomo y descarga; insignia «Leído» en mangas terminados; pastilla «{A.inner_text('#meter-value')}»; cabecera teñida rgb({tint.strip()})"
            R.check("Diseño: «Seguir leyendo», insignia «Leído», pastilla de espacio y color por manga", t_visual)

            def t_status_missing():
                A.goto(base + "#/")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                assert A.locator("#missing").count() == 0, "Demo Ronin tiene 1 y 2: no falta nada"
                A.click("#status-ongoing")
                A.wait_for_selector("#status-ongoing.on")
                A.goto(base + "#/")
                A.wait_for_selector(".series-card:has-text('Demo Ronin') .status-badge.s-ongoing")
                A.click("#status-filter-ongoing")
                assert A.locator(".series-card").count() == 1 and "Demo Ronin" in A.inner_text("#series-grid")
                A.click("#status-filter-complete")
                A.wait_for_selector("#filter-empty")
                A.click("#status-filter-all")
                # «Estrellas del Café» sólo tiene el tomo 4 (se editó antes) → faltan 1, 2 y 3
                assert "Faltan 3" in A.locator(".series-card", has_text="Estrellas").inner_text()
                A.locator(".series-card", has_text="Estrellas").locator(".card-hit").click()
                A.wait_for_selector("#missing")
                assert "Tomos 1, 2 y 3" in A.inner_text("#missing"), A.inner_text("#missing")
                A.click("#status-complete")
                A.wait_for_selector("#status-complete.on")
                shot(A, "06c_estado_faltan")
                A.click("#status-complete")   # otro clic lo quita
                A.wait_for_function("() => !document.querySelector('#status-complete.on')")
                # Persistencia: el estado de Demo Ronin está guardado en el servidor
                st = state()["states"]
                assert any(x.get("series", {}).get("demo ronin", {}).get("status") == "ongoing" for x in st.values()), st
                return "estado En curso/Completo con etiqueta y filtro (se guarda en el servidor; un 2.º clic lo quita); «Faltan: Tomos 1, 2 y 3»"
            def t_v45():
                A.goto(base + "#/")
                A.wait_for_selector("#series-grid")
                fonts = A.evaluate("""async () => { await document.fonts.ready;
                    return [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/"/g, '')); }""")
                assert "DM Sans" in fonts and "Montserrat" in fonts, fonts
                body_font = A.evaluate("() => getComputedStyle(document.body).fontFamily")
                h2_font = A.evaluate("() => getComputedStyle(document.querySelector('h2')).fontFamily")
                assert body_font.startswith('"DM Sans"') and h2_font.startswith("Montserrat"), (body_font, h2_font)
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector(".hero-backdrop img.loaded", timeout=10000)
                vols = {v["fileName"]: v["id"] for v in A.evaluate("() => window.__mangavault.volumes")}
                r1, r2 = vols["Demo Ronin Vol 01.pdf"], vols["Demo Ronin Vol 02.pdf"]
                A.locator(f'.volume-card[data-id="{r1}"] [data-action=read]').click()
                A.wait_for_selector(f'.volume-card[data-id="{r1}"] .tag-read')
                A.goto(base + "#/")
                ring = A.locator(".series-card", has_text="Demo Ronin").locator(".cover-progress b")
                ring.wait_for()
                assert ring.inner_text().strip() == "50%", ring.inner_text()
                shot(A, "04d_progreso_portada")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                # Registra la aparición del confeti (dura ~1,6 s y podía desaparecer antes de mirarlo).
                A.evaluate("() => { window.__sawConfetti = false; new MutationObserver(() => { if (document.querySelector('canvas.confetti')) window.__sawConfetti = true; }).observe(document.body, { childList: true }); }")
                A.locator(f'.volume-card[data-id="{r2}"] [data-action=read]').click()
                A.wait_for_function("() => window.__sawConfetti", timeout=8000)  # confeti de ESTA marca
                A.wait_for_selector(".toast-party:has-text('Terminaste')")
                A.wait_for_timeout(400)
                shot(A, "06d_celebracion")
                A.wait_for_function("() => !document.querySelector('canvas.confetti')", timeout=5000)
                for i in (r1, r2):
                    A.locator(f'.volume-card[data-id="{i}"] [data-action=read]').click()
                A.wait_for_function(f"() => window.__mangavault.volumes.filter(v => ['{r1}', '{r2}'].includes(v.id)).every(v => !v.readAt)")
                return f"fuentes propias cargadas (cuerpo DM Sans, títulos Montserrat); portada difuminada de fondo; progreso «50%» sobre la portada; al terminar el manga: confeti + «¡Terminaste…!»"
            R.check("Diseño v4.5: tipografía, portada de fondo, progreso sobre la portada y celebración", t_v45)

            R.check("Estado del manga y tomos que faltan", t_status_missing)

            def t_change_cover():
                A.goto(base + "#/")
                A.locator(".series-card", has_text="Demo Ronin").locator(".card-hit").click()
                A.wait_for_selector("#series-title")
                v = A.evaluate("() => window.__mangavault.volumes.find(v => v.fileName === 'Demo Ronin Vol 01.pdf')")
                before = [o["key"] for o in state()["objects"] if f"/{v['id']}/cover-" in o["key"]]
                http_before = state()["stats"]["s3GetBytes"]
                A.locator(f'.volume-card[data-id="{v["id"]}"] [data-action=more]').click()
                A.locator(f'.volume-card[data-id="{v["id"]}"] [data-action=cover]').click()
                try:
                    A.wait_for_function("() => /de 12/.test(document.querySelector('#picker-status')?.textContent ?? '')", timeout=60000)
                except Exception:
                    A.keyboard.press("Escape")
                    raise
                assert A.locator("#page-grid .page-thumb img").count() == 12
                assert A.locator("#more-pages").is_hidden() or A.locator(".page-thumb").count() == 12
                A.locator('.page-thumb[data-page="3"]').click()
                shot(A, "07b_cambiar_portada")
                A.click("#use-cover")
                A.wait_for_function("() => !document.querySelector('dialog')", timeout=30000)
                A.wait_for_function(f"() => window.__mangavault.volumes.find(v => v.id === '{v['id']}').coverUrl !== {v['coverUrl']!r}")
                after = [o["key"] for o in state()["objects"] if f"/{v['id']}/cover-" in o["key"]]
                assert len(after) == 1 and after != before, (before, after)
                assert not [o for o in state()["objects"] if "/cover-" in o["key"] and o["key"].startswith("staging/")]
                v2 = A.evaluate(f"() => window.__mangavault.volumes.find(v => v.id === '{v['id']}')")
                assert v2["downloadedAt"] == v["downloadedAt"], "elegir portada no cuenta como descarga"
                read_kb = (state()["stats"]["s3GetBytes"] - http_before) // 1024
                return f"miniaturas de las páginas del PDF guardado (leído por rangos: {read_kb} KB); se elige la página 3; portada nueva verificada en el servidor y la anterior borrada"
            R.check("Cambiar portada eligiendo otra página", t_change_cover)

            def t_plan_notice():
                A.goto(base + "#/")
                A.wait_for_selector("#series-grid")
                assert A.locator("#plan-notice").count() == 0, "en dic-2026 no debe haber aviso"
                assert "Creada por Andres Murillo" in A.inner_text(".app-footer"), A.inner_text(".app-footer")
                A.evaluate("""async () => { const m = await import('./js/ui/notices.js');
                    document.querySelector('.topbar').after(m.planBanner({ daysLeft: 3, urgent: true, endLabel: '2 de junio de 2027' })); }""")
                text = A.inner_text("#plan-notice")
                assert "2 de junio de 2027" in text and "faltan 3 días" in text, text
                shot(A, "08e_aviso_fin_plan")
                A.click("#plan-notice-close")
                assert A.locator("#plan-notice").count() == 0
                return "sin aviso fuera de mayo de 2027; el aviso muestra la fecha y los días restantes y se puede ocultar (fechas: pruebas unitarias)"
            R.check("Aviso del fin del plan gratuito", t_plan_notice)

            # ------------------------------------------------------------------ 50 / 100 / 200 MB
            def t_large_upload():
                q0 = quota()
                t0 = time.time()
                upload([large[50], large[100], large[200]], True, timeout=900000)
                dt = time.time() - t0
                wait_volumes(6)
                close_dialog()
                q1 = quota()
                sizes = {n: os.path.getsize(large[n]) for n in (50, 100, 200)}
                vols = {v["fileName"]: v for v in A.evaluate("() => window.__mangavault.volumes")}
                for n in (50, 100, 200):
                    v = vols[os.path.basename(large[n])]
                    assert v["size"] == sizes[n] and v["sha256"] == sha256_file(large[n]), n
                    assert v["coverUrl"], f"portada {n}"
                grow = q1["used"] - q0["used"]
                assert sum(sizes.values()) < grow < sum(sizes.values()) + 3 * 2 * MB, grow
                metrics["upload_350MB_s"] = round(dt, 1)
                st = state()
                lib_bytes = sum(o["size"] for o in st["objects"] if o["key"].startswith("library/") and "/pdf-" in o["key"])
                assert lib_bytes == sum(v["size"] for v in vols.values()), "S3 contiene exactamente lo confirmado"
                assert not [o for o in st["objects"] if o["key"].startswith("staging/")], "staging vacío"
                return f"50 + 100 + 200 MB ({sum(sizes.values()) / MB:.0f} MB) subidos en {dt:.1f} s con huella, portada y verificación del servidor"
            R.check("Subir PDF de 50, 100 y 200 MB", t_large_upload)

            def t_large_download():
                out = []
                for n in (50, 100, 200):
                    name = os.path.basename(large[n])
                    vid = A.evaluate(f"() => window.__mangavault.volumes.find(v => v.fileName === {json.dumps(name)}).id")
                    A.fill("#search-input", f"{n}MB")
                    card = A.locator(f'.volume-card[data-id="{vid}"]')
                    t0 = time.time()
                    with A.expect_download(timeout=300000) as dl:
                        card.locator("[data-action=download]").click()
                    d = dl.value
                    path = d.path()
                    dt = time.time() - t0
                    assert d.suggested_filename == name, d.suggested_filename
                    same = sha256_file(path) == sha256_file(large[n])
                    assert same and os.path.getsize(path) == os.path.getsize(large[n]), n
                    out.append(f"{n} MB idéntico en {dt:.1f} s")
                    metrics[f"download_{n}MB_s"] = round(dt, 1)
                    d.delete()
                A.fill("#search-input", "")
                return "; ".join(out) + " (SHA-256 del archivo descargado = original; nombre original)"
            R.check("Descargar PDF de 50, 100 y 200 MB idénticos al original (SHA-256)", t_large_download)

            # ------------------------------------------------------------------ autorización de descargas
            def t_unauth_download():
                token = tokens[-1]
                vid = A.evaluate("() => window.__mangavault.volumes.find(v => v.fileName.includes('50MB')).id")
                st_none, _ = http("GET", f"mock-api/v1/volumes/{vid}/download")
                st_bad, _ = http("GET", f"mock-api/v1/volumes/{vid}/download", token="x.y.z")
                st_ok, body = http("GET", f"mock-api/v1/volumes/{vid}/download", token=token)
                url = json.loads(body)["url"]
                bare = url.split("?")[0]
                st_bare, _ = http("GET", "", raw_url=bare)
                tampered = url.replace("X-Amz-Signature=", "X-Amz-Signature=0")
                st_tamper, _ = http("GET", "", raw_url=tampered)
                cfg(downloadTtl=2)
                _, body2 = http("GET", f"mock-api/v1/volumes/{vid}/download", token=token)
                cfg(downloadTtl=300)
                time.sleep(3.2)
                st_exp, _ = http("GET", "", raw_url=json.loads(body2)["url"])
                assert (st_none, st_bad, st_ok, st_bare, st_tamper, st_exp) == (401, 401, 200, 403, 403, 403), (st_none, st_bad, st_ok, st_bare, st_tamper, st_exp)
                # Otra cuenta autorizada no puede descargar archivos ajenos; una cuenta sin grupo no entra.
                ctx2 = browser.new_context()
                B = new_page(ctx2, "otra cuenta")
                tk2 = []
                B.on("request", lambda r: "/mock-api/" in r.url and r.headers.get("authorization") and tk2.append(r.headers["authorization"][7:]))
                B.goto(base); B.click("#login-btn"); B.fill("#username", "otra"); B.fill("#password", users["otra"]["password"]); B.fill("#totp", totp(users["otra"]["totpSecret"])); B.click("#signin")
                B.wait_for_selector("#empty-state")
                st_other, _ = http("GET", f"mock-api/v1/volumes/{vid}/download", token=tk2[-1])
                ctx2.close()
                ctx3 = browser.new_context()
                C = new_page(ctx3, "intruso")
                C.goto(base); C.click("#login-btn"); C.fill("#username", "intruso"); C.fill("#password", users["intruso"]["password"]); C.fill("#totp", totp(users["intruso"]["totpSecret"])); C.click("#signin")
                C.wait_for_selector("#access-denied")
                shot(C, "09_sin_acceso")
                ctx3.close()
                assert st_other == 404, st_other
                return "API sin token/con token falso → 401; URL S3 sin firma, alterada o caducada (2 s) → 403; otra cuenta → 404; cuenta sin grupo → «Sin acceso»"
            R.check("Rechazar descargas sin autenticación o sin autorización", t_unauth_download)

            # ------------------------------------------------------------------ cuota
            def t_quota():
                q = quota()
                size70 = os.path.getsize(large[70])
                upload([large[70]], False, timeout=300000)                    # el cliente calcula que cabe…
                assert A.inner_text("#upload-summary").startswith("1 de 1")
                cfg(limitBytes=q["used"] + 60 * MB)                           # …pero el límite real del servidor es menor
                A.click("[data-action=import]")
                A.wait_for_function("() => /subido/.test(document.querySelector('#upload-summary')?.textContent ?? '')", timeout=300000)
                txt = A.inner_text("dialog[open]")
                assert "Se superaría el límite" in txt, txt
                shot(A, "10_limite_servidor")
                close_dialog()
                A.evaluate("() => window.__mangavault.refresh()")
                A.wait_for_timeout(300)
                q2 = quota()
                assert q2["used"] == q["used"] and q2["reserved"] == 0, q2
                st = state()
                assert not any(os.path.basename(large[70]) in json.dumps(s) for s in st["states"].values())
                assert not [o for o in st["objects"] if o["key"].startswith("staging/")]
                # Preaviso en el cliente con la cuota actualizada
                upload([large[70]], False, timeout=300000)
                assert "No cabe en el espacio disponible" in A.inner_text("dialog[open]")
                assert A.locator("[data-action=import]").is_disabled()
                close_dialog()
                # Límite por defecto: 5 GB
                cfg(limitBytes=5 * 1024 ** 3)
                A.evaluate("() => window.__mangavault.refresh()")
                A.wait_for_function("() => window.__mangavault.quota.limit === 5 * 1024 ** 3")
                meter = A.inner_text("#storage-meter")
                assert "de 5 GB" in meter, meter
                cfg(limitBytes=q["used"] + 60 * MB)
                A.evaluate("() => window.__mangavault.refresh()")
                A.wait_for_timeout(300)
                metrics["quota_70MB"] = size70
                return f"el servidor rechaza 69 MB con 60 MB libres (413) sin guardar nada; el cliente avisa «no cabe»; indicador «… de 5 GB»"
            R.check("Límite de almacenamiento validado en el servidor (5 GB por defecto)", t_quota)

            # ------------------------------------------------------------------ borrado y recuperación de espacio
            def t_delete_recover():
                q0 = quota()
                vols = A.evaluate("() => window.__mangavault.volumes")
                big = [v for v in vols if "100MB" in v["fileName"] or "200MB" in v["fileName"]]
                A.fill("#search-input", "prueba grande")
                A.click("#select-toggle")
                for v in big:
                    A.locator(f'.volume-card[data-id="{v["id"]}"] .vol-cover').click()
                assert A.inner_text("#selection-count") == "2 seleccionado(s)"
                shot(A, "11_seleccion_multiple")
                A.click("#delete-selected")
                shot(A, "12_confirmar_borrado")
                A.click("dialog[open] [data-action=confirm]")
                A.wait_for_function("() => !document.querySelector('dialog')")
                wait_volumes(len(vols) - 2)
                A.fill("#search-input", "")
                q1 = quota()
                freed = q0["used"] - q1["used"]
                assert freed >= sum(v["size"] for v in big), freed
                st = state()
                left = [o for o in st["objects"] if any(f"/{v['id']}/" in o["key"] for v in big)]
                assert not left, left
                # El espacio liberado se puede usar: ahora el PDF de 69 MB sí cabe
                upload([large[70]], True, timeout=600000)
                wait_volumes(len(vols) - 1)
                close_dialog()
                # Eliminación individual
                one = A.evaluate("() => window.__mangavault.volumes.find(v => v.fileName.includes('70MB'))")
                A.fill("#search-input", "70MB")
                A.locator(f'.volume-card[data-id="{one["id"]}"] [data-action=more]').click()
                A.locator(f'.volume-card[data-id="{one["id"]}"] [data-action=delete]').click()
                A.click("dialog[open] [data-action=confirm]")
                A.wait_for_function("() => !document.querySelector('dialog')")
                wait_volumes(len(vols) - 2)
                A.fill("#search-input", "")
                q2 = quota()
                assert q2["used"] == q1["used"], (q1, q2)
                assert not [o for o in state()["objects"] if f"/{one['id']}/" in o["key"]]
                cfg(limitBytes=5 * 1024 ** 3)
                return f"borrado múltiple liberó {freed / MB:.1f} MB (PDF + portadas, 0 objetos restantes); el espacio se reutilizó; borrado individual devolvió la cuota exacta"
            R.check("Eliminación individual y múltiple con recuperación de espacio", t_delete_recover)

            def t_public():
                st = state()
                objs = [o["key"] for o in st["objects"]]
                codes = {}
                for k in objs:
                    code, _ = http("GET", "", raw_url=f"{base}mock-s3/mv-library/{urllib.request.quote(k)}")
                    codes[code] = codes.get(code, 0) + 1
                listing, _ = http("GET", "", raw_url=f"{base}mock-s3/mv-library/?list-type=2")
                assert codes == {403: len(objs)}, codes
                assert listing == 403
                kinds = sorted({k.split("/")[0] for k in objs})
                return f"{len(objs)} objetos ({', '.join(kinds)}) → todos 403 sin firma; listado del bucket → 403 (bloqueo público en la plantilla: ver validador)"
            R.check("No existen archivos públicamente accesibles", t_public)

            # ------------------------------------------------------------------ móvil y escritorio
            def check_layout(pg, label):
                # Medir con las animaciones de entrada ya terminadas (las infinitas, como el brillo de carga, no cuentan)
                pg.evaluate("() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))")
                over = pg.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                assert over <= 1, f"{label}: desbordamiento horizontal {over}px"
                small = pg.evaluate("""() => [...document.querySelectorAll('button:not([hidden]), a.btn, input')]
                    .filter(e => e.offsetParent && getComputedStyle(e).visibility !== 'hidden')
                    .map(e => [e.id || e.className || e.tagName, (e.textContent || e.value || '').trim().slice(0, 24), e.getBoundingClientRect()])
                    .filter(([, , r]) => r.width && (r.height < 30 || r.width < 30))
                    .map(([n, t, r]) => `${n} «${t}» ${Math.round(r.width)}×${Math.round(r.height)}`)""")
                assert not small, f"{label}: {len(small)} controles táctiles < 30 px: {small}"

            def t_desktop():
                A.goto(base + "#/")
                A.wait_for_selector(".series-card")
                check_layout(A, "escritorio")
                A.locator(".series-card").first.locator(".card-hit").click()
                A.wait_for_selector("#volume-grid")
                check_layout(A, "escritorio/manga")
                A.click("#account-btn")
                shot(A, "13_cuenta")
                close_dialog()
                A.goto(base + "#/")
                return "1366×860: sin desbordamientos; controles ≥ 30 px"
            R.check("Interfaz en escritorio", t_desktop)

            def t_mobile():
                out = []
                for label, vp in (("movil", {"width": 390, "height": 844}), ("tablet", {"width": 820, "height": 1180})):
                    mctx = browser.new_context(viewport=vp, device_scale_factor=2, is_mobile=True, has_touch=True, accept_downloads=True,
                                               user_agent="Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36")
                    M = new_page(mctx, label)
                    M.goto(base); M.click("#login-btn"); M.fill("#username", "owner"); M.fill("#password", users["owner"]["password"]); M.fill("#totp", totp(users["owner"]["totpSecret"])); M.click("#signin")
                    M.wait_for_selector(".series-card")
                    M.wait_for_function("() => [...document.querySelectorAll('.series-card img')].every(i => i.complete)")
                    check_layout(M, label)
                    assert M.locator("#search-input").is_visible() and M.locator("#upload-btn").is_visible() and M.locator("#storage-meter").is_visible()
                    M.screenshot(path=os.path.join(SHOTS, f"lite_{label}_biblioteca.png"))
                    M.locator(".series-card").first.locator(".card-hit").tap()
                    M.wait_for_selector("#volume-grid")
                    check_layout(M, f"{label}/manga")
                    M.screenshot(path=os.path.join(SHOTS, f"lite_{label}_manga.png"))
                    M.fill("#search-input", "ronin")
                    M.wait_for_selector("#result-count")
                    check_layout(M, f"{label}/búsqueda")
                    with M.expect_download(timeout=60000) as dl:
                        M.locator(".volume-card [data-action=download]").first.tap()
                    good = sha256_file(dl.value.path()) == sha256_file(pdf("Demo Ronin Vol 01.pdf")) or sha256_file(dl.value.path()) == sha256_file(pdf("Demo Ronin Vol 02.pdf"))
                    assert good, "descarga en móvil"
                    M.fill("#search-input", "")
                    M.set_input_files("#file-input", [pdf("Demo Ronin Vol 01.pdf")])
                    M.wait_for_selector("text=Duplicado")
                    check_layout(M, f"{label}/subida")
                    M.screenshot(path=os.path.join(SHOTS, f"lite_{label}_subida.png"))
                    mctx.close()
                    out.append(f"{label} {vp['width']}×{vp['height']}")
                return ", ".join(out) + ": sin desbordamiento, controles táctiles ≥ 30 px, búsqueda, descarga y subida funcionan"
            R.check("Interfaz en móvil y tableta (táctil)", t_mobile)

            # ------------------------------------------------------------------ cierre de sesión
            def t_logout():
                A2 = new_page(ctx, "segunda pestaña")
                A2.goto(base)
                A2.wait_for_selector(".series-card", timeout=15000)       # adopta la sesión de la otra pestaña
                old = tokens[-1]
                assert http("GET", "mock-api/v1/library", token=old)[0] == 200
                ev0 = len(state()["cognitoEvents"])
                A.click("#account-btn")
                A.click("#logout-btn")
                A.wait_for_selector("#login-gate", timeout=15000)
                A2.wait_for_selector("#login-gate", timeout=15000)
                st_old, _ = http("GET", "mock-api/v1/library", token=old)
                events = [e[0] for e in state()["cognitoEvents"][ev0:]]
                left = A.evaluate("async () => [localStorage.length, sessionStorage.length, (await indexedDB.databases()).length, document.cookie.length]")
                shot(A, "14_sesion_cerrada")
                A2.close()
                assert st_old == 401, st_old
                assert "revoke" in events and "logout" in events, events
                assert left == [0, 0, 0, 0], left
                return f"vuelve a la pantalla de acceso en ambas pestañas; token anterior → {st_old}; refresh token revocado en Cognito; navegador sin datos (LS/SS/IndexedDB/cookies = {left})"
            R.check("Cierre de sesión seguro", t_logout)

            def t_idle():
                ctx3 = browser.new_context(viewport={"width": 1280, "height": 800})
                I = new_page(ctx3, "inactividad")
                I.clock.install()
                seen = []
                I.on("request", lambda r: "/mock-api/" in r.url and r.headers.get("authorization") and seen.append(r.headers["authorization"][7:]))
                login(I)
                I.wait_for_selector("#series-grid", timeout=20000)
                I.clock.fast_forward("13:50")
                assert I.locator("#idle-warning").is_hidden(), "antes de 14 min no hay aviso"
                I.clock.fast_forward("00:20")
                I.wait_for_selector("#idle-warning:visible")
                assert "se cerrará" in I.inner_text("#idle-warning")
                I.screenshot(path=os.path.join(SHOTS, "lite_13_aviso_inactividad.png"))
                I.click("#stay-signed-in")
                I.wait_for_selector("#idle-warning", state="hidden")
                I.clock.fast_forward("14:30")
                assert I.locator("#series-grid").count() == 1, "«Seguir conectado» reinicia la cuenta atrás"
                token = seen[-1]
                I.clock.fast_forward("01:00")
                I.wait_for_selector("#login-gate", timeout=20000)
                st, _ = http("GET", "mock-api/v1/library", token=token)
                assert st == 401, st
                ctx3.close()
                return "aviso a los 14 min con «Seguir conectado»; a los 15 min sin uso se cierra la sesión (pantalla de acceso; token anterior → 401)"
            R.check("Cierre de sesión automático por inactividad (15 min)", t_idle)

            def t_errors():
                expected = ("status of 401", "status of 403", "status of 404", "status of 409", "status of 413", "favicon")
                bad = [e for e in errors if not any(x in e for x in expected)]
                assert not bad, bad
                return f"{len(errors)} avisos esperados (401/403/404/409/413 provocados por las pruebas)"
            R.check("Sin errores de JavaScript inesperados", t_errors)

            browser.close()
    finally:
        srv.terminate()
        shutil.rmtree(tmp, ignore_errors=True)

    here = os.path.dirname(__file__)
    json.dump(metrics, open(os.path.join(here, "last_lite_metrics.json"), "w"), indent=2)
    ok = R.write(os.path.join(here, "last_lite_results.txt"), "E2E MangaVault Lite (nube simulada)")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
