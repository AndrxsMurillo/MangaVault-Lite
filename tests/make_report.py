"""Genera RESULTADOS_PRUEBAS.md (raíz del proyecto) a partir de tests/results/."""
import json
import os
import re

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
R = os.path.join(ROOT, "tests", "results")


def tap(name):
    txt = open(os.path.join(R, name), encoding="utf-8").read()
    return re.findall(r"^(ok|not ok) \d+ - (.+)$", txt, re.M)


def lines(name):
    out = []
    for l in open(os.path.join(R, name), encoding="utf-8"):
        if l.startswith(("PASS |", "FAIL |", "SKIP |")):
            parts = [x.strip() for x in l.split("|")]
            out.append((parts[0], parts[1], parts[2] if len(parts) > 2 else ""))
    return out


unit, backend = tap("unit.tap"), tap("backend.tap")
infra, deps, e2e = lines("infra.txt"), lines("dependencias.txt"), lines("e2e_lite.txt")
failures = lines("e2e_failures.txt") if os.path.exists(os.path.join(R, "e2e_failures.txt")) else []
compat = lines("compat_runtime.txt") if os.path.exists(os.path.join(R, "compat_runtime.txt")) else []
auth = lines("e2e_auth.txt") if os.path.exists(os.path.join(R, "e2e_auth.txt")) else []
visual = lines("visual.txt") if os.path.exists(os.path.join(R, "visual.txt")) else []
metrics = json.load(open(os.path.join(R, "e2e_lite_metrics.json"), encoding="utf-8"))
env = open(os.path.join(R, "entorno.txt"), encoding="utf-8").read().strip().splitlines()

ok = lambda xs, good: sum(1 for x in xs if x[0] == good)
suites = [
    ("Unitarias del navegador (Node)", ok(unit, "ok"), len(unit)),
    ("Backend: autenticación, autorización, cuota, concurrencia, integridad, borrado (S3 y Cognito simulados)", ok(backend, "ok"), len(backend)),
    ("Plantilla AWS SAM (validación estática, sin desplegar)", ok(infra, "PASS"), len(infra)),
    ("Dependencias innecesarias", ok(deps, "PASS"), len(deps)),
    ("E2E en Chrome contra la nube simulada", ok(e2e, "PASS"), len(e2e)),
    ("E2E Fase 7.1: inicio de sesión integrado (SRP)", ok(auth, "PASS"), len(auth)),
    ("E2E v4.7.1: fallos por servicio y «Reintentar»", ok(failures, "PASS"), len(failures)),
    ("v4.7.1: compatibilidad en ejecución (PDF.js con/sin WebAssembly, navegador antiguo simulado)", ok(compat, "PASS"), len(compat)),
    ("Visuales y accesibilidad v4.6 (contraste, teclado, 6 anchos, movimiento, recursos locales)", ok(visual, "PASS"), len(visual)),
]
total_ok, total = sum(s[1] for s in suites), sum(s[2] for s in suites)

o = ["# Resultados de las pruebas — MangaVault Lite\n",
     f"Entorno: {' · '.join(env)}. Generado con `bash tests/run_all.sh`. **Ninguna prueba contacta con AWS.**\n",
     f"## Resumen: {total_ok}/{total} superadas\n", "| Batería | Resultado |", "|---|---|"]
o += [f"| {n} | {a}/{b} |" for n, a, b in suites]

o += ["\n## Pruebas obligatorias de la Fase 4\n", "| Requisito | Dónde se verifica | Resultado |", "|---|---|---|"]
req = [
    ("Subir y descargar PDF de 50, 100 y 200 MB", "E2E «Subir PDF de 50, 100 y 200 MB» y «Descargar PDF…»", ["Subir PDF de 50", "Descargar PDF de 50"]),
    ("PDF descargado idéntico al original (SHA-256)", "E2E «Descargar…»: SHA-256 del archivo guardado por Chrome = original; backend «subida y descarga…»", ["Descargar PDF de 50"]),
    ("Rechazar descargas sin autenticación", "E2E «Rechazar descargas…»; backend «descargas sin autenticación…»", ["Rechazar descargas"]),
    ("Límite de almacenamiento", "E2E «Límite de almacenamiento…»; backend «cuota: …» (4 pruebas, 40 subidas concurrentes)", ["Límite de almacenamiento"]),
    ("Recuperación de espacio tras eliminar", "E2E «Eliminación individual y múltiple…»; backend «borrado: …»", ["Eliminación individual"]),
    ("Cierre de sesión", "E2E «Cierre de sesión seguro»; backend «cierre de sesión…»", ["Cierre de sesión"]),
    ("Sin archivos públicamente accesibles", "E2E «No existen archivos públicamente accesibles»; validador (bloqueo público, OAC, TLS)", ["No existen archivos"]),
    ("Sin dependencias innecesarias", "tests/check_dependencies.py (28 comprobaciones)", None),
    ("Interfaz en escritorio y móvil", "E2E «Interfaz en escritorio» y «…móvil y tableta»; capturas en tests/e2e/screenshots/", ["Interfaz en escritorio", "Interfaz en móvil"]),
]
for name, where, keys in req:
    if keys is None:
        res = "PASS" if ok(deps, "PASS") == len(deps) else "FAIL"
    else:
        res = "PASS" if all(any(t == "PASS" and n.startswith(k) for t, n, _ in e2e) for k in keys) else "FAIL"
    o.append(f"| {name} | {where} | **{res}** |")

o += ["\n## Métricas (nube simulada en local)\n", "| Métrica | Valor |", "|---|---|",
      f"| Subida de 50 + 100 + 200 MB (huella SHA-256, portada, PUT y verificación) | {metrics.get('upload_350MB_s')} s |",
      f"| Descarga 50 MB / 100 MB / 200 MB | {metrics.get('download_50MB_s')} s / {metrics.get('download_100MB_s')} s / {metrics.get('download_200MB_s')} s |",
      f"| Búsqueda (incluye la automatización) | {metrics.get('search_ms')} ms |",
      "\nLos tiempos miden el navegador y el simulador en la misma máquina: no incluyen la red real hasta AWS.\n"]

o += ["## E2E (Chrome)\n", "| Resultado | Prueba | Detalle |", "|---|---|---|"]
o += [f"| {t} | {n} | {d} |" for t, n, d in e2e]
o += ["\n## Fallos por servicio (v4.7.1)\n", "| Resultado | Prueba | Detalle |", "|---|---|---|"]
o += [f"| {t} | {n} | {d} |" for t, n, d in failures]
o += ["\n## Compatibilidad (v4.7.1)\n", "| Resultado | Prueba | Detalle |", "|---|---|---|"]
o += [f"| {t} | {n} | {d} |" for t, n, d in compat]
o += ["\n## Inicio de sesión integrado (v4.7)\n", "| Resultado | Prueba | Detalle |", "|---|---|---|"]
o += [f"| {t} | {n} | {d} |" for t, n, d in auth]
o += ["\n## Visuales y accesibilidad (v4.6)\n", "| Resultado | Prueba | Detalle |", "|---|---|---|"]
o += [f"| {t} | {n} | {d} |" for t, n, d in visual]
o += ["\n## Backend\n", "| Resultado | Prueba |", "|---|---|"]
o += [f"| {'PASS' if s == 'ok' else 'FAIL'} | {n} |" for s, n in backend]
o += ["\n## Unitarias del navegador\n", "| Resultado | Prueba |", "|---|---|"]
o += [f"| {'PASS' if s == 'ok' else 'FAIL'} | {n} |" for s, n in unit]
o += ["\n## Dependencias\n", "| Resultado | Comprobación |", "|---|---|"]
o += [f"| {t} | {n} |" for t, n, _ in deps]
o += ["\n## Plantilla AWS SAM\n", "| Resultado | Comprobación |", "|---|---|"]
o += [f"| {t} | {n} |" for t, n, _ in infra]
o += ["\n## Lo que no se pudo ejecutar\n", "| Prueba | Motivo | Mitigación |", "|---|---|---|",
      "| Despliegue real en AWS | No autorizado (restricción de la Fase 4) | Toda la lógica se probó con simuladores; el único código sin ejecutar es `backend/src/adapters/aws.mjs`. docs/DEPLOYMENT.md incluye pruebas de humo |",
      "| `sam validate --lint` | SAM CLI no instalado en el entorno de trabajo y sin red para instalarlo (pypi.org inaccesible) | 76 comprobaciones propias; el propietario lo ejecuta con `infra\\scripts\\validate.ps1` |",
      "| Microsoft Edge, Firefox, Safari y móviles reales | No disponibles en el entorno | Móvil y tableta emulados en Chrome (táctil, 390×844 y 820×1180); prueba manual recomendada |",
      "| Comparación con versiones anteriores de las 112+ pruebas | La Lite elimina lector, progreso, estadísticas, ZIP y modo local | La Fase 3 se conserva íntegra en `MangaVault_Fase3.zip` con sus 240 pruebas |"]
open(os.path.join(ROOT, "RESULTADOS_PRUEBAS.md"), "w", encoding="utf-8").write("\n".join(o) + "\n")
print(f"{total_ok}/{total}")
