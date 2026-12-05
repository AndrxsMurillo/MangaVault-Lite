"""
v4.7.1 — Compatibilidad en ejecución (Chrome real + nube simulada).

1) PDF.js CON WebAssembly: portadas de PDF con imágenes JPEG, PNG (Flate) y JPEG 2000.
2) PDF.js SIN WebAssembly (se elimina `WebAssembly` de la página y del worker de PDF.js y se bloquean los .wasm).
3) Navegador antiguo simulado: se eliminan Promise.withResolvers (Chromium 119) y
   Element.replaceChildren (Chromium 86) antes de cargar la app.

Uso: python3 tests/compat/run_compat.py → tests/compat/last_compat_results.txt
"""
import json
import os
import sys
import tempfile
import urllib.request

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "e2e"))
from common import Results, free_port, start_mock  # noqa: E402
from make_pdfs import make  # noqa: E402

OLD_BROWSER = "delete Promise.withResolvers; delete Element.prototype.replaceChildren; window.__oldSim = true;"
R = Results()
summary = {}


def scenario(name, launch_args=None, init=None, no_wasm=False):
    port = free_port(); srv = start_mock(port); base = f"http://127.0.0.1:{port}/"
    users = json.loads(urllib.request.urlopen(base + "__mock/state").read())["users"]
    files = make(tempfile.mkdtemp(prefix="mv-compat-"))
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(args=launch_args or [])
            ctx = b.new_context(viewport={"width": 1366, "height": 860}, accept_downloads=True)
            if init:
                ctx.add_init_script(init)
            if no_wasm:
                # Sin WebAssembly en la página y en el worker de PDF.js (Chromium 158 ignora --noexpose-wasm)
                ctx.add_init_script("delete globalThis.WebAssembly;")
                def strip_worker(route):
                    r = route.fetch()
                    route.fulfill(response=r, body="delete globalThis.WebAssembly;\n" + r.text(), headers={**r.headers, "content-type": "text/javascript"})
                ctx.route("**/pdf.worker.min.mjs", strip_worker)
                ctx.route("**/*.wasm", lambda r: r.abort("blockedbyclient"))
            pg = ctx.new_page()
            errors = []
            pg.on("pageerror", lambda e: errors.append(str(e)))
            pg.goto(base); pg.wait_for_selector("#login-form")
            info = pg.evaluate("() => ({ wasm: typeof WebAssembly, withResolvers: typeof Promise.withResolvers, replaceChildren: 'replaceChildren' in Element.prototype })")
            # El ojo de la contraseña usa replaceChildren (polyfill si falta)
            pg.click("#login-pass-toggle"); assert pg.get_attribute("#login-pass", "type") == "text"; pg.click("#login-pass-toggle")
            pg.fill("#login-user", "owner"); pg.fill("#login-pass", users["owner"]["password"]); pg.click("#login-submit")
            pg.wait_for_selector("#empty-state", timeout=20000)
            pg.set_input_files("#file-input", files)
            pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
            pg.click("dialog[open] [data-action=import]")
            pg.wait_for_function("() => window.__mangavault?.volumes?.length === 3", timeout=120000)
            rows = pg.evaluate("() => [...document.querySelectorAll('.upload-row')].map(r => [r.querySelector('.upload-file')?.textContent.trim(), r.querySelector('.row-state')?.textContent.trim()])")
            pg.keyboard.press("Escape")
            covers = {r[0].split(".pdf")[0] + ".pdf": ("con portada" if r[1] == "Subido ✓" else "sin portada") for r in rows}
            # ¿La portada muestra la imagen o es una página en blanco? (la imagen de prueba es morada)
            tones = pg.evaluate("""async () => { const out = {};
              for (const v of window.__mangavault.volumes) { if (!v.coverUrl) { out[v.fileName] = null; continue; }
                const img = new Image(); img.crossOrigin = 'anonymous'; img.src = v.coverUrl; await img.decode();
                const c = document.createElement('canvas'); c.width = 30; c.height = 45; const g = c.getContext('2d'); g.drawImage(img, 0, 0, 30, 45);
                const d = g.getImageData(0, 0, 30, 45).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i+1] + d[i+2]) / 3;
                out[v.fileName] = Math.round(s / (d.length / 4)); } return out; }""")
            for k, tone in tones.items():
                if covers.get(k) == "con portada" and tone is not None and tone > 235:
                    covers[k] = "portada EN BLANCO (la imagen no se decodificó)"
            # Selector de portada (usa PDF.js con el PDF guardado)
            pg.goto(base + "#/"); pg.wait_for_selector("#series-grid")
            pg.locator(".series-card", has_text="Compat JPEG").locator(".card-hit").click(); pg.wait_for_selector(".volume-card")
            pg.locator(".volume-card [data-action=more]").first.click()
            pg.locator(".menu-item", has_text="portada").first.click()
            pg.wait_for_function("() => document.querySelector('.page-thumb img') || document.querySelector('#picker-status.form-error')", timeout=40000)
            picker = "miniaturas OK" if pg.locator(".page-thumb img").count() else pg.inner_text("#picker-status")
            pg.keyboard.press("Escape")
            # Descarga (no depende de PDF.js)
            pg.locator(".volume-card [data-action=download]").first.click() if pg.locator(".volume-card [data-action=download]").count() else None
            b.close()
            summary[name] = {"entorno": info, "portadas": covers, "selector": picker, "errores_js": errors}
            return info, covers, picker, errors
    finally:
        srv.terminate()


def t_with_wasm():
    info, covers, picker, errors = scenario("con WebAssembly")
    assert info["wasm"] == "object"
    assert covers["Compat JPEG Vol 01.pdf"] == "con portada" and covers["Compat PNG Vol 01.pdf"] == "con portada", covers
    assert picker == "miniaturas OK", picker
    return f"JPEG: {covers['Compat JPEG Vol 01.pdf']} · PNG: {covers['Compat PNG Vol 01.pdf']} · JPEG 2000: {covers['Compat JPX Vol 01.pdf']} · selector: {picker}"


def t_without_wasm():
    info, covers, picker, errors = scenario("sin WebAssembly", no_wasm=True)
    assert info["wasm"] == "undefined", info
    assert covers["Compat JPEG Vol 01.pdf"] == "con portada" and covers["Compat PNG Vol 01.pdf"] == "con portada", covers
    assert len(covers) == 3, "los 3 PDF se suben igualmente"
    assert covers["Compat JPX Vol 01.pdf"] == "sin portada", "sin WebAssembly, JPEG 2000 → sin portada (no una portada blanca)"
    return f"WebAssembly ausente · JPEG: {covers['Compat JPEG Vol 01.pdf']} · PNG: {covers['Compat PNG Vol 01.pdf']} · JPEG 2000: {covers['Compat JPX Vol 01.pdf']} · selector: {picker} · los 3 PDF subidos"


def t_old_browser():
    info, covers, picker, errors = scenario("navegador antiguo simulado", init=OLD_BROWSER)
    assert info["withResolvers"] == "undefined" and info["replaceChildren"] is True, info  # polyfill instalado por la app
    assert set(covers.values()) == {"sin portada"}, covers
    assert "PDF.js necesita Chromium 119" in picker, picker
    assert not errors, errors
    return f"inicio de sesión, biblioteca y subida OK (replaceChildren con polyfill); 3 PDF subidos sin portada; selector: «{picker[:110]}…»; 0 errores JS"


R.check("PDF.js con WebAssembly (portadas JPEG / PNG / JPEG 2000)", t_with_wasm)
R.check("PDF.js sin WebAssembly", t_without_wasm)
R.check("Navegador antiguo simulado (sin Promise.withResolvers ni replaceChildren)", t_old_browser)
ok = R.write(os.path.join(HERE, "last_compat_results.txt"), "Compatibilidad en ejecución v4.7.1")
json.dump(summary, open(os.path.join(HERE, "last_compat.json"), "w"), ensure_ascii=False, indent=2)
sys.exit(0 if ok else 1)
