"""
Capturas visuales de MangaVault en 6 anchos (360, 390, 768, 1366, 1920, 2560) contra la nube simulada.

  python3 tests/visual/capture.py <raíz del proyecto> <carpeta de salida> [puerto]

Sirve para comparar versiones (p. ej. v4.5.0 frente a v4.6.0). Además devuelve, por pantalla y ancho:
desbordamiento horizontal y errores de consola. Sale con código 1 si hay alguno.
"""
import json, os, subprocess, sys, tempfile, time, socket, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "e2e"))
from common import totp  # noqa: E402
from demo_pdfs import make  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

WIDTHS = [360, 390, 768, 1366, 1920, 2560]
HEIGHT = {360: 760, 390: 844, 768: 1024, 1366: 860, 1920: 1080, 2560: 1440}


def main(root, out, port=8190):
    os.makedirs(out, exist_ok=True)
    proc = subprocess.Popen(["node", os.path.join(root, "tests", "mock-aws", "server.mjs"), str(port)], stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close(); break
        except OSError:
            time.sleep(0.1)
    base = f"http://127.0.0.1:{port}/"
    users = json.loads(urllib.request.urlopen(base + "__mock/state").read())["users"]
    report = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch()
            ctx = b.new_context(viewport={"width": 1366, "height": 860}, reduced_motion="reduce")
            pg = ctx.new_page()
            errors = []
            pg.on("pageerror", lambda e: errors.append(str(e)))
            pg.on("console", lambda m: m.type == "error" and errors.append(m.text))

            def settle():
                pg.wait_for_timeout(250)
                pg.evaluate("() => document.fonts.ready")
                pg.evaluate("() => Promise.all([...document.images].filter(i => !i.complete).map(i => new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 3000); })))")
                pg.wait_for_timeout(200)

            def shoot(name, full=False):
                for w in WIDTHS:
                    pg.set_viewport_size({"width": w, "height": HEIGHT[w]})
                    settle()
                    over = pg.evaluate("() => document.documentElement.scrollWidth - innerWidth")
                    pg.screenshot(path=os.path.join(out, f"{name}_{w}.png"), full_page=full)
                    report.append({"pantalla": name, "ancho": w, "desborde_px": over})

            # 1) Acceso (sin sesión)
            pg.goto(base); pg.wait_for_selector("#login-gate")
            shoot("acceso")
            # 2) Biblioteca vacía
            pg.set_viewport_size({"width": 1366, "height": 860})
            pg.click("#login-btn"); pg.fill("#username", "owner"); pg.fill("#password", users["owner"]["password"])
            pg.fill("#totp", totp(users["owner"]["totpSecret"])); pg.click("#signin")
            pg.wait_for_selector("#empty-state", timeout=20000)
            shoot("vacio")
            # 3) Biblioteca con datos de demostración
            files = make(tempfile.mkdtemp(prefix="mv-demo-"))
            pg.set_input_files("#file-input", files)
            pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
            pg.click("dialog[open] [data-action=import]")
            pg.wait_for_function(f"() => window.__mangavault?.volumes?.length === {len(files)}", timeout=120000)
            pg.keyboard.press("Escape"); pg.wait_for_function("() => !document.querySelector('dialog')")
            vols = pg.evaluate("() => window.__mangavault.volumes")
            byname = {v["fileName"]: v["id"] for v in vols}
            # Lecturas y estados para que se vean progreso, cinta y estados
            for title, read in [("Luna de Acero", 2), ("Kitsune Express", 2), ("Ronin del Norte", 1)]:
                pg.goto(base + "#/")
                pg.locator(".series-card", has_text=title).locator(".card-hit").first.click()
                pg.wait_for_selector("#series-title")
                for i in range(1, read + 1):
                    vid = byname[f"{title} Vol {i:02d}.pdf"]
                    pg.locator(f'.volume-card[data-id="{vid}"] [data-action=read]').click()
                    pg.wait_for_function(f"() => window.__mangavault.volumes.find(v => v.id === '{vid}').readAt")
                st = {"Luna de Acero": "status-ongoing", "Kitsune Express": "status-complete", "Ronin del Norte": "status-paused"}[title]
                pg.click(f"#{st}"); pg.wait_for_selector(f"#{st}[aria-pressed=true]")
            pg.wait_for_timeout(2500)   # termina el confeti
            pg.goto(base + "#/"); pg.wait_for_selector("#series-grid")
            shoot("biblioteca", full=True)
            # 4) Página de un manga
            pg.goto(base + "#/"); pg.locator(".series-card", has_text="Luna de Acero").locator(".card-hit").first.click()
            pg.wait_for_selector("#series-title")
            shoot("manga", full=True)
            # 5) Menú contextual y modal
            pg.set_viewport_size({"width": 1366, "height": 860}); settle()
            first = pg.locator(".volume-card").first
            first.locator("[data-action=more]").click()
            shoot("menu")
            pg.keyboard.press("Escape")
            first.locator("[data-action=more]").click(); first.locator("[data-action=edit]").click()
            pg.wait_for_selector("dialog[open]")
            shoot("modal")
            pg.keyboard.press("Escape"); pg.wait_for_function("() => !document.querySelector('dialog')")
            # 6) Búsqueda
            pg.goto(base + "#/"); pg.wait_for_selector("#series-grid")
            pg.fill("#search-input", "ronin"); pg.wait_for_selector("#result-count")
            shoot("busqueda")
            b.close()
    finally:
        proc.terminate()
    with open(os.path.join(out, "report.json"), "w") as f:
        json.dump({"medidas": report, "errores_consola": errors}, f, ensure_ascii=False, indent=1)
    bad = [r for r in report if r["desborde_px"] > 0]
    print(f"{len(report)} capturas · desbordes: {len(bad)} · errores de consola: {len(errors)}")
    for r in bad:
        print("  desborde", r)
    for e in errors:
        print("  error", e[:200])
    return 1 if bad or errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 8190))
