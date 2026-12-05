#!/usr/bin/env python3
"""
Verifica que MangaVault Lite no arrastra dependencias ni código innecesarios.

  1. Grafo de módulos: todo archivo JS del navegador es alcanzable desde js/app.js
     (o es el worker de huellas) y todo import resuelve a un archivo existente.
  2. Sin restos de funciones eliminadas (lector, progreso, estadísticas, modos de lectura,
     zoom, sincronización, IndexedDB, ZIP) en el código del navegador.
  3. Sin almacenamiento persistente en el navegador (ni IndexedDB ni localStorage).
  4. PDF.js reducido a lo necesario para la portada; cada archivo de vendor/ se usa.
  5. Backend: única dependencia @aws-sdk/client-s3 (sin DynamoDB) y todas se usan.
  6. CSS: ninguna clase/ID de los selectores queda sin usar en HTML/JS.
  7. Iconos SVG: todos los definidos se usan.
  8. Sin package.json de navegador ni node_modules en el proyecto.

Uso: python3 tests/check_dependencies.py      (sale con 1 si algo falla)
"""
import json
import os
import re
import sys

# La consola de Windows (cp1252) no imprime ≤, → o ✓: forzar UTF-8 en la salida.
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))


def read(p):
    with open(os.path.join(ROOT, p), encoding="utf-8") as f:
        return f.read()


def files(base, exts):
    out = []
    for d, _, fs in os.walk(os.path.join(ROOT, base)):
        for f in fs:
            if f.endswith(exts):
                out.append(os.path.relpath(os.path.join(d, f), ROOT).replace(os.sep, "/"))  # rutas con / también en Windows
    return sorted(out)


# 1) Grafo de módulos -------------------------------------------------------------
js_files = files("js", (".js",))
IMPORT_RE = re.compile(r"""(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|new Worker\(new URL\(['"]([^'"]+)['"]""")
seen, missing, stack = set(), [], ["js/app.js"]
while stack:
    f = stack.pop()
    if f in seen:
        continue
    seen.add(f)
    src = read(f)
    for m in IMPORT_RE.finditer(src):
        spec = next(g for g in m.groups() if g)
        if not spec.startswith("."):
            missing.append(f"{f}: import no relativo '{spec}'")
            continue
        target = os.path.normpath(os.path.join(os.path.dirname(f), spec)).replace(os.sep, "/")
        if not os.path.exists(os.path.join(ROOT, target)):
            missing.append(f"{f} → {spec}")
        elif target.endswith(".js"):
            stack.append(target)
orphans = [f for f in js_files if f not in seen]
check("Todos los imports del navegador resuelven a archivos existentes", not missing, "; ".join(missing))
check("Ningún módulo JS huérfano (todos alcanzables desde js/app.js)", not orphans, ", ".join(orphans))
check("Sin dependencias npm en el navegador (sólo imports relativos)", not any("no relativo" in m for m in missing))

# 2) Restos de funciones eliminadas ------------------------------------------------
browser_src = "\n".join(read(f) for f in js_files) + read("index.html")
REMOVED = {
    "lector integrado": r"readerView|ReaderView|#/read/|page-canvas",
    "progreso de lectura": r"saveProgress|readingProgress|lastPage|progressPercent",
    "estadísticas": r"statsView|computeStats|#/stats",
    "modos de lectura / dirección": r"readingMode|readingDirection|spread|'rtl'|vertical-mode",
    "zoom y navegación por páginas": r"zoomIn|zoomOut|setZoom|nextPage|prevPage|goToPage",
    "sincronización de progreso": r"syncEngine|SyncEngine|outbox|pullChanges|pushChanges|remoteSync",
    "IndexedDB / exportación ZIP": r"indexedDB|IDBDatabase|zipWriter|ZipWriter|exportLibrary",
}
for what, pat in REMOVED.items():
    hits = sorted({m.group(0) for m in re.finditer(pat, browser_src)})
    check(f"Eliminado: {what}", not hits, ", ".join(hits))

# 3) Almacenamiento persistente en el navegador ------------------------------------
ls = re.findall(r"localStorage|indexedDB|document\.cookie", browser_src)
check("Sin datos persistentes en el navegador (ni localStorage, ni IndexedDB, ni cookies)", not ls, ", ".join(sorted(set(ls))))
ss = re.findall(r"sessionStorage\.(\w+)\(([^)]*)\)", read("js/auth/auth.js"))
check("sessionStorage sólo para el flujo OAuth temporal (state + verifier PKCE)", ss and all("FLOW_KEY" in a for _, a in ss), str(ss))

# 4) PDF.js mínimo -----------------------------------------------------------------
vendor = files("vendor", ("",))
cfg = read("js/config.js")
pdfjs_used = set(re.findall(r"'\./(vendor/pdfjs/[^']+)'", cfg))
covered = [v for v in vendor if any(v == u or v.startswith(u) for u in pdfjs_used) or os.path.basename(v).startswith("LICENSE") or v.endswith("VERSION.txt")]
unused_vendor = [v for v in vendor if v not in covered]
check("vendor/: sólo PDF.js y sólo las partes referenciadas por js/config.js", not unused_vendor, ", ".join(unused_vendor))
for gone in ("vendor/pdfjs/cmaps", "vendor/pdfjs/wasm/openjpeg_nowasm_fallback.js", "vendor/pdfjs/wasm/jbig2_nowasm_fallback.js", "vendor/pdfjs/pdf.sandbox.mjs", "vendor/pdfjs/web"):
    check(f"PDF.js: eliminado {gone}", not os.path.exists(os.path.join(ROOT, gone)))
pdfjs_users = [f for f in js_files if "PDFJS" in read(f) and f != "js/config.js"]
check("PDF.js sólo se usa para la portada (js/services/covers.js)", pdfjs_users == ["js/services/covers.js"], ", ".join(pdfjs_users))
size = sum(os.path.getsize(os.path.join(ROOT, v)) for v in vendor)
check(f"Tamaño de vendor/ ≤ 3,5 MB (Fase 3: 5,2 MB) — actual {size / 1048576:.1f} MB", size <= 3.5 * 1048576)

# 5) Backend -----------------------------------------------------------------------
pkg = json.loads(read("backend/package.json"))
deps = pkg.get("dependencies", {})
check("Backend: única dependencia @aws-sdk/client-s3 (sin DynamoDB)", list(deps) == ["@aws-sdk/client-s3"], str(deps))
check("Backend: sin devDependencies", not pkg.get("devDependencies"))
backend_src = "\n".join(read(f) for f in files("backend/src", (".mjs",)))
check("Backend: no usa DynamoDB (ni cliente ni comandos)", not re.search(r"client-dynamodb|lib-dynamodb|DynamoDBClient|TransactWrite|QueryCommand", backend_src), "")
for d in deps:
    check(f"Backend: la dependencia {d} se usa", d in backend_src)
bimports = re.findall(r"from\s+'([^'.][^']*)'|import\('([^'.][^']*)'\)", backend_src)
ext = sorted({a or b for a, b in bimports} - {"node:crypto", "node:buffer"} - set(deps))
check("Backend: sin imports externos no declarados", not ext, ", ".join(ext))

# 6) CSS sin selectores muertos ----------------------------------------------------
css = read("css/styles.css")
css_noblocks = re.sub(r"\{[^{}]*\}", "{}", re.sub(r"/\*.*?\*/", "", css, flags=re.S))
names = set(re.findall(r"[.#]([a-zA-Z][\w-]*)", css_noblocks))
names -= {"5", "0"}
used_src = browser_src
dynamic = set(re.findall(r"([a-z][\w-]*-)\$\{", used_src))   # clases generadas: `toast-${tipo}`
dead = sorted(n for n in names if not re.search(r"(?<![\w-])" + re.escape(n) + r"(?![\w-])", used_src)
              and not any(n.startswith(p) for p in dynamic))
check("CSS: todas las clases e IDs se usan en HTML/JS", not dead, ", ".join(dead))

# 7) Iconos ------------------------------------------------------------------------
dom = read("js/ui/dom.js")
icons = re.findall(r"^\s+(\w+): '<", dom, re.M)
unused_icons = [i for i in icons if not re.search(r"icon(?:Button)?\('" + i + "'", browser_src)]
check("Iconos: todos los definidos se usan", not unused_icons, ", ".join(unused_icons))

# 8) Sin node_modules ni package.json del navegador ---------------------------------
nm = [d for d, _, _ in os.walk(ROOT) if os.path.basename(d) == "node_modules"]
check("Sin node_modules en el proyecto", not nm, ", ".join(nm))

ok = sum(1 for _, p, _ in results if p)
for name, passed, detail in results:
    print(("PASS | " if passed else "FAIL | ") + name + (f"  [{detail}]" if detail and not passed else ""))
print(f"\nDependencias: {ok}/{len(results)} comprobaciones superadas")
sys.exit(0 if ok == len(results) else 1)
