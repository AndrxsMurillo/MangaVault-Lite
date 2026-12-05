"""
v4.7.1 — Fallos por servicio (R7). Chrome real contra la nube SIMULADA; nada de AWS.

Para cada servicio se simula en el navegador un RECHAZO (bloqueo/corte inmediato) o un CUELGUE
(la petición nunca responde). Se exige:
  1) que la espera termine (tiempos máximos),
  2) que el mensaje diga QUÉ servicio falla,
  3) que haya un botón «Reintentar» cuando tiene sentido, y que funcione al volver la conexión,
  4) que la persona nunca pierda la página de MangaVault (descargas).

Uso: python3 tests/e2e/run_failures.py  → tests/e2e/last_failures_results.txt
"""
import json
import os
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(__file__))
from common import Results, free_port, pdf, start_mock, SHOTS  # noqa: E402


def main():
    os.makedirs(SHOTS, exist_ok=True)
    port = free_port()
    srv = start_mock(port)
    base = f"http://127.0.0.1:{port}/"
    users = json.loads(urllib.request.urlopen(base + "__mock/state").read())["users"]
    PW = users["owner"]["password"]
    cfg = lambda **kw: urllib.request.urlopen(urllib.request.Request(base + "__mock/config", data=json.dumps(kw).encode(), method="POST")).read()
    R = Results()
    T_API, T_PROBE, T_STALL, T_IDP = 20, 10, 30, 15  # tiempos máximos de la app (s)

    # Recoge todos los avisos (aunque desaparezcan) y su botón
    WATCH = """window.__toasts = []; new MutationObserver(() => document.querySelectorAll('.toast').forEach(t => {
      const x = t.querySelector('.toast-text')?.textContent.trim(); if (x && !window.__toasts.includes(x)) window.__toasts.push(x); }))
      .observe(document, { childList: true, subtree: true });"""

    try:
        with sync_playwright() as p:
            b = p.chromium.launch()

            def page(w=1366, h=860):
                ctx = b.new_context(viewport={"width": w, "height": h}, accept_downloads=True)
                ctx.add_init_script(WATCH)
                return ctx, ctx.new_page()

            def login(pg, wait=True):
                pg.goto(base); pg.wait_for_selector("#login-form")
                pg.fill("#login-user", "owner"); pg.fill("#login-pass", PW); pg.click("#login-submit")
                if wait:
                    pg.wait_for_selector("#series-grid, #empty-state", timeout=20000)

            def toasts(pg):
                return pg.evaluate("() => window.__toasts || []")

            def hold(store):
                return lambda r: store.append(r)

            # Biblioteca con un tomo para las pruebas de descarga/portada
            ctx, pg = page(); login(pg)
            pg.set_input_files("#file-input", [pdf("Demo Ronin Vol 01.pdf")])
            pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
            pg.click("dialog[open] [data-action=import]")
            pg.wait_for_function("() => window.__mangavault?.volumes?.length >= 1", timeout=60000)
            ctx.close()

            # ------------------------------------------------------------ Cognito (formulario)
            for mode in ("abort", "hang"):
                def t(mode=mode):
                    ctx, pg = page(); held = []
                    pg.goto(base); pg.wait_for_selector("#login-form")
                    pg.route("**/mock-cognito-idp*", (lambda r: r.abort("connectionrefused")) if mode == "abort" else hold(held))
                    t0 = time.time()
                    pg.fill("#login-user", "owner"); pg.fill("#login-pass", PW); pg.click("#login-submit")
                    pg.wait_for_function("() => !document.querySelector('#login-submit').disabled", timeout=(T_IDP + 5) * 1000)
                    secs = time.time() - t0
                    msg = pg.inner_text("#login-error")
                    assert "inicio de sesión" in msg, msg
                    assert secs <= T_IDP + 2, secs
                    pg.unroute("**/mock-cognito-idp*")
                    pg.fill("#login-pass", PW); pg.click("#login-submit")
                    pg.wait_for_selector("#series-grid", timeout=20000)
                    ctx.close()
                    return f"{secs:.1f} s → «{msg}»; al volver la conexión, «Entrar» funciona"
                R.check(f"Cognito (formulario) · {'rechazo' if mode == 'abort' else 'cuelgue'}", t)

            # ------------------------------------------------------------ Lambda (API)
            for mode in ("abort", "hang"):
                def t(mode=mode):
                    ctx, pg = page(); held = []
                    pg.route("**/mock-api/**", (lambda r: r.abort("connectionrefused")) if mode == "abort" else hold(held))
                    login(pg, wait=False)
                    pg.wait_for_selector("#login-form", state="detached", timeout=20000)
                    t0 = time.time()
                    pg.wait_for_selector("#library-error", timeout=(T_API + 8) * 1000)
                    secs = time.time() - t0
                    svc = pg.inner_text("#library-error-service")
                    body = pg.inner_text("#library-error")
                    assert "Servidor de la biblioteca (API)" in svc, svc
                    assert pg.locator("#library-loading").count() == 0, "no debe quedar el esqueleto"
                    assert "siguen guardados" in body
                    if mode == "hang":
                        assert "no respondió" in body and secs <= T_API + 4, (secs, body)
                    pg.screenshot(path=os.path.join(SHOTS, f"v471_api_{mode}.png"))
                    # Reintentar con la conexión de vuelta
                    pg.unroute("**/mock-api/**")
                    for r in held:
                        try: r.abort()
                        except Exception: pass
                    pg.click("#retry-library")
                    pg.wait_for_selector("#series-grid", timeout=20000)
                    ctx.close()
                    return f"{secs:.1f} s → panel «{svc}» con el mensaje y «Reintentar»; al reintentar, la biblioteca carga"
                R.check(f"Lambda (API de la biblioteca) · {'rechazo' if mode == 'abort' else 'cuelgue'}", t)

            # ------------------------------------------------------------ Lambda: error 5xx
            def t_5xx():
                ctx, pg = page()
                pg.route("**/mock-api/v1/library", lambda r: r.fulfill(status=503, body='{"error":"Unavailable"}', headers={"content-type": "application/json"}))
                login(pg, wait=False)
                pg.wait_for_selector("#library-error", timeout=20000)
                svc = pg.inner_text("#library-error-service"); body = pg.inner_text("#library-error")
                assert "devolvió un error" in svc and "503" in body, (svc, body)
                ctx.close()
                return f"«{svc}» · 503 indicado en el mensaje"
            R.check("Lambda (API) · error 503", t_5xx)

            # ------------------------------------------------------------ S3: descarga
            for mode in ("abort", "hang"):
                def t(mode=mode):
                    ctx, pg = page(); held = []
                    login(pg)
                    pg.locator(".series-card .card-hit").first.click(); pg.wait_for_selector(".volume-card")
                    pg.route("**/mock-s3/**", (lambda r: r.abort("connectionrefused")) if mode == "abort" else hold(held))
                    t0 = time.time()
                    pg.locator(".volume-card [data-action=download]").first.click()
                    pg.wait_for_selector("#retry-download", timeout=(T_PROBE + 8) * 1000)
                    secs = time.time() - t0
                    assert pg.url.startswith(base), f"salió de MangaVault: {pg.url}"
                    msg = [x for x in toasts(pg) if "descargar" in x][-1]
                    assert "almacenamiento de archivos (S3)" in msg, msg
                    pg.screenshot(path=os.path.join(SHOTS, f"v471_s3_descarga_{mode}.png"))
                    pg.unroute("**/mock-s3/**")
                    for r in held:
                        try: r.abort()
                        except Exception: pass
                    with pg.expect_download(timeout=20000) as d:
                        pg.click("#retry-download")
                    name = d.value.suggested_filename
                    assert pg.url.startswith(base)
                    ctx.close()
                    return f"{secs:.1f} s → sigue en MangaVault; «{msg}» + «Reintentar»; al reintentar descarga «{name}»"
                R.check(f"S3 (descarga) · {'rechazo' if mode == 'abort' else 'cuelgue'}", t)

            # ------------------------------------------------------------ S3: subida
            for mode in ("abort", "hang"):
                def t(mode=mode):
                    ctx, pg = page(); held = []
                    login(pg)
                    pg.route("**/mock-s3/**", (lambda r: r.abort("connectionrefused") if r.request.method == "PUT" else r.continue_()) if mode == "abort"
                             else (lambda r: held.append(r) if r.request.method == "PUT" else r.continue_()))
                    pg.set_input_files("#file-input", [pdf("Demo Ronin Vol 02.pdf" if mode == "abort" else "estrellas_del_cafe_tomo_1.pdf")])
                    pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
                    t0 = time.time()
                    pg.click("dialog[open] [data-action=import]")
                    pg.wait_for_selector("#retry-uploads", timeout=(T_STALL + 15) * 1000)
                    secs = time.time() - t0
                    msg = pg.inner_text(".upload-row .row-state")
                    assert "almacenamiento de archivos (S3)" in msg, msg
                    if mode == "hang":
                        assert "dejó de responder" in msg, msg
                    pg.screenshot(path=os.path.join(SHOTS, f"v471_s3_subida_{mode}.png"))
                    pg.unroute("**/mock-s3/**")
                    for r in held:
                        try: r.abort()
                        except Exception: pass
                    pg.click("#retry-uploads")
                    pg.wait_for_function("() => document.querySelector('.upload-row')?.classList.contains('ok')", timeout=60000)
                    ctx.close()
                    return f"{secs:.1f} s → «{msg}»; «Reintentar 1» sube el archivo sin repetir lo ya subido"
                R.check(f"S3 (subida) · {'rechazo' if mode == 'abort' else 'cuelgue'}", t)

            # ------------------------------------------------------------ S3: portadas y selector
            def t_covers():
                ctx, pg = page()
                pg.route("**/mock-s3/**", lambda r: r.abort("connectionrefused"))
                login(pg)
                assert pg.locator("#library-error").count() == 0
                pg.locator(".series-card .card-hit").first.click(); pg.wait_for_selector(".volume-card")
                pg.locator(".volume-card [data-action=more]").first.click()
                pg.locator(".menu-item", has_text="portada").first.click()
                pg.wait_for_selector("#retry-picker", timeout=45000)
                st = pg.inner_text("#picker-status")
                assert "almacenamiento de archivos (S3)" in st or "S3" in st, st
                pg.unroute("**/mock-s3/**")
                pg.click("#retry-picker")
                pg.wait_for_selector(".page-thumb img", timeout=30000)
                ctx.close()
                return f"la biblioteca carga sin portadas; el selector dice «{st[:90]}…» y «Reintentar» lo abre al volver la conexión"
            R.check("S3 (portadas y selector de portada) · rechazo", t_covers)

            # ------------------------------------------------------------ Cognito al renovar la sesión
            def t_refresh_down():
                cfg(accessTtl=50)
                ctx, pg = page()
                login(pg)
                pg.route("**/mock-cognito-idp*", lambda r: r.abort("connectionrefused"))
                pg.locator(".series-card .card-hit").first.click(); pg.wait_for_selector(".volume-card")
                pg.locator(".volume-card [data-action=download]").first.click()
                pg.wait_for_function("() => (window.__toasts || []).some(x => x.includes('Cognito'))", timeout=25000)
                msg = [x for x in toasts(pg) if "Cognito" in x][-1]
                assert pg.locator("#login-form").count() == 0, "no debe cerrar la sesión por un corte de red"
                pg.unroute("**/mock-cognito-idp*")
                ctx.close()
                cfg(accessTtl=900)
                return f"«{msg}» — la sesión NO se cierra por un corte de red al renovar"
            R.check("Cognito (renovación de sesión) · rechazo", t_refresh_down)

            # ------------------------------------------------------------ Página alojada (respaldo)
            def t_hosted():
                ctx, pg = page()
                pg.goto(base); pg.wait_for_selector("#login-form")
                pg.route("**/mock-cognito/**", lambda r: r.abort("connectionrefused"))
                try:
                    pg.click("#login-btn"); pg.wait_for_timeout(1500)
                except Exception:
                    pass
                left = not pg.url.startswith(base)
                ctx.close()
                assert left
                return "esperado: el respaldo navega a la página de Amazon; si está bloqueada, Chromium muestra su error (documentado)"
            R.check("Cognito (página de Amazon, respaldo) · rechazo [comportamiento documentado]", t_hosted)

            # ------------------------------------------------------------ CloudFront: app-config.json
            def t_config():
                ctx, pg = page()
                pg.route("**/app-config.json", lambda r: r.abort("connectionrefused"))
                pg.goto(base)
                pg.wait_for_selector("#site-unreachable", timeout=15000)
                txt = pg.inner_text("#site-unreachable")
                assert "CloudFront" in txt and "no está configurada" not in txt, txt
                pg.unroute("**/app-config.json")
                pg.click("#retry-config")
                pg.wait_for_selector("#login-form", timeout=15000)
                ctx.close()
                return "«Sin conexión · No se pudo conectar con el sitio de MangaVault (CloudFront)» + «Reintentar» (ya no dice «no está configurada»)"
            R.check("CloudFront (app-config.json) · rechazo", t_config)

            def t_config_404():
                ctx, pg = page()
                pg.route("**/app-config.json", lambda r: r.fulfill(status=404, body="no"))
                pg.goto(base); pg.wait_for_timeout(1500)
                txt = pg.inner_text("#view")
                assert "no está configurada" in txt, txt
                ctx.close()
                return "un 404 real sigue indicando «esta copia no está configurada»"
            R.check("CloudFront (app-config.json) · 404", t_config_404)
            b.close()
    finally:
        srv.terminate()

    ok = R.write(os.path.join(os.path.dirname(__file__), "last_failures_results.txt"), "E2E v4.7.1 — fallos por servicio")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
