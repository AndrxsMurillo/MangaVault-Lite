"""
Pruebas E2E de la Fase 7.1 — inicio de sesión integrado (SRP) en Chrome real contra la nube
SIMULADA (tests/mock-aws: API de Cognito con un servidor SRP-6a real). No se contacta con AWS.

Uso:  python3 tests/e2e/run_auth.py [--chrome RUTA]
Resultados: tests/e2e/last_auth_results.txt y capturas en tests/e2e/screenshots/auth_*.png
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(__file__))
from common import ROOT, SHOTS, Results, free_port, find_chrome, pdf, start_mock, totp, start_server  # noqa: E402

BASELINE_V46 = os.environ.get("MV_BASELINE_V46", os.path.join(os.path.dirname(ROOT), "baseline_v46"))

# Se envuelve WebAssembly antes de que cargue la app para contar cualquier uso.
NO_WASM = """
(() => {
  window.__wasmCalls = 0;
  if (typeof WebAssembly === 'object') {
    for (const k of ['instantiate', 'compile', 'instantiateStreaming', 'compileStreaming', 'validate']) {
      const f = WebAssembly[k]; if (typeof f === 'function') WebAssembly[k] = function (...a) { window.__wasmCalls++; return f.apply(this, a); };
    }
    const M = WebAssembly.Module; WebAssembly.Module = function (...a) { window.__wasmCalls++; return new M(...a); };
  }
})();
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome")
    args = ap.parse_args()
    os.makedirs(SHOTS, exist_ok=True)
    port = free_port()
    srv = start_mock(port)
    base = f"http://127.0.0.1:{port}/"
    R = Results()
    errors = []

    def http(method, path, token=None, body=None, headers=None):
        hdr = {**({"authorization": f"Bearer {token}"} if token else {}), **({"content-type": "application/json"} if body is not None else {}), **(headers or {})}
        req = urllib.request.Request(base + path.lstrip("/"), method=method, data=json.dumps(body).encode() if body is not None else None, headers=hdr)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    state = lambda: json.loads(http("GET", "__mock/state")[1])
    cfg = lambda **kw: http("POST", "__mock/config", body=kw)
    users = state()["users"]
    PW = users["owner"]["password"]

    def idp(target, body):
        st, b = http("POST", "mock-cognito-idp/", body=body, headers={"content-type": "application/x-amz-json-1.1", "x-amz-target": f"AWSCognitoIdentityProviderService.{target}"})
        return st, json.loads(b or b"{}")

    try:
        with sync_playwright() as p:
            chrome = find_chrome(args.chrome)
            browser = p.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            version = browser.version

            def ctx_page(label, w=1366, h=860, clock=False):
                ctx = browser.new_context(viewport={"width": w, "height": h})
                ctx.add_init_script(NO_WASM)
                pg = ctx.new_page()
                if clock:
                    pg.clock.install()
                pg.on("console", lambda m: m.type == "error" and errors.append(f"{label}: {m.text[:200]}"))
                pg.on("pageerror", lambda e: errors.append(f"{label} pageerror: {e}"))
                # Registro de TODO lo que sale del navegador (para buscar la contraseña)
                pg._bodies = []
                pg._urls = []
                pg._console = []
                pg.on("request", lambda r: (pg._urls.append(r.url), pg._bodies.append(r.post_data or "")))
                pg.on("console", lambda m: pg._console.append(m.text))
                return ctx, pg

            def form_login(pg, user="owner", pw=PW, wait="#series-grid, #empty-state"):
                pg.goto(base)
                pg.wait_for_selector("#login-form")
                pg.fill("#login-user", user)
                pg.fill("#login-pass", pw)
                pg.click("#login-submit")
                if wait:
                    pg.wait_for_selector(wait, timeout=20000)

            def storage_dump(pg):
                return pg.evaluate("""async () => ({
                  ls: JSON.stringify(Object.entries(localStorage)), ss: JSON.stringify(Object.entries(sessionStorage)),
                  cookies: document.cookie, idb: (indexedDB.databases ? (await indexedDB.databases()).map(d => d.name) : []),
                  inputs: [...document.querySelectorAll('input')].map(i => i.value).join('|') })""")

            # ---------------------------------------------------------------- 1
            def t_form():
                ctx, pg = ctx_page("formulario")
                pg.goto(base)
                pg.wait_for_selector("#login-form")
                assert pg.locator("#login-gate").count() == 1
                assert pg.get_attribute("#login-user", "autocomplete") == "username"
                assert pg.get_attribute("#login-pass", "autocomplete") == "current-password"
                assert pg.get_attribute("#login-pass", "type") == "password"
                pg.click("#login-pass-toggle")
                assert pg.get_attribute("#login-pass", "type") == "text" and pg.get_attribute("#login-pass-toggle", "aria-pressed") == "true"
                assert pg.get_attribute("#login-pass-toggle", "aria-label") == "Ocultar contraseña"
                pg.click("#login-pass-toggle")
                assert pg.get_attribute("#login-pass", "type") == "password"
                assert pg.locator("#login-btn").inner_text() == "Entrar con la página de Amazon"
                assert "Andres Murillo" in pg.inner_text("#login-gate")
                # Orden de teclado
                pg.focus("#login-user")
                order = ["login-user"]
                for _ in range(4):
                    pg.keyboard.press("Tab"); order.append(pg.evaluate("() => document.activeElement.id"))
                assert order == ["login-user", "login-pass", "login-pass-toggle", "login-submit", "login-btn"], order
                pg.screenshot(path=os.path.join(SHOTS, "auth_01_formulario.png"))
                ctx.close()
                return f"campos con autocompletado correcto; ojo muestra/oculta (aria-pressed); respaldo «Entrar con la página de Amazon»; orden Tab: usuario → contraseña → mostrar → Entrar → respaldo"
            R.check("Formulario integrado en la pantalla de acceso", t_form)

            # ---------------------------------------------------------------- 2
            def t_wrong():
                ctx, pg = ctx_page("incorrecto")
                form_login(pg, "owner", "Clave-Equivocada-9", wait="#login-error:visible")
                msg1 = pg.inner_text("#login-error")
                assert "incorrectos" in msg1, msg1
                assert pg.input_value("#login-pass") == "", "la contraseña se vacía tras el error"
                assert pg.get_attribute("#login-pass", "aria-invalid") == "true"
                assert pg.evaluate("() => document.activeElement.id") == "login-pass"
                assert pg.input_value("#login-user") == "owner", "el usuario se conserva"
                pg.screenshot(path=os.path.join(SHOTS, "auth_02_error.png"))
                pg.fill("#login-user", "no-existe"); pg.fill("#login-pass", "Lo-Que-Sea-123456"); pg.click("#login-submit")
                pg.wait_for_function("() => !document.querySelector('#login-submit').disabled")
                msg2 = pg.inner_text("#login-error")
                assert msg2 == msg1, (msg1, msg2)
                # campos vacíos: validación local, sin llamar a Cognito
                n = len(state()["idpCalls"])
                pg.fill("#login-user", ""); pg.click("#login-submit")
                assert "Escribe tu usuario" in pg.inner_text("#login-error")
                assert len(state()["idpCalls"]) == n
                assert pg.url.startswith(base) and not any("/mock-cognito/" in u for u in pg._urls), "no hay redirección"
                ctx.close()
                cfg(resetLocks=True)
                return "contraseña errónea y usuario inexistente → el mismo mensaje (no revela si el usuario existe); contraseña vaciada y foco en ella; sin redirección"
            R.check("Inicio de sesión incorrecto", t_wrong)

            # ---------------------------------------------------------------- 3
            tokens_seen = {}

            def t_ok():
                ctx, pg = ctx_page("correcto")
                pg.on("response", lambda r: "/mock-cognito-idp" in r.url and r.request.headers.get("x-amz-target", "").endswith("RespondToAuthChallenge") and tokens_seen.update(r.json().get("AuthenticationResult", {})))
                t0 = time.time()
                form_login(pg)
                ms = int((time.time() - t0) * 1000)
                calls = state()["idpCalls"]
                ok_calls = [c for c in calls if c[2] == "ok"][-2:]
                assert ok_calls == [["InitiateAuth", "USER_SRP_AUTH", "ok"], ["RespondToAuthChallenge", "PASSWORD_VERIFIER", "ok"]], calls[-3:]
                assert not any(c[1] == "USER_PASSWORD_AUTH" for c in calls)
                assert not any("/mock-cognito/" in u for u in pg._urls), "sin redirecciones a la página alojada"
                assert all(PW not in b for b in pg._bodies), "la contraseña viajó en una petición"
                assert all(PW not in c for c in pg._console), "la contraseña apareció en la consola"
                s = storage_dump(pg)
                assert PW not in json.dumps(s) and "eyJ" not in json.dumps(s), s
                assert s["ls"] == "[]" and s["cookies"] == "" and s["idb"] == [], s
                assert pg.evaluate("() => window.__wasmCalls") == 0
                pg.screenshot(path=os.path.join(SHOTS, "auth_03_dentro.png"))
                ctx.close()
                return f"USER_SRP_AUTH → PASSWORD_VERIFIER → tokens en {ms} ms (incluye carga de la biblioteca); la contraseña no aparece en ninguna petición, consola ni almacenamiento; 0 usos de WebAssembly"
            R.check("Inicio de sesión correcto (SRP, sin redirección, sin enviar la contraseña)", t_ok)

            # ---------------------------------------------------------------- 4
            def t_storage():
                ctx, pg = ctx_page("almacenamiento")
                form_login(pg)
                s1 = storage_dump(pg)
                pg.reload(); pg.wait_for_selector("#login-form")  # tokens sólo en memoria
                s2 = storage_dump(pg)
                for s in (s1, s2):
                    assert s["ls"] == "[]" and s["cookies"] == "" and s["idb"] == [] and PW not in json.dumps(s), s
                    assert "eyJ" not in s["ss"] and "refresh" not in s["ss"].lower(), s["ss"]
                ctx.close()
                return "localStorage, cookies e IndexedDB vacíos; sessionStorage sin tokens ni contraseña; al recargar se vuelve al formulario (tokens sólo en memoria)"
            R.check("Sin credenciales en el almacenamiento del navegador", t_storage)

            # ---------------------------------------------------------------- 5
            def t_refresh():
                cfg(accessTtl=50)  # < 60 s: cada petición renueva
                ctx, pg = ctx_page("renovacion")
                before = state()["stats"].get("grant_refresh_token", 0)
                form_login(pg)  # con 50 s de vida, la primera llamada a la API ya renueva
                pg.wait_for_timeout(500)
                calls = state()["idpCalls"]
                refreshes = [c for c in calls if c[1] == "REFRESH_TOKEN_AUTH"]
                assert refreshes and refreshes[-1][2] == "ok", calls[-5:]
                assert state()["stats"].get("grant_refresh_token", 0) == before, "no usa el endpoint OAuth del flujo alojado"
                ctx.close()
                cfg(accessTtl=900)
                return f"token de acceso caducando → InitiateAuth REFRESH_TOKEN_AUTH ({len(refreshes)} renovaciones correctas), sin volver a pedir la contraseña"
            R.check("Renovación de tokens", t_refresh)

            # ---------------------------------------------------------------- 6
            def t_revoke():
                ctx, pg = ctx_page("revocacion")
                tokens_seen.clear()
                pg.on("response", lambda r: "/mock-cognito-idp" in r.url and r.request.headers.get("x-amz-target", "").endswith("RespondToAuthChallenge") and tokens_seen.update(r.json().get("AuthenticationResult", {})))
                form_login(pg)
                refresh, access = tokens_seen["RefreshToken"], tokens_seen["AccessToken"]
                st, _ = http("GET", "mock-api/v1/library", token=access)
                assert st == 200, st
                pg.click("#account-btn"); pg.click("#logout-btn")
                pg.wait_for_selector("#login-form", timeout=15000)
                calls = state()["idpCalls"]
                assert ["RevokeToken", "", "ok"] in calls, calls[-4:]
                assert ["logout"] not in state()["cognitoEvents"], "no visita la página de cierre de Amazon"
                st2, b2 = idp("InitiateAuth", {"ClientId": "mangavault-web-simulado", "AuthFlow": "REFRESH_TOKEN_AUTH", "AuthParameters": {"REFRESH_TOKEN": refresh}})
                assert st2 == 400 and b2["__type"] == "NotAuthorizedException", (st2, b2)
                st3, _ = http("GET", "mock-api/v1/library", token=access)
                assert st3 == 401, st3
                ctx.close()
                return "cerrar sesión → RevokeToken; el refresh token revocado ya no renueva (NotAuthorized); el token de acceso anterior → 401; sin pasar por la página de Amazon"
            R.check("Revocación de tokens al cerrar sesión", t_revoke)

            # ---------------------------------------------------------------- 7
            def t_lockout():
                cfg(resetLocks=True, lockScaleMs=1500)
                ctx, pg = ctx_page("bloqueo")
                pg.goto(base); pg.wait_for_selector("#login-form")
                for i in range(5):
                    pg.fill("#login-user", "otra"); pg.fill("#login-pass", f"Mal-{i}-xxxxxxxxxx"); pg.click("#login-submit")
                    pg.wait_for_function("() => !document.querySelector('#login-submit').disabled")
                pg.fill("#login-user", "otra"); pg.fill("#login-pass", users["otra"]["password"]); pg.click("#login-submit")
                pg.wait_for_function("() => !document.querySelector('#login-submit').disabled")
                msg = pg.inner_text("#login-error")
                assert "Demasiados intentos" in msg, msg
                pg.screenshot(path=os.path.join(SHOTS, "auth_04_bloqueo.png"))
                time.sleep(1.8)
                pg.fill("#login-user", "otra"); pg.fill("#login-pass", users["otra"]["password"]); pg.click("#login-submit")
                pg.wait_for_selector("#series-grid, #empty-state", timeout=20000)
                ctx.close()
                cfg(resetLocks=True, lockScaleMs=1000)
                return "5 fallos → bloqueo temporal (incluso con la contraseña correcta: «Demasiados intentos…»); pasado el bloqueo, entra"
            R.check("Bloqueo por intentos repetidos", t_lockout)

            # ---------------------------------------------------------------- 8
            def t_temporary():
                cfg(resetTemporal=True)
                ctx, pg = ctx_page("temporal")
                form_login(pg, "temporal", users["temporal"]["password"], wait="#new-pass")
                pg.screenshot(path=os.path.join(SHOTS, "auth_05_nueva_clave.png"))
                pg.fill("#new-pass", "corta1A"); pg.fill("#new-pass-2", "corta1A"); pg.click("#new-pass-submit")
                assert "no cumple" in pg.inner_text("#login-error")
                pg.fill("#new-pass", "Nueva-Clave-Segura-2026"); pg.fill("#new-pass-2", "Otra-Distinta-2026xx"); pg.click("#new-pass-submit")
                assert "no coinciden" in pg.inner_text("#login-error")
                pg.fill("#new-pass", "Nueva-Clave-Segura-2026"); pg.fill("#new-pass-2", "Nueva-Clave-Segura-2026"); pg.click("#new-pass-submit")
                pg.wait_for_selector("#series-grid, #empty-state", timeout=20000)
                assert ["new-password", "temporal"] in state()["cognitoEvents"]
                assert all("Nueva-Clave-Segura-2026" not in c for c in pg._console)
                ctx.close()
                # La contraseña nueva funciona con SRP y la temporal ya no
                ctx, pg = ctx_page("temporal-2")
                form_login(pg, "temporal", "Nueva-Clave-Segura-2026")
                ctx.close()
                cfg(resetTemporal=True)
                return "contraseña temporal → paso «elige tu nueva contraseña» (reglas, coincidencia) → dentro; la nueva sirve después"
            R.check("Contraseña temporal (NEW_PASSWORD_REQUIRED)", t_temporary)

            # ---------------------------------------------------------------- 9
            def t_network():
                ctx, pg = ctx_page("red")
                pg.goto(base); pg.wait_for_selector("#login-form")
                cfg(idpDown=True)
                pg.fill("#login-user", "owner"); pg.fill("#login-pass", PW); pg.click("#login-submit")
                pg.wait_for_function("() => !document.querySelector('#login-submit').disabled", timeout=20000)
                msg = pg.inner_text("#login-error")
                assert "No se pudo conectar" in msg, msg
                assert pg.get_attribute("#login-pass", "aria-invalid") is None, "un fallo de red no marca la contraseña como errónea"
                pg.screenshot(path=os.path.join(SHOTS, "auth_06_sin_conexion.png"))
                # Bloqueado por la red/CSP (petición abortada en el navegador)
                cfg(idpDown=False)
                pg.route("**/mock-cognito-idp*", lambda r: r.abort("blockedbyclient"))
                pg.fill("#login-pass", PW); pg.click("#login-submit")
                pg.wait_for_function("() => !document.querySelector('#login-submit').disabled", timeout=20000)
                assert "No se pudo conectar" in pg.inner_text("#login-error")
                pg.unroute("**/mock-cognito-idp*")
                pg.fill("#login-pass", PW); pg.click("#login-submit")
                pg.wait_for_selector("#series-grid, #empty-state", timeout=20000)
                ctx.close()
                return "servicio caído o petición bloqueada → «No se pudo conectar…» (sin culpar a la contraseña, sin rodeos); al volver la conexión, entra"
            R.check("Errores de conexión", t_network)

            # ---------------------------------------------------------------- 10
            def t_data():
                ctx, pg = ctx_page("datos")
                form_login(pg)
                pg.set_input_files("#file-input", [pdf("Demo Ronin Vol 01.pdf")])
                pg.wait_for_function("() => { const b = document.querySelector('dialog[open] [data-action=import]'); return b && !b.disabled; }", timeout=60000)
                pg.click("dialog[open] [data-action=import]")
                pg.wait_for_function("() => window.__mangavault?.volumes?.length >= 1", timeout=60000)
                pg.keyboard.press("Escape")
                keys_before = sorted(o["key"] for o in state()["objects"] if o["key"].startswith("library/"))
                sub = users["owner"]["sub"]
                assert keys_before and all(k.startswith(f"library/{sub}/") for k in keys_before), keys_before
                ids_a = pg.evaluate("() => window.__mangavault.volumes.map(v => v.id).sort()")
                pg.click("#account-btn"); pg.click("#logout-btn"); pg.wait_for_selector("#login-form")
                ctx.close()
                # El mismo usuario por la página de Amazon (respaldo) ve exactamente lo mismo
                ctx, pg = ctx_page("datos-alojado")
                pg.goto(base); pg.click("#login-btn")
                pg.fill("#username", "owner"); pg.fill("#password", PW); pg.fill("#totp", totp(users["owner"]["totpSecret"])); pg.click("#signin")
                pg.wait_for_selector("#series-grid", timeout=20000)
                ids_b = pg.evaluate("() => window.__mangavault.volumes.map(v => v.id).sort()")
                keys_after = sorted(o["key"] for o in state()["objects"] if o["key"].startswith("library/"))
                assert ids_a == ids_b and keys_before == keys_after, (ids_a, ids_b)
                ctx.close()
                return f"mismo usuario y mismo sub en ambos caminos: {len(ids_a)} tomo(s) y {len(keys_after)} objeto(s) en library/{sub[:8]}…/ idénticos con el formulario y con la página de Amazon"
            R.check("Conservación de los datos existentes (mismo sub)", t_data)

            # ---------------------------------------------------------------- 11
            def t_idle():
                ctx, pg = ctx_page("inactividad", clock=True)
                form_login(pg)
                pg.clock.fast_forward("14:10")
                pg.wait_for_selector("#idle-warning:visible")
                pg.clock.fast_forward("01:00")
                pg.wait_for_selector("#login-form", timeout=20000)
                assert ["RevokeToken", "", "ok"] in state()["idpCalls"][-3:], state()["idpCalls"][-3:]
                ctx.close()
                return "con el formulario: aviso a los 14 min y cierre a los 15 min sin uso (revoca el refresh token y vuelve al formulario)"
            R.check("Cierre automático por inactividad (15 min) con el formulario", t_idle)

            # ---------------------------------------------------------------- 12
            def t_hosted_fallback():
                ctx, pg = ctx_page("respaldo")
                pg.goto(base); pg.wait_for_selector("#login-form"); pg.click("#login-btn")
                pg.wait_for_selector("#totp")
                pg.fill("#username", "owner"); pg.fill("#password", PW); pg.fill("#totp", totp(users["owner"]["totpSecret"])); pg.click("#signin")
                pg.wait_for_selector("#series-grid", timeout=20000)
                ctx.close()
                # Modo «sólo página de Amazon» (reversión rápida sin redesplegar la plantilla)
                cfg(loginMode="hosted")
                ctx, pg = ctx_page("modo-alojado")
                pg.goto(base); pg.wait_for_selector("#login-btn")
                assert pg.locator("#login-form").count() == 0 and "btn-primary" in pg.get_attribute("#login-btn", "class")
                ctx.close()
                cfg(loginMode="integrated")
                return "el enlace «Entrar con la página de Amazon» funciona; con loginMode=hosted la app vuelve al botón de v4.6"
            R.check("Respaldo: página de Amazon y modo «hosted»", t_hosted_fallback)

            # ---------------------------------------------------------------- 13
            def t_mobile():
                ctx, pg = ctx_page("movil", 360, 760)
                pg.goto(base); pg.wait_for_selector("#login-form")
                over = pg.evaluate("() => document.documentElement.scrollWidth - innerWidth")
                small = pg.evaluate("""() => [...document.querySelectorAll('#login-form button, #login-form input')].filter(e => e.offsetParent)
                    .map(e => e.getBoundingClientRect()).filter(r => r.height < 30 || r.width < 30).length""")
                assert over == 0 and small == 0, (over, small)
                pg.locator("#login-form").scroll_into_view_if_needed()
                pg.screenshot(path=os.path.join(SHOTS, "auth_07_movil.png"))
                form_login(pg)
                ctx.close()
                return "360 px: sin desbordamiento, objetivos táctiles ≥ 30 px, inicio de sesión correcto"
            R.check("Formulario en móvil (360 px)", t_mobile)

            # ---------------------------------------------------------------- 14
            def t_compat():
                ctx, pg = ctx_page("compat")
                pg.goto(base); pg.wait_for_selector("#login-form")
                feats = pg.evaluate("""() => ({ bigint: typeof BigInt === 'function', subtle: !!(crypto.subtle && crypto.subtle.sign), hmac: true,
                  te: typeof TextEncoder === 'function', abort: typeof AbortController === 'function', has: CSS.supports('selector(:has(a))'),
                  replaceChildren: 'replaceChildren' in Element.prototype, dialog: typeof HTMLDialogElement === 'function', bc: typeof BroadcastChannel === 'function' })""")
                assert all(feats.values()), feats
                form_login(pg)
                assert pg.evaluate("() => window.__wasmCalls") == 0
                ctx.close()
                return f"Chromium {version}: BigInt, WebCrypto (HMAC/SHA-256), TextEncoder, AbortController, :has(), replaceChildren, <dialog>, BroadcastChannel; la autenticación no usa WebAssembly (0 llamadas)"
            R.check("Compatibilidad con Chromium y sin WebAssembly", t_compat)

            # ---------------------------------------------------------------- 15
            def t_revert():
                if not os.path.isdir(BASELINE_V46):
                    raise AssertionError(f"no se encuentra la copia de v4.6.0 en {BASELINE_V46}")
                # a) la app v4.6.0 acepta la configuración nueva (campos extra ignorados)
                cfg47 = json.loads(http("GET", "app-config.json")[1])
                out = subprocess.run(["node", "--input-type=module", "-e",
                    f"import {{ validateAppConfig }} from '{BASELINE_V46}/js/core/appConfig.js'; const c = validateAppConfig({json.dumps(cfg47)}); console.log(JSON.stringify(c));"],
                    capture_output=True, text=True, check=True).stdout
                v46 = json.loads(out)
                assert v46["cognito"]["clientId"] == cfg47["cognito"]["clientId"]
                # b) v4.6.0 completa (su propio simulador) arranca e inicia sesión con la página de Amazon
                port46 = free_port()
                srv46 = subprocess.Popen(["node", os.path.join(BASELINE_V46, "tests", "mock-aws", "server.mjs"), str(port46)], stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
                try:
                    import socket
                    for _ in range(80):
                        try:
                            socket.create_connection(("127.0.0.1", port46), timeout=0.2).close(); break
                        except OSError:
                            time.sleep(0.1)
                    b46 = f"http://127.0.0.1:{port46}/"
                    u46 = json.loads(urllib.request.urlopen(b46 + "__mock/state").read())["users"]["owner"]
                    ctx = browser.new_context(viewport={"width": 1366, "height": 860}); pg = ctx.new_page()
                    pg.goto(b46); pg.wait_for_selector("#login-btn")
                    ver = pg.inner_text("#app-version")
                    pg.click("#login-btn"); pg.fill("#username", "owner"); pg.fill("#password", u46["password"]); pg.fill("#totp", totp(u46["totpSecret"])); pg.click("#signin")
                    pg.wait_for_selector("#empty-state, #series-grid", timeout=20000)
                    ctx.close()
                finally:
                    srv46.terminate()
                # c) la plantilla de v4.6.0 deja el cliente como antes (sólo refresh)
                tpl46 = open(os.path.join(BASELINE_V46, "infra", "template.yaml"), encoding="utf-8").read()
                assert "ExplicitAuthFlows: [ALLOW_REFRESH_TOKEN_AUTH]" in tpl46
                assert "v4.6.0" in ver, ver
                return f"{ver}: arranca e inicia sesión con la página de Amazon; acepta el app-config de v4.7; su plantilla restaura el cliente (sólo refresh). Datos: mismo grupo de usuarios y buckets, sin migración"
            if os.path.isdir(BASELINE_V46):
                R.check("Reversión a v4.6.0", t_revert)
            else:
                R.skip("Reversión a v4.6.0", f"requires a v4.6.0 copy (set MV_BASELINE_V46); not found at {BASELINE_V46}")

            def t_errors():
                expected = ("status of 400", "status of 401", "status of 403", "status of 404", "favicon", "ERR_FAILED", "ERR_BLOCKED_BY_CLIENT", "ERR_EMPTY_RESPONSE", "ERR_CONNECTION")
                bad = [e for e in errors if not any(x in e for x in expected)]
                assert not bad, bad
                return f"{len(errors)} avisos esperados (400/401 de credenciales erróneas y cortes de red provocados por las pruebas)"
            R.check("Sin errores de JavaScript inesperados", t_errors)
            browser.close()
    finally:
        srv.terminate()

    here = os.path.dirname(__file__)
    ok = R.write(os.path.join(here, "last_auth_results.txt"), "E2E Fase 7.1 — inicio de sesión integrado (nube simulada)")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
