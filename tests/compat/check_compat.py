"""
Compatibilidad con Chromium antiguo (v4.7.1) — revisión estática del código propio (sin vendor/).

Objetivo: que MangaVault ARRANQUE y funcione en Chromium 80 o superior (encadenamiento opcional y
`??` son de Chromium 80). Lo más nuevo debe tener alternativa (polyfill, detección o regla CSS de
respaldo); si no, la prueba falla. PDF.js 6 (vendor/) se evalúa aparte: sólo se usa para portadas
y la app detecta si el navegador no lo admite.

Uso: python3 tests/compat/check_compat.py [raíz]   → sale con 1 si hay algo bloqueante.
"""
import glob
import os
import re
import sys

ROOT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
BASE = 80


def strip_strings_and_comments(src):
    """Quita comentarios y el contenido de cadenas (deja las comillas) para no dar falsos positivos."""
    out, i, q = [], 0, None
    while i < len(src):
        c = src[i]
        if q:
            if c == "\\":
                i += 2; continue
            if c == q:
                q = None; out.append(c)
            i += 1; continue
        if c in "'\"`":
            q = c; out.append(c); i += 1; continue
        if src.startswith("//", i):
            j = src.find("\n", i); i = len(src) if j < 0 else j; continue
        if src.startswith("/*", i):
            i = src.find("*/", i) + 2; continue
        out.append(c); i += 1
    return "".join(out)


# (nombre, versión mínima de Chromium, regex sobre código sin cadenas, ¿permitido con alternativa?, explicación)
JS_RULES = [
    ("métodos/campos privados #x", 74, r"(?<![\w$])#[A-Za-z_]\w*", False, "métodos privados: Chromium 84"),
    ("asignación lógica ??= ||= &&=", 85, r"\?\?=|\|\|=|&&=", False, ""),
    ("bloques static {}", 94, r"\bstatic\s*\{", False, ""),
    ("await de nivel superior", 89, r"^(?:await\b|(?:const|let|var)\s+[\w{}\s,]+=\s*await\b)", False, ""),
    ("Array/String .at()", 92, r"\.at\(", False, ""),
    ("Object.hasOwn", 93, r"Object\.hasOwn\b", False, ""),
    ("structuredClone", 98, r"\bstructuredClone\b", False, ""),
    ("crypto.randomUUID", 92, r"randomUUID\b", False, ""),
    ("String.replaceAll", 85, r"\.replaceAll\(", False, ""),
    ("Array.findLast", 97, r"\.findLast(Index)?\(", False, ""),
    ("AbortSignal.timeout/any", 103, r"AbortSignal\.(timeout|any)\b", False, ""),
    ("Array.toSorted/toReversed/with", 110, r"\.(toSorted|toReversed|toSpliced)\(", False, ""),
    ("Array.fromAsync", 121, r"Array\.fromAsync\b", False, ""),
    ("Error cause", 93, r"new Error\([^)]*\{\s*cause", False, ""),
    ("Element.replaceChildren", 86, r"\.replaceChildren\(", True, "polyfill en js/ui/dom.js"),
    ("Promise.withResolvers", 119, r"Promise\.withResolvers\b", True, "sólo se consulta con typeof (detección de PDF.js)"),
]

findings, blocking = [], []
js_files = [f for f in glob.glob(os.path.join(ROOT, "js", "**", "*.js"), recursive=True) if os.sep + "vendor" + os.sep not in f]
for f in js_files:
    rel = os.path.relpath(f, ROOT)
    code = strip_strings_and_comments(open(f, encoding="utf-8").read())
    for name, ver, rx, allowed, note in JS_RULES:
        flags = re.M
        hits = len(re.findall(rx, code, flags))
        if not hits:
            continue
        if name.startswith("métodos/campos privados"):
            ver = 84
        findings.append((rel, name, ver, hits, allowed, note))
        if ver > BASE and not allowed:
            blocking.append(f"{rel}: {name} (Chromium {ver}) ×{hits}")

# Las alternativas declaradas existen de verdad
dom = open(os.path.join(ROOT, "js", "ui", "dom.js"), encoding="utf-8").read()
if "Element.prototype.replaceChildren = function" not in dom:
    blocking.append("falta el polyfill de replaceChildren en js/ui/dom.js")
covers = open(os.path.join(ROOT, "js", "services", "covers.js"), encoding="utf-8").read()
if "typeof Promise.withResolvers === 'function'" not in covers:
    blocking.append("falta la detección de PDF.js en js/services/covers.js")

# CSS
css = open(os.path.join(ROOT, "css", "styles.css"), encoding="utf-8").read()
css_notes = []
if "aspect-ratio" in css:
    ok = "@supports not (aspect-ratio" in css
    css_notes.append(("aspect-ratio", 88, ok, "respaldo con padding-top dentro de @supports not"))
    if not ok: blocking.append("CSS: aspect-ratio sin @supports de respaldo")
insets = re.findall(r"[^;{]*\binset:\s*[^;]+;", css)
bare = [i for i in insets if "left:" not in i and "top:" not in css[max(0, css.find(i) - 80):css.find(i)]]
css_notes.append(("inset", 87, not bare, "top/right/bottom/left delante de cada inset"))
if bare: blocking.append(f"CSS: {len(bare)} inset sin top/left de respaldo")
fv = ":focus:not(:focus-visible)" in css
css_notes.append((":focus-visible", 86, fv, "regla :focus de respaldo"))
if not fv: blocking.append("CSS: :focus-visible sin respaldo :focus")
css_notes.append((":has()", 105, True, "degradación visual menor (se ignoran esas reglas)"))
css_notes.append(("dvh", 108, True, "degradación (altura máxima de ventanas)"))
css_notes.append(("gap en flex", 84, True, "degradación (menos espacio entre botones)"))

html = open(os.path.join(ROOT, "index.html"), encoding="utf-8").read()
module = 'type="module"' in html

print(f"Compatibilidad con Chromium antiguo — objetivo: arrancar en Chromium {BASE}+\n")
for rel, name, ver, hits, allowed, note in sorted(findings, key=lambda x: -x[2]):
    estado = "OK" if ver <= BASE else ("OK (alternativa)" if allowed else "BLOQUEA")
    print(f"{estado:17s} | {rel} | {name} (Chromium {ver}) ×{hits}" + (f" — {note}" if note else ""))
for name, ver, ok, note in css_notes:
    print(f"{'OK' if ok else 'BLOQUEA':17s} | css/styles.css | {name} (Chromium {ver}) — {note}")
print(f"{'OK':17s} | index.html | módulos ES (Chromium 61): {'sí' if module else 'no'}")
if blocking:
    print("\nFALLA: " + "; ".join(blocking))
    sys.exit(1)
print(f"\nCompatibilidad: sin funciones bloqueantes por encima de Chromium {BASE} (código propio).")
